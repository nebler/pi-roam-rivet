// One computer is one Rivet actor. It starts agentOS or a Linux container when it wakes, and stops it when it sleeps.
import { actor } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import { TABLES } from "./disk.ts";
import { ComputerError, type Entry } from "./client.ts";
import { asComputerError } from "./files.ts";
import { CONTAINER_TABLE, deleteContainers, startLinux } from "./linux.ts";
import { type Machine, type Program, startAgentOs } from "./machine.ts";
import { ALIVE, EXIT, FAILED, FALLING_ASLEEP, frame, unpack } from "./wire.ts";

const UNREAD_MAX = 64 * 1024 * 1024; // bytes of output that nobody has read

export const computer = actor({
	options: {
		sleepTimeout: Number(process.env.COMPUTER_SLEEP_MS ?? 30_000),
		sleepGracePeriod: 60_000, // saving the files at sleep may take a while
		createVarsTimeout: 120_000,
	},
	db: db({
		onMigrate: async (tables) => {
			await tables.execute("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, at INTEGER)");
			for (const table of [...TABLES, CONTAINER_TABLE]) await tables.execute(table);
		},
	}),
	createVars: async (c): Promise<{ machine: Machine }> => ({
		machine: await start(c).catch((error) => broken(c, error)),
	}),
	onSleep: (c) => c.vars.machine.stop(),
	onDestroy: (c) => c.vars.machine.stop(),
	actions: {
		/** Not in `onDestroy`: Rivet deletes the actor even if that fails, and then Roam would not try again. */
		async delete(c) {
			if (await isLinux(c.db)) await deleteContainers(c.actorId);
			c.destroy();
		},
	},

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

/** Rivet sometimes still hands us a call then. Nothing was done yet, so it can be made again, which wakes the computer. */
const fallingAsleep = () => Response.json({ code: FALLING_ASLEEP }, { status: 400 });

const start = async (c: any): Promise<Machine> => ((await isLinux(c.db)) ? startLinux(c) : startAgentOs(c.db));

/** A computer stays the kind it is. Only one that has nothing yet becomes the kind that is set now. */
async function isLinux(db: RawAccess): Promise<boolean> {
	const [container] = await db.execute("SELECT id FROM container");
	const [disk] = await db.execute("SELECT id FROM disk");
	return container !== undefined || (!disk && !!process.env.COMPUTER_IMAGE);
}

/** Takes the place of a machine that didn't start. A call gets the reason, and the next one starts the computer again. */
function broken(c: any, error: unknown): Machine {
	console.error("computer: not started:", error);
	const fail = async () => {
		c.sleep();
		throw error;
	};
	return { call: fail, run: fail, save: async () => {}, isStopping: () => false, stop: async () => {} };
}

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
	/** Sends the last frame. */
	const end = (kind: number, text: string) => {
		if (!open) return;
		open = false;
		reader.enqueue(frame(kind, Buffer.from(text)));
		reader.close();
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
		end(FAILED, "The output was not read fast enough");
		stop();
	};

	const timer = setInterval(() => {
		tell(ALIVE);
		machine.save().catch((error) => console.error("computer: not saved:", error)); // a crash loses less of a long run
	}, 20_000);
	const finish = async () => {
		const code = await machine.run(program, stopped.signal, tell).finally(() => clearInterval(timer));
		await machine.save(); // the exit code is told only once the files are kept
		end(EXIT, String(code));
	};
	c.keepAwake(finish().catch((error) => end(FAILED, asComputerError(error).message)));
	return new Response(output);
}
