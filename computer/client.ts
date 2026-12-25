// What a computer can do, and how to ask it. `Send` carries one call to the computer's actor: Roam's server hands it to
// Rivet (host-process.ts), and a chat's worker hands it to Roam's server (relay.ts).
import { ERR, EXIT, FAILED, frames, OUT, pack } from "./wire.ts";

export const HOME = "/home/agentos"; // the only folder that is kept while a computer sleeps
export const PART = 256 * 1024; // bigger files travel in parts of this size; Roam drops a connection over 1 MB in one message

export type Entry = { name: string; path: string; kind: "file" | "directory" | "symlink"; size: number; mtimeMs: number };

export type ErrorCode = "not_found" | "not_directory" | "is_directory" | "permission_denied" | "invalid" | "not_supported" | "aborted" | "unknown";

export class ComputerError extends Error {
	readonly code: ErrorCode;
	constructor(code: ErrorCode, message: string) {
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
	onOutput(stream: "stdout" | "stderr", data: Uint8Array): void | Promise<void>;
};

export type Computer = ReturnType<typeof openComputer>;

/** All paths are absolute. Every call wakes a sleeping computer. */
export function openComputer(send: Send) {
	async function call(op: string, args: unknown, signal?: AbortSignal, data?: Uint8Array): Promise<Response> {
		const response = await send(op, pack(args, data), signal);
		if (response.ok) return response;
		const { code, message } = (await response.json()) as { code: ErrorCode; message: string };
		throw new ComputerError(code, message);
	}
	const ask = async (...args: Parameters<typeof call>) => (await call(...args)).json();

	const computer = {
		stat: (path: string, follow: boolean, signal?: AbortSignal): Promise<Entry> => ask("stat", { path, follow }, signal),
		list: (path: string, signal?: AbortSignal): Promise<Entry[]> => ask("list", { path }, signal),
		realpath: (path: string, signal?: AbortSignal): Promise<string> => ask("realpath", { path }, signal),
		truncate: (path: string, size: number, signal?: AbortSignal): Promise<void> => ask("truncate", { path, size }, signal),
		mkdir: (path: string, recursive: boolean, signal?: AbortSignal): Promise<void> => ask("mkdir", { path, recursive }, signal),
		remove: (path: string, options: { recursive?: boolean; force?: boolean }, signal?: AbortSignal): Promise<void> => ask("remove", { path, ...options }, signal),
		rename: (from: string, to: string, signal?: AbortSignal): Promise<void> => ask("rename", { from, to }, signal),

		async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
			const parts: Uint8Array[] = [];
			let offset = 0, part: Uint8Array;
			do {
				part = new Uint8Array(await (await call("read", { path, offset, length: PART }, signal)).arrayBuffer());
				parts.push(part);
				offset += part.length;
			} while (part.length === PART);
			return Buffer.concat(parts);
		},

		/** Makes missing parent folders. A big file is sent under another name first, so the old one is replaced whole or not at all. */
		async write(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
			if (data.length <= PART) return ask("write", { path }, signal, data);
			const unfinished = `${path}.${crypto.randomUUID()}.part`;
			try {
				await computer.append(unfinished, data, signal);
				await computer.rename(unfinished, path, signal);
			} catch (error) {
				await computer.remove(unfinished, { force: true }).catch(() => {});
				throw error;
			}
		},

		async append(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
			for (let at = 0; at === 0 || at < data.length; at += PART) await ask("append", { path }, signal, data.subarray(at, at + PART));
		},

		/** Runs a command to its end and gives its exit code. `signal` stops it. The computer stays awake until then. */
		async run({ onOutput, ...command }: Command, signal?: AbortSignal): Promise<number> {
			const response = await call("run", { id: crypto.randomUUID(), ...command }, signal);
			for await (const { kind, data } of frames(response.body!)) {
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
