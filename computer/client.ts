// What a computer can do, and how to ask it. `Send` carries one call to the computer's actor: Roam's server hands it to
// Rivet (host-process.ts), and a chat's worker hands it to Roam's server (relay.ts).
import type { FileErrorCode, FileInfo } from "@earendil-works/pi-durable/env";
import { ERR, EXIT, FAILED, frames, OUT, pack } from "./wire.ts";

export const HOME = "/home/agentos"; // the only folder that is kept while a computer sleeps
export const PART = 768 * 1024; // bigger files travel in parts of this size; Roam drops a connection over 1 MB in one message
const SMALL = 256 * 1024; // a file up to this size is written straight over the old one; if that fails, Linux may keep half of it

export class ComputerError extends Error {
	readonly code: FileErrorCode;
	constructor(code: FileErrorCode, message: string) {
		super(message);
		this.name = "ComputerError";
		this.code = code;
	}
}

/** A failed call answers with status 400 and `{ code, message }`. */
export type Send = (op: string, body: Uint8Array, signal?: AbortSignal) => Promise<Response>;

export type Command = {
	/** Text runs in a shell; a list runs its first word directly. */
	command: string | readonly string[];
	cwd: string;
	env?: Readonly<Record<string, string>>;
	/** The computer is awake and the program starts. */
	onStart?(): void;
	onOutput(stream: "stdout" | "stderr", data: Uint8Array): void | Promise<void>;
};

export type Computer = ReturnType<typeof openComputer>;

/** All paths are absolute. Every call wakes a sleeping computer. */
export function openComputer(send: Send) {
	async function call(op: string, args: unknown, signal?: AbortSignal, data?: Uint8Array): Promise<Response> {
		const response = await send(op, pack(args, data), signal);
		if (response.ok) return response;
		const { code, message, group } = (await response.json()) as { code: FileErrorCode; message: string; group?: string };
		throw new ComputerError(group ? "unknown" : code, message); // Rivet's own errors have a group, and codes of their own
	}
	const ask = async (...args: Parameters<typeof call>) => (await call(...args)).json();

	const computer = {
		stat: (path: string, follow: boolean, signal?: AbortSignal): Promise<FileInfo> => ask("stat", { path, follow }, signal),
		list: (path: string, signal?: AbortSignal): Promise<FileInfo[]> => ask("list", { path }, signal),
		realpath: (path: string, signal?: AbortSignal): Promise<string> => ask("realpath", { path }, signal),
		truncate: (path: string, size: number, signal?: AbortSignal): Promise<void> => ask("truncate", { path, size }, signal),
		mkdir: (path: string, recursive: boolean, signal?: AbortSignal): Promise<void> => ask("mkdir", { path, recursive }, signal),
		remove: (path: string, options: { recursive?: boolean; force?: boolean }, signal?: AbortSignal): Promise<void> => ask("remove", { path, ...options }, signal),
		rename: (from: string, to: string, signal?: AbortSignal): Promise<void> => ask("rename", { from, to }, signal),

		/** Up to `length` bytes at `offset`, fewer only at the end of the file. */
		async readPart(path: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
			const parts: Uint8Array[] = [];
			for (let at = 0; at < length; at += PART) {
				const wanted = Math.min(PART, length - at);
				const part = await call("read", { path, offset: offset + at, length: wanted }, signal);
				parts.push(await part.bytes());
				if (parts.at(-1)!.length < wanted) break;
			}
			return Buffer.concat(parts);
		},

		/** The whole file. If a big one changes between its parts, it is read again, so that no two versions get mixed. */
		async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
			const start = await computer.readPart(path, 0, PART, signal);
			if (start.length < PART) return start;
			for (let tries = 1; ; tries++) {
				const before = await computer.stat(path, true, signal);
				const whole = await computer.readPart(path, 0, Math.max(before.size, PART), signal); // not until it ends: /dev/zero never does
				const after = await computer.stat(path, true, signal);
				// A log that grows all the time is taken as it was.
				if ((after.mtimeMs === before.mtimeMs && after.size === before.size) || tries === 3) return whole;
			}
		},

		/** Makes missing parent folders. A big file is sent under another name first, so the old one is replaced whole or not at all. */
		async write(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
			if (data.length <= SMALL) return ask("write", { path }, signal, data);
			const there = await computer.stat(path, false, signal).catch((error) => {
				if (error.code !== "not_found") throw error;
			});
			if (there?.kind === "directory") throw new ComputerError("is_directory", `Is a folder: ${path}`);
			const target = there?.kind === "symlink" ? await computer.realpath(path, signal) : path; // a link stays a link
			const unfinished = `${target}.${crypto.randomUUID()}.part`;
			try {
				await computer.append(unfinished, data, signal);
				await ask("replace", { from: unfinished, to: target }, signal);
			} catch (error) {
				await computer.remove(unfinished, { force: true }).catch(() => {});
				throw error;
			}
		},

		async append(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
			for (let at = 0; at === 0 || at < data.length; at += PART) await ask("append", { path }, signal, data.subarray(at, at + PART));
		},

		/** Runs a command to its end and gives its exit code. `signal` stops it. The computer stays awake until then. */
		async run({ onStart, onOutput, ...command }: Command, signal?: AbortSignal): Promise<number> {
			const response = await call("run", { id: crypto.randomUUID(), ...command }, signal);
			let started = false;
			for await (const { kind, data } of frames(response.body!)) {
				if (!started && kind !== FAILED) onStart?.();
				started = true;
				if (kind === OUT) await onOutput("stdout", data);
				if (kind === ERR) await onOutput("stderr", data);
				if (kind === EXIT) return Number(Buffer.from(data).toString());
				if (kind === FAILED) throw new ComputerError("unknown", Buffer.from(data).toString());
			}
			throw new ComputerError("unknown", "The computer was stopped or lost while the command ran");
		},
	};
	return computer;
}
