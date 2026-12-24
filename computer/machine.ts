// Starts agentOS for one computer, with its home folder on the disk of disk.ts and git, curl and ripgrep installed.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgentOs } from "@rivet-dev/agentos";
import type { RawAccess } from "rivetkit/db";
import { HOME } from "./client.ts";
import { openDisk } from "./disk.ts";
import { toolFiles } from "./tools.ts";

const USER = 1000; // agentOS runs programs as this user

export type Machine = Awaited<ReturnType<typeof startMachine>>;

export async function startMachine(db: RawAccess) {
	const awake = process.env.COMPUTERS_AWAKE!; // host.ts sets and empties it
	mkdirSync(awake, { recursive: true });
	const folder = mkdtempSync(join(awake, "computer-"));

	// agentOS gathers writes before its index has them. Making a folder makes it finish those first.
	const flush = async () => {
		await fs.createDir(`${HOME}/.saving`);
		await fs.removeDir(`${HOME}/.saving`);
	};
	const disk = await openDisk(db, folder, flush);
	const sidecar = await AgentOs.createSidecar(); // agentOS's own process, one for each computer
	const vm = await AgentOs.create({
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
	});
	// Private to agentOS: its public file calls have no lstat, pwrite, truncate or readlink.
	const fs = (vm as any)._vfs();
	if (disk.isNew) await fs.chown(HOME, USER, USER);

	const tools = installTools().catch((error) => console.error("computer: git, curl and ripgrep are missing:", error));
	async function installTools() {
		for (const path of await toolFiles()) await vm.software.install({ type: "path", path });
	}

	let last: Promise<unknown> = Promise.resolve();
	/** Our own changes and the saves run one after another, so that no save sees half a change. */
	function inTurn<T>(work: () => Promise<T>): Promise<T> {
		const result = last.then(work);
		last = result.catch(() => {});
		return result;
	}
	const save = () => inTurn(() => disk.save());
	let stopping = false;

	return {
		fs, vm, tools, inTurn, save,
		isStopping: () => stopping,
		async stop() {
			stopping = true;
			await tools;
			try {
				await save();
			} finally {
				disk.close();
				await vm.dispose();
				await sidecar.dispose();
				rmSync(folder, { recursive: true, force: true });
			}
		},
	};
}
