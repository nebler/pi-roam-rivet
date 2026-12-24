// One computer is one Rivet actor. It starts agentOS or a Linux container when it wakes, and stops it when it sleeps.
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { TABLES } from "./disk.ts";
import { ComputerError, type Entry } from "./client.ts";
import { asComputerError } from "./files.ts";
import { CONTAINER_TABLE, startLinux } from "./linux.ts";
import { type Machine, type Program, startAgentOs } from "./machine.ts";
import { ALIVE, EXIT, FALLING_ASLEEP, frame, unpack } from "./wire.ts";

const UNREAD_MAX = 64 * 1024 * 1024; // bytes of output that nobody has read

export const computer = actor({
	options: {
		sleepTimeout: Number(process.env.COMPUTER_SLEEP_MS ?? 30_000),
		sleepGracePeriod: 60_000, // saving the files at sleep may take a while
		createVarsTimeout: 120_000,
	},
	createState: () => ({ image: process.env.COMPUTER_IMAGE ?? "" }), // a computer stays the kind it was made as
	db: db({
		onMigrate: async (tables) => {
			await tables.execute("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, at INTEGER)");
			for (const table of [...TABLES, CONTAINER_TABLE]) await tables.execute(table);
		},
	}),
	createVars: async (c): Promise<{ machine: Machine }> => ({
		machine: await (c.state.image ? startLinux(c, c.state.image) : startAgentOs(c.db)),
	}),
	onSleep: (c) => c.vars.machine.stop(),
	onDestroy: (c) => c.vars.machine.stop(true),

	async onRequest(c, request) {
		const { machine } = c.vars;
		const op = new URL(request.url).pathname.slice(1);
		try {
			const { args, data } = unpack(new Uint8Array(await request.arrayBuffer()));
			if (machine.isStopping()) return fallingAsleep();
			if (op === "run") return await run(c, args);

			const result = await machine.call(op, args, data);
			return new Response(result instanceof Uint8Array ? Buffer.from(result) : JSON.stringify(result ?? null));
		} catch (error) {
			const { code, message } = asComputerError(error);
			return Response.json({ code, message }, { status: 400 });
		}
	},
});

/** Nothing was done yet, so the call can be made again, which wakes the computer. */
const fallingAsleep = () => Response.json({ code: FALLING_ASLEEP }, { status: 400 });

/** Runs a command. The answer is its output while it runs, and at the end its exit code. */
async function run(c: any, { id, ...program }: Program & { id: string }): Promise<Response> {
	const machine: Machine = c.vars.machine;
	const { kind } = (await machine.call("stat", { path: program.cwd, follow: true }, new Uint8Array())) as Entry;
	if (kind !== "directory") throw new ComputerError("not_directory", `Not a folder: ${program.cwd}`);
	if (machine.isStopping()) return fallingAsleep();
	// If the answer to this call gets lost, it may be sent again. This row makes the second one fail.
	await c.db.execute("INSERT INTO runs VALUES (?, ?)", id, Date.now());
	await c.db.execute("DELETE FROM runs WHERE at < ?", Date.now() - 3_600_000);

	let reader: ReadableStreamDefaultController<Uint8Array>;
	let open = true;
	const stopped = new AbortController();
	const stop = () => {
		open = false;
		stopped.abort();
	};
	const output = new ReadableStream<Uint8Array>(
		{ start: (controller) => { reader = controller; }, cancel: stop },
		{ highWaterMark: UNREAD_MAX, size: (chunk) => chunk.length },
	);
	const tell = (kind: number, data?: Uint8Array) => {
		if (!open) return;
		reader.enqueue(frame(kind, data));
		if (reader.desiredSize! > 0) return;
		// We can't make a program wait until its output is read, so we stop it before memory runs out.
		reader.error(new Error("The output was not read fast enough"));
		stop();
	};

	const timer = setInterval(() => {
		tell(ALIVE);
		machine.save().catch((error) => console.error("computer: not saved:", error)); // a crash loses less of a long run
	}, 20_000);
	const finish = async () => {
		const code = await machine.run(program, stopped.signal, tell).finally(() => clearInterval(timer));
		await machine.save(); // the exit code is told only once the files are kept
		tell(EXIT, Buffer.from(String(code)));
		if (open) reader.close();
		open = false;
	};
	c.keepAwake(finish().catch((error) => { if (open) reader.error(error); }));
	return new Response(output);
}
