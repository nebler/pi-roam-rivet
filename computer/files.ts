// The file calls of a computer, on agentOS's file system.
import { posix } from "node:path";
import { ComputerError, type Entry, type ErrorCode } from "./client.ts";
import type { AgentOsFiles } from "./machine.ts";

const MB = 1024 * 1024;

type FileCall = (machine: AgentOsFiles, args: any, data: Uint8Array) => Promise<unknown>;

export const reads: Record<string, FileCall> = {
	stat: async ({ fs }, { path, follow }) => entry(path, follow ? await fs.stat(path) : await fs.lstat(path)),
	list,
	read: ({ fs }, { path, offset, length }) => fs.pread(path, offset, length),

	/** agentOS's own `realpath` doesn't follow relative links on this kind of disk. */
	async realpath({ fs }, { path }) {
		let done = "/";
		const rest: string[] = path.split("/");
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
	},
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
		if (Number(old.size) + data.length <= 8 * MB) return machine.fs.pwrite(file, Number(old.size), data);
		// `pwrite` sends the whole file back and forth, and agentOS takes at most 12 MB in one call.
		const piece = `/tmp/${crypto.randomUUID()}`;
		await machine.fs.writeFile(piece, data);
		const { exitCode, stderr } = await machine.vm.process.execFile("sh", ["-c", 'cat "$1" >> "$2"; code=$?; rm "$1"; exit $code', "sh", piece, file], { output: { capture: "all" } });
		if (exitCode !== 0) throw new Error(`Not written: ${stderr}`);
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

async function list(machine: AgentOsFiles, { path }: { path: string }): Promise<Entry[]> {
	const names: string[] = (await machine.fs.readDir(path)).filter((name: string) => name !== "." && name !== "..");
	const entries: Entry[] = [];
	for (let at = 0; at < names.length; at += 32) { // agentOS refuses more than 1000 calls at once
		await Promise.all(names.slice(at, at + 32).map(async (name) => {
			const full = posix.join(path, name);
			const found = await look(machine, full, false);
			if (found) entries.push(entry(full, found)); // else it was deleted meanwhile
		}));
	}
	return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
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
	return there?.isSymbolicLink ? ((await reads.realpath!(machine, { path }, new Uint8Array())) as string) : path;
}

function entry(path: string, found: any): Entry {
	const kind = found.isSymbolicLink ? "symlink" : found.isDirectory ? "directory" : "file";
	return { name: posix.basename(path), path, kind, size: Number(found.size), mtimeMs: found.mtimeMs };
}

const CODES: Record<string, ErrorCode> = {
	ENOENT: "not_found", ENOTDIR: "not_directory", EISDIR: "is_directory", EACCES: "permission_denied", EPERM: "permission_denied",
	EROFS: "permission_denied", EEXIST: "invalid", ENOTEMPTY: "invalid", EINVAL: "invalid", ELOOP: "invalid", ENOSYS: "not_supported",
};

/** agentOS puts the POSIX name into the message. */
export function asComputerError(error: unknown): ComputerError {
	if (error instanceof ComputerError) return error;
	const text = error instanceof Error ? error.message : String(error);
	const name = /\bE[A-Z]{3,}\b/.exec(text)?.[0] ?? "";
	return new ComputerError(CODES[name] ?? "unknown", text.replace(/^sidecar rejected request \d+: /, ""));
}
