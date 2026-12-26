// The file calls of a computer, on agentOS's file system.
import { posix } from "node:path";
import type { FileErrorCode, FileInfo } from "@earendil-works/pi-durable/env";
import { ComputerError, PART } from "./client.ts";
import type { AgentOsFiles } from "./machine.ts";

type FileCall = (machine: AgentOsFiles, args: any, data: Uint8Array) => Promise<unknown>;

export const reads: Record<string, FileCall> = {
	stat: async ({ fs }, { path, follow }) => entry(path, follow ? await fs.stat(path) : await fs.lstat(path)),
	list,
	realpath,
	read: ({ fs }, { path, offset, length }) => fs.pread(path, offset, Math.min(length, PART)),
};

export const changes: Record<string, FileCall> = {
	async write(machine, { path }, data) {
		const file = await behindLink(machine, path);
		await machine.fs.mkdir(posix.dirname(file));
		await machine.fs.writeFile(file, data);
	},

	async append(machine, { path }, data) {
		const file = await behindLink(machine, path);
		const old = await look(machine, file, true);
		if (!old) return changes.write!(machine, { path: file }, data);
		// Private to agentOS, like `fs`, whose own `pwrite` sends the whole file back and forth and fails above 6 MB.
		const { _sidecarClient: client, _sidecarSession: session, _sidecarVm: id } = machine.vm as any;
		await client.pwrite(session, id, file, Number(old.size), data);
	},

	truncate: ({ fs }, { path, size }) => fs.truncate(path, size),

	async mkdir(machine, { path, recursive }) {
		const there = await look(machine, path, true);
		if (there && !(recursive && there.isDirectory)) throw new ComputerError("invalid", `Already there: ${path}`);
		const parent = posix.dirname(path);
		if (!recursive && !(await look(machine, parent, true))) throw new ComputerError("not_found", `No such folder: ${parent}`);
		if (!there) await machine.fs.mkdir(path);
	},

	async remove(machine, { path, recursive, force }) {
		const there = await look(machine, path, false);
		if (!there && force) return;
		if (!there) throw new ComputerError("not_found", `No such file: ${path}`);
		if (!there.isDirectory || there.isSymbolicLink) return machine.fs.removeFile(path);
		if (recursive) for (const inside of await list(machine, { path })) await changes.remove!(machine, { path: inside.path, recursive }, new Uint8Array());
		await machine.fs.removeDir(path);
	},

	rename: ({ fs }, { from, to }) => fs.rename(from, to),

	/** Puts the file `from` in the place of `to`, with the rights that `to` had. */
	async replace(machine, { from, to }) {
		const old = await look(machine, to, true);
		if (old) await machine.fs.chmod(from, old.mode & 0o7777);
		await machine.fs.rename(from, to);
	},
};

async function list(machine: AgentOsFiles, { path }: { path: string }): Promise<FileInfo[]> {
	const names: string[] = (await machine.fs.readDir(path)).filter((name: string) => name !== "." && name !== "..");
	const entries: FileInfo[] = [];
	for (let at = 0; at < names.length; at += 32) { // agentOS refuses more than 1000 calls at once
		await Promise.all(names.slice(at, at + 32).map(async (name) => {
			const full = posix.join(path, name);
			const found = await look(machine, full, false);
			if (found) entries.push(entry(full, found)); // else it was deleted meanwhile
		}));
	}
	return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** agentOS's own `realpath` doesn't follow relative links on this kind of disk. */
async function realpath({ fs }: AgentOsFiles, { path }: { path: string }): Promise<string> {
	let done = "/";
	const rest = path.split("/");
	for (let links = 0; rest.length > 0; ) {
		const next = posix.join(done, rest.shift()!);
		if (!(await fs.lstat(next)).isSymbolicLink) {
			done = next;
			continue;
		}
		if (++links > 40) throw new ComputerError("invalid", `Too many links: ${path}`);
		const target: string = await fs.readlink(next);
		if (target.startsWith("/")) done = "/";
		rest.unshift(...target.split("/"));
	}
	return done;
}

/** What is at `path`, or nothing. */
async function look({ fs }: AgentOsFiles, path: string, follow: boolean): Promise<any> {
	try {
		return follow ? await fs.stat(path) : await fs.lstat(path);
	} catch (error) {
		if (asComputerError(error).code !== "not_found") throw error;
	}
}

/** On this kind of disk, agentOS says that it wrote through a link, but the file stays as it was. So we write to the file itself. */
async function behindLink(machine: AgentOsFiles, path: string): Promise<string> {
	const there = await look(machine, path, false);
	return there?.isSymbolicLink ? realpath(machine, { path }) : path;
}

function entry(path: string, found: any): FileInfo {
	const kind = found.isSymbolicLink ? "symlink" : found.isDirectory ? "directory" : "file";
	return { name: posix.basename(path), path, kind, size: Number(found.size), mtimeMs: found.mtimeMs };
}

const CODES: Record<string, FileErrorCode> = {
	ENOENT: "not_found", ENOTDIR: "not_directory", EISDIR: "is_directory", EACCES: "permission_denied", EPERM: "permission_denied",
	EROFS: "permission_denied", EEXIST: "invalid", ENOTEMPTY: "invalid", EINVAL: "invalid", ELOOP: "invalid", ENOSYS: "not_supported", EXDEV: "not_supported",
};

/** agentOS puts the POSIX name into the message. An error without one stays as it is, and actor.ts keeps it from the chat. */
export function asComputerError(error: any): any {
	const text = String(error?.message);
	if (/ENOSPC|maximum filesystem size/.test(text)) return new ComputerError("unknown", "The computer is full: its files can take 1 GB");
	const code = CODES[/\bE[A-Z]{3,}\b/.exec(text)?.[0] ?? ""];
	return code && !(error instanceof ComputerError) ? new ComputerError(code, text.replace(/^sidecar rejected request \d+: /, "")) : error;
}
