// One computer is one Rivet actor. It starts agentOS when it wakes, saves the files, and goes away when it sleeps.
import { actor } from "rivetkit";
import { db } from "rivetkit/db";
import { TABLES } from "./disk.ts";
import { asComputerError, changes, reads } from "./files.ts";
import { type Machine, startMachine } from "./machine.ts";
import { ALIVE, ERR, EXIT, FALLING_ASLEEP, frame, OUT, unpack } from "./wire.ts";

const UNREAD_MAX = 64 * 1024 * 1024; // bytes of output that nobody has read

export const computer = actor({
	options: {
		sleepTimeout: Number(process.env.COMPUTER_SLEEP_MS ?? 30_000),
		sleepGracePeriod: 60_000, // saving the files at sleep may take a while
		createVarsTimeout: 120_000,
	},
	state: {},
	db: db({
		onMigrate: async (tables) => {
			await tables.execute("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, at INTEGER)");
			for (const table of TABLES) await tables.execute(table);
		},
	}),
	createVars: async (c): Promise<{ machine: Machine }> => ({ machine: await startMachine(c.db) }),
	onSleep: (c) => c.vars.machine.stop(),
	onDestroy: (c) => c.vars.machine.stop(),

	async onRequest(c, request) {
		const { machine } = c.vars;
		const op = new URL(request.url).pathname.slice(1);
		try {
			const { args, data } = unpack(new Uint8Array(await request.arrayBuffer()));
			// Nothing was done yet, so the call can be made again, which wakes the computer.
			if (machine.isStopping()) return Response.json({ code: FALLING_ASLEEP }, { status: 400 });
			if (op === "run") return await run(c, args);

			let result: unknown;
			if (Object.hasOwn(reads, op)) result = await reads[op]!(machine, args, data);
			else if (Object.hasOwn(changes, op)) {
				result = await machine.inTurn(() => changes[op]!(machine, args, data));
				await machine.save();
			} else throw new Error(`No such call: ${op}`);
			return new Response(result instanceof Uint8Array ? Buffer.from(result) : JSON.stringify(result ?? null));
		} catch (error) {
			const { code, message } = asComputerError(error);
			return Response.json({ code, message }, { status: 400 });
		}
	},
});

type RunArgs = { id: string; command: string | string[]; cwd: string; env?: Record<string, string> };

/** Runs a command. The answer is its output while it runs, and at the end its exit code. */
async function run(c: any, { id, command, cwd, env }: RunArgs): Promise<Response> {
	const machine: Machine = c.vars.machine;
	const { process: programs } = machine.vm;
	await machine.fs.readDir(cwd); // fails if there is no such folder
	await machine.tools;
	// If the answer to this call gets lost, it may be sent again. This row makes the second one fail.
	await c.db.execute("INSERT INTO runs VALUES (?, ?)", id, Date.now());
	await c.db.execute("DELETE FROM runs WHERE at < ?", Date.now() - 3_600_000);

	let reader: ReadableStreamDefaultController<Uint8Array>;
	let open = true;
	const stop = () => {
		open = false;
		programs.kill(pid).catch(() => {}); // it may have just ended
	};
	const output = new ReadableStream<Uint8Array>(
		{ start: (controller) => { reader = controller; }, cancel: stop },
		{ highWaterMark: UNREAD_MAX, size: (chunk) => chunk.length },
	);
	const tell = (kind: number, data?: Uint8Array) => {
		if (!open) return;
		reader.enqueue(frame(kind, data));
		if (reader.desiredSize! > 0) return;
		// agentOS can't make a program wait until its output is read, so we stop it before memory runs out.
		reader.error(new Error("The output was not read fast enough"));
		stop();
	};

	const [program, ...args] = typeof command === "string" ? ["sh", "-c", command] : command;
	const { pid } = await programs.spawn(program!, args, {
		cwd,
		...(env && { env }),
		onStdout: (data: Uint8Array) => tell(OUT, data),
		onStderr: (data: Uint8Array) => tell(ERR, data),
	});
	await programs.closeStdin(pid).catch(() => {}); // it may have just ended

	const timer = setInterval(() => {
		tell(ALIVE);
		machine.save().catch((error) => console.error("computer: not saved:", error)); // a crash loses less of a long run
	}, 20_000);
	const finish = async () => {
		const code = await programs.wait(pid).then(
			({ exitCode, exitSignal }) => exitCode ?? 128 + (exitSignal ?? 0),
			(error) => { tell(ERR, Buffer.from(`${asComputerError(error).message}\n`)); return 127; }, // no such program
		);
		clearInterval(timer);
		await machine.save(); // the exit code is told only once the files are kept
		tell(EXIT, Buffer.from(String(code)));
		if (open) reader.close();
		open = false;
	};
	c.keepAwake(finish().catch((error) => { if (open) reader.error(error); }));
	return new Response(output);
}
