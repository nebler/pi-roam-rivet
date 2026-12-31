// What a computer is made of. The usual kind is here: agentOS, with its home folder on the disk of disk.ts and git, curl
// and ripgrep installed. The other kind is in linux.ts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgentOs, type AgentOsOptions, chunkedLocalMountPlugin } from "@rivet-dev/agentos";
import type { RawAccess } from "rivetkit/db";
import { ComputerError, HOME } from "./client.ts";
import { openDisk } from "./disk.ts";
import { asComputerError, CHANGES, fileCall, READS } from "./files.ts";
import { toolFiles } from "./tools.ts";
import { ALIVE, ERR, OUT } from "./wire.ts";

const USER = 1000; // agentOS runs programs as this user

export type Program = { command: string | string[]; cwd: string; env?: Record<string, string> };

export type Machine = {
	/** Does one file call. */
	call(op: string, args: any, data: Uint8Array): Promise<unknown>;
	/** Runs a program to its end and gives its exit code. `tell` gets ALIVE when it starts and then its output, `signal` stops it. */
	run(program: Program, signal: AbortSignal, tell: (kind: number, data?: Uint8Array) => void): Promise<number>;
	/** Keeps the files. */
	save(): Promise<void>;
	/** Ends everything on it. What isn't saved is lost. */
	stop(): Promise<void>;
};

/** Work given to the result runs one after another. */
export function oneByOne() {
	let last: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const result = last.then(work);
		last = result.catch(() => {});
		return result;
	};
}

export async function startAgentOs(db: RawAccess): Promise<Machine> {
	const awake = process.env.COMPUTERS_AWAKE!; // host.ts sets and empties it
	mkdirSync(awake, { recursive: true });
	const folder = mkdtempSync(join(awake, "computer-"));
	await using started = new AsyncDisposableStack(); // undone in reverse if the start fails, else by stop()
	started.defer(() => rmSync(folder, { recursive: true, force: true }));

	// agentOS gathers writes before its index has them. Removing a file makes it finish those first. (Removing a folder does
	// too, but its row stays in the index for ever.)
	const flush = async () => {
		const file = `${HOME}/.saving-${crypto.randomUUID()}`;
		await vm.filesystem.writeFile(file, "");
		await vm.filesystem.remove(file);
	};
	const disk = await openDisk(db, folder, flush);
	started.defer(disk.close);
	const sidecar = await AgentOs.createSidecar(); // agentOS's own process, one for each computer
	started.defer(() => sidecar.dispose()); // ends its computer too
	const tools = await toolFiles().catch((error) => {
		console.error("computer: git, curl and ripgrep are missing:", error);
		return [];
	});
	const options: AgentOsOptions = {
		sidecar: { kind: "explicit", handle: sidecar },
		mounts: [{
			path: HOME,
			plugin: chunkedLocalMountPlugin({
				metadataPath: join(folder, "index.sqlite"),
				blockRoot: join(folder, "blocks"),
				chunkSize: 64 * 1024,
				inlineThreshold: 4096,
				uid: USER,
				gid: USER,
			}),
		}],
		limits: { resources: { maxFilesystemBytes: 2 ** 30, maxInodeCount: 200_000, maxReaddirEntries: 100_000, maxPipes: 1024, maxBlockingReadMs: 86_400_000 } },
		permissions: { network: "allow" }, // the internet; the host's own localhost stays closed
		software: tools.map((packagePath) => ({ packagePath })),
	};
	if (disk.isNew) { // its home belongs to root, and only root can give it away
		const root = await AgentOs.create({ ...options, user: { uid: 0, gid: 0 } });
		await fileCall(root, "chown", { path: HOME, user: USER });
		await root.dispose();
	}
	const vm = await AgentOs.create(options);

	const inTurn = oneByOne(); // our own changes and the saves, so that no save sees half a change
	const readsInTurn = oneByOne(); // each is a small program, and agentOS runs only so many at once
	const save = () => disk.save().catch((error) => {
		console.error("computer: not saved:", error);
		throw new ComputerError("unknown", "The last changes to the files could not be saved. Roam's log says why");
	});
	const running = started.move();

	return {
		async call(op, args, data) {
			if (READS.includes(op)) return readsInTurn(() => fileCall(vm, op, args));
			if (!CHANGES.includes(op)) throw new Error(`No such call: ${op}`);
			// One turn for both: if the computer is told to sleep meanwhile, it waits for this save.
			return inTurn(async () => {
				const result = await fileCall(vm, op, args, data);
				await save();
				return result;
			});
		},
		async run({ command, cwd, env }, signal, tell) {
			tell(ALIVE);
			const [program, ...args] = typeof command === "string" ? ["sh", "-c", command] : command;
			const { pid } = await vm.process.spawn(program!, args, {
				cwd,
				...(env && { env }),
				streamStdin: false, // a program that reads finds the end
				onStdout: (data: Uint8Array) => tell(OUT, data),
				onStderr: (data: Uint8Array) => tell(ERR, data),
			});
			const stop = () => void vm.process.kill(pid).catch(() => {}); // it may have just ended
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
			return vm.process.wait(pid)
				.then(
					({ exitCode, exitSignal }) => exitCode ?? 128 + (exitSignal ?? 0),
					(error) => {
						const mapped = asComputerError(error);
						if (mapped.code !== "not_found") throw error;
						tell(ERR, Buffer.from(`${mapped.message}\n`)); // no such program
						return 127;
					},
				)
				.finally(() => signal.removeEventListener("abort", stop));
		},
		save: () => inTurn(save),
		stop: () => running.disposeAsync(),
	};
}
