// What a computer is made of. The usual kind is here: agentOS, with its home folder on the disk of disk.ts and git, curl
// and ripgrep installed. The other kind is in linux.ts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgentOs } from "@rivet-dev/agentos";
import type { RawAccess } from "rivetkit/db";
import { ComputerError, HOME } from "./client.ts";
import { openDisk } from "./disk.ts";
import { asComputerError, changes, reads } from "./files.ts";
import { toolFiles } from "./tools.ts";
import { ALIVE, ERR, OUT } from "./wire.ts";

const USER = 1000; // agentOS runs programs as this user

export type Program = { command: string | string[]; cwd: string; env?: Record<string, string> };

export type Machine = {
	/** Does one file call. */
	call(op: string, args: any, data: Uint8Array): Promise<unknown>;
	/** Runs a program to its end and gives its exit code. `tell` gets ALIVE when it starts and then its output, `signal` stops it. */
	run(program: Program, signal: AbortSignal, tell: (kind: number, data?: Uint8Array) => void): Promise<number>;
	save(): Promise<void>;
	stop(): Promise<void>;
};

/** What files.ts works on. */
export type AgentOsFiles = { fs: any; vm: AgentOs };

/** Work given to the result runs one after another. */
export function oneByOne() {
	let last: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const result = last.then(work);
		last = result.catch(() => {});
		return result;
	};
}

// agentOS leaves 35 MB in the temporary folder at every start. So it gets one that we delete at sleep.
// TMPDIR counts for the whole process, so computers start one after another.
const starting = oneByOne();
function inTempFolder<T>(folder: string, start: () => Promise<T>) {
	return starting(async () => {
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = folder;
		try {
			return await start();
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
		}
	});
}

export async function startAgentOs(db: RawAccess): Promise<Machine> {
	const awake = process.env.COMPUTERS_AWAKE!; // host.ts sets and empties it
	mkdirSync(awake, { recursive: true });
	const folder = mkdtempSync(join(awake, "computer-"));
	await using started = new AsyncDisposableStack(); // undone in reverse if the start fails, else by stop()
	started.defer(() => rmSync(folder, { recursive: true, force: true }));

	// agentOS gathers writes before its index has them. Making a link makes it finish those first. (Making a folder does
	// too, but its row stays in the index for ever.)
	const flush = async () => {
		const link = `${HOME}/.saving-${crypto.randomUUID()}`;
		await fs.symlink("nowhere", link);
		await fs.removeFile(link);
	};
	const disk = await openDisk(db, folder, flush);
	started.defer(disk.close);
	const sidecar = await AgentOs.createSidecar(); // agentOS's own process, one for each computer
	started.defer(() => sidecar.dispose()); // ends its computer too
	const vm = await inTempFolder(folder, () => AgentOs.create({
		sidecar: { kind: "explicit", handle: sidecar },
		mounts: [{
			path: HOME,
			plugin: {
				id: "chunked_local",
				config: { metadataPath: join(folder, "index.sqlite"), blockRoot: join(folder, "blocks"), chunkSize: 64 * 1024, inlineThreshold: 4096, uid: USER, gid: USER },
			},
		}],
		limits: { resources: { maxFilesystemBytes: 2 ** 30, maxInodeCount: 200_000, maxReaddirEntries: 100_000, maxBlockingReadMs: 86_400_000 } },
		permissions: { network: "allow" }, // the internet; the host's own localhost stays closed
	}));
	// Private to agentOS: its public file calls have no lstat, pwrite, truncate or readlink.
	const fs = (vm as any)._vfs();
	if (disk.isNew) await fs.chown(HOME, USER, USER);

	const tools = installTools().catch((error) => console.error("computer: git, curl and ripgrep are missing:", error));
	async function installTools() {
		for (const path of await toolFiles()) await vm.software.install({ type: "path", path });
	}

	const inTurn = oneByOne(); // our own changes and the saves, so that no save sees half a change
	const save = () => disk.save().catch((error) => {
		console.error("computer: not saved:", error);
		throw new ComputerError("unknown", "The last changes to the files could not be saved. Roam's log says why");
	});
	const running = started.move();

	return {
		async call(op, args, data) {
			const work = () => (reads[op] ?? changes[op])!({ fs, vm }, args, data).catch((error) => { throw asComputerError(error); });
			if (Object.hasOwn(reads, op)) return work();
			if (!Object.hasOwn(changes, op)) throw new Error(`No such call: ${op}`);
			// One turn for both: if the computer is told to sleep meanwhile, it waits for this save.
			return inTurn(async () => {
				const result = await work();
				await save();
				return result;
			});
		},
		async run({ command, cwd, env }, signal, tell) {
			await tools;
			tell(ALIVE);
			const [program, ...args] = typeof command === "string" ? ["sh", "-c", command] : command;
			const { pid } = await vm.process.spawn(program!, args, {
				cwd,
				...(env && { env }),
				onStdout: (data: Uint8Array) => tell(OUT, data),
				onStderr: (data: Uint8Array) => tell(ERR, data),
			});
			const stop = () => void vm.process.kill(pid).catch(() => {}); // it may have just ended
			if (signal.aborted) stop();
			signal.addEventListener("abort", stop, { once: true });
			await vm.process.closeStdin(pid).catch(() => {}); // the same
			return vm.process.wait(pid).then(
				({ exitCode, exitSignal }) => exitCode ?? 128 + (exitSignal ?? 0),
				(error) => { tell(ERR, Buffer.from(`${asComputerError(error).message}\n`)); return 127; }, // no such program
			);
		},
		save: () => inTurn(save),
		async stop() {
			await tools;
			try {
				await inTurn(save);
			} finally {
				await running.disposeAsync();
			}
		},
	};
}
