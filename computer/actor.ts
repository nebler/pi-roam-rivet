// One computer is one Rivet actor. It starts agentOS or a Linux container when it wakes, and stops it when it sleeps.
import type { FileInfo } from "@earendil-works/pi-durable/env";
import { actor, type ActorContext } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";
import { ComputerError } from "./client.ts";
import { TABLES } from "./disk.ts";
import { CONTAINER_TABLE, deleteContainers, startLinux } from "./linux.ts";
import { type Machine, type Program, startAgentOs } from "./machine.ts";
import { ALIVE, EXIT, FAILED, FALLING_ASLEEP, frame, unpack } from "./wire.ts";

const UNREAD_MAX = 64 * 1024 * 1024; // bytes of unread command output buffered before stopping the program

type Vars = { machine?: Promise<Machine>; stopping?: "to sleep" | "for good" };
// ActorContextOf<typeof computer> is circular while `computer` calls helpers below.
type Context = ActorContext<unknown, unknown, unknown, Vars, unknown, typeof database>;

const database = db({
	onMigrate: async (tables) => {
		await tables.execute("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, at INTEGER)"); // commands of the last hour
		for (const table of [...TABLES, CONTAINER_TABLE]) await tables.execute(table);
	},
});

export const computer = actor({
	options: {
		sleepTimeout: Number(process.env.COMPUTER_SLEEP_MS ?? 30_000),
		sleepGracePeriod: 60_000, // saving files on sleep may take a while
		actionTimeout: 300_000, // `delete` waits for an in-flight start and container removal
	},
	db: database,
	createVars: (): Vars => ({}),
	async onSleep(c) {
		c.vars.stopping = "to sleep";
		const machine = await c.vars.machine?.catch(() => {});
		try {
			await machine?.save();
		} finally {
			await machine?.stop();
		}
	},
	async onDestroy(c) {
		await (await c.vars.machine?.catch(() => {}))?.stop();
	},
	actions: {
		/** An action, because a chat can send any `op` below, but call no action. Not in `onDestroy`: Rivet deletes the actor
		 * even if that fails, and then Roam would not try again. */
		async delete(c) {
			c.vars.stopping = "for good";
			try {
				await c.vars.machine?.catch(() => {}); // a start may still make a container
				if (await isLinux(c.db)) await deleteContainers(c.actorId);
			} catch (error) {
				c.vars.stopping = undefined;
				throw error;
			}
			c.destroy();
		},
	},

	/** All other calls. Not actions, because files are raw bytes and a command's output is a stream. */
	async onRequest(c, request) {
		const op = new URL(request.url).searchParams.get("op")!;
		try {
			const { args, data } = unpack(new Uint8Array(await request.arrayBuffer()));
			if (c.vars.stopping) return refuse(c);
			const machine = await startMachine(c);
			if (c.vars.stopping || c.aborted) return refuse(c); // startup may take long
			if (op === "run") return await runCommand(c, machine, args);

			const result = await machine.call(op, args, data);
			return new Response(result instanceof Uint8Array ? Buffer.from(result) : JSON.stringify(result ?? null));
		} catch (error) {
			const { code, message } = toClientError(error);
			return Response.json({ code, message }, { status: 400 });
		}
	},
});

/** Rivet can still deliver a request while the actor falls asleep. Nothing was done yet, so host-process.ts retries and
 * wakes it. For an actor being deleted it must not retry, or `getOrCreate` would recreate it. */
function refuse(c: Context): Response {
	if (c.vars.stopping === "for good") {
		return Response.json({ code: "not_found", message: "This computer is being deleted" }, { status: 400 });
	}
	return Response.json({ code: FALLING_ASLEEP }, { status: 400 });
}

/** Starts the backend on the first request. If that fails, sleep so the next request retries. Not in `createVars`:
 * a slow or failing `createVars` trips Rivet's startup timeout and causes an endless restart loop with no client reply. */
function startMachine(c: Context): Promise<Machine> {
	const start = async () => ((await isLinux(c.db)) ? startLinux(c) : startAgentOs(c.db));
	return (c.vars.machine ??= start().catch((error) => {
		c.vars.machine = undefined;
		if (!c.vars.stopping) c.sleep(); // otherwise the UI would report "awake"
		throw error;
	}));
}

/** A computer keeps its initial kind. Only an unused one picks up `COMPUTER_IMAGE`. */
async function isLinux(db: RawAccess): Promise<boolean> {
	const [container] = await db.execute("SELECT id FROM container");
	const [disk] = await db.execute("SELECT id FROM disk");
	return container !== undefined || (!disk && !!process.env.COMPUTER_IMAGE);
}

/** Any other error may name host paths or addresses, which must not reach the chat. */
function toClientError(error: unknown): ComputerError {
	if (error instanceof ComputerError) return error;
	console.error("computer:", error);
	return new ComputerError("unknown", "The computer could not do this. Roam's log says why");
}

/** Streams framed command output and ends with an EXIT or FAILED frame. */
function createOutputStream(onCancel: () => void) {
	let controller: ReadableStreamDefaultController<Uint8Array>;
	let open = true;
	const end = (kind: number, text: string) => {
		if (!open) return;
		open = false;
		controller.enqueue(frame(kind, Buffer.from(text)));
		controller.close();
	};
	const stream = new ReadableStream<Uint8Array>(
		{
			start: (c) => { controller = c; },
			cancel: () => {
				open = false;
				onCancel();
			},
		},
		{ highWaterMark: UNREAD_MAX, size: (chunk) => chunk.length },
	);
	const send = (kind: number, data?: Uint8Array) => {
		if (!open) return;
		controller.enqueue(frame(kind, data));
		if (controller.desiredSize! > 0) return;
		// We can't apply backpressure to a child process, so stop it before memory runs out.
		end(FAILED, "The output was not read fast enough");
		onCancel();
	};
	return { stream, send, end };
}

/** Runs a command, streaming its output frames and ending with its exit code once files are saved. */
async function runCommand(c: Context, machine: Machine, { id, ...program }: Program & { id: string }): Promise<Response> {
	const { kind } = (await machine.call("stat", { path: program.cwd, follow: true }, new Uint8Array())) as FileInfo;
	if (kind !== "directory") throw new ComputerError("not_directory", `Not a folder: ${program.cwd}`);
	if (c.vars.stopping) return refuse(c);

	// host-process.ts retries `run` after a Rivet crash; a command that already began must not run twice.
	const [isFirst] = await c.db.execute("INSERT OR IGNORE INTO runs VALUES (?, ?) RETURNING id", id, Date.now());
	if (!isFirst) throw new ComputerError("unknown", "The computer was lost while the command ran");
	await c.db.execute("DELETE FROM runs WHERE at < ?", Date.now() - 3_600_000);

	const abort = new AbortController();
	const output = createOutputStream(() => abort.abort());
	const heartbeat = setInterval(() => {
		output.send(ALIVE);
		machine.save().catch(() => {}); // a crash loses less of a long run
	}, 20_000);

	const finish = async () => {
		const code = await machine.run(program, abort.signal, output.send).finally(() => clearInterval(heartbeat));
		if (c.vars.stopping) throw new ComputerError("unknown", "The computer was stopped while the command ran");
		await machine.save(); // report exit only once changes are durable
		output.end(EXIT, String(code));
	};
	c.keepAwake(finish().catch((error) => output.end(FAILED, toClientError(error).message)));
	return new Response(output.stream);
}
