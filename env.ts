// Pi's way of using a machine (`ExecutionEnv`), on a Rivet computer.
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExecutionEnv, err, ExecutionError, FileError, type FileErrorCode, LineScanner, ok,
	type Result, type ShellExecOptions, type ShellExecResult, StreamDecoder, toError,
} from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/pi-roam/v1";
import { type Computer, ComputerError, HOME, PART } from "./computer/client.ts";

/** Where Roam puts files that people attach. */
export const UPLOADS = `${HOME}/.pi/uploads`;
/** Where long output is kept. Not in /tmp, which is empty after sleep. */
export const OUTPUTS = `${HOME}/.pi/output`;
export const OUTPUT_MAX = 4 * 1024 * 1024; // bytes kept of one output; a computer holds 1 GB in all

export function computerEnv(computer: Computer, { id, cwd }: { id: string; cwd: string }): ExecutionEnv {
	const running = new Set<AbortController>();

	function absolute(path: string): string {
		if (path === "~" || path.startsWith("~/")) return posix.join(HOME, path.slice(1));
		if (path.startsWith("file://")) return fileURLToPath(path, { windows: false });
		return posix.resolve("/", env.cwd, path);
	}
	/** Resolves `path`, runs `work`, and maps any failure into Pi's `Result<T, FileError>`. */
	async function withPath<T>(path: string, { abortSignal: signal }: Context, work: (full: string, signal?: AbortSignal) => Promise<T>): Promise<Result<T, FileError>> {
		let full = path;
		try {
			signal?.throwIfAborted();
			full = absolute(path);
			return ok(await work(full, signal));
		} catch (error) {
			const cause = toError(error);
			return err(new FileError(fileErrorCode(error, signal), cause.message, full, cause));
		}
	}
	async function requireDir(path: string, signal?: AbortSignal): Promise<void> {
		const { kind } = await computer.stat(path, true, signal);
		if (kind !== "directory") throw new ComputerError("not_directory", `Not a folder: ${path}`);
	}
	const readText = async (path: string, signal?: AbortSignal) => Buffer.from(await computer.read(path, signal)).toString();
	const tempPath = (prefix = "", suffix = "") => `/tmp/${prefix}${crypto.randomUUID()}${suffix}`;

	const env: ExecutionEnv = {
		id,
		cwd,
		absolutePath: (path, ctx) => withPath(path, ctx, async (full) => full),
		joinPath: async (parts) => ok(posix.join(...parts)),
		canonicalPath: (path, ctx) => withPath(path, ctx, computer.realpath),

		fileInfo: (path, ctx) => withPath(path, ctx, (full, signal) => computer.stat(full, false, signal)),
		async exists(path, ctx) {
			const found = await env.fileInfo(path, ctx);
			if (found.ok) return ok(true);
			return found.error.code === "not_found" ? ok(false) : found;
		},
		readBinaryFile: (path, ctx) => withPath(path, ctx, computer.read),
		readTextFile: (path, ctx) => withPath(path, ctx, readText),
		writeFile: (path, data, ctx) => withPath(path, ctx, (full, signal) => computer.write(full, toBytes(data), signal)),
		appendFile: (path, data, ctx) => withPath(path, ctx, (full, signal) => computer.append(full, toBytes(data), signal)),
		truncateFile: (path, size, ctx) => withPath(path, ctx, async (full, signal) => {
			assertValid(isCount(size));
			await computer.truncate(full, size, signal);
		}),
		renameFile: (from, to, ctx) => withPath(from, ctx, (full, signal) => computer.rename(full, absolute(to), signal)),
		remove: (path, options, ctx) => withPath(path, ctx, (full, signal) => computer.remove(full, options ?? {}, signal)),
		createDir: (path, options, ctx) => withPath(path, ctx, (full, signal) => computer.mkdir(full, options?.recursive ?? true, signal)),
		listDir: (path, ctx) => withPath(path, ctx, computer.list),
		// A computer saves every change before it answers, so these two only check that the path exists.
		flushFile: (path, ctx) => withPath(path, ctx, async (full, signal) => void (await computer.stat(full, true, signal))),
		flushDir: (path, ctx) => withPath(path, ctx, requireDir),
		// Roam uses this only for the settings of MCP servers, which can't run here.
		watch: (_targets, _report, ctx) => withPath("/", ctx, () => Promise.reject(new ComputerError("not_supported", "A Rivet computer doesn't tell when files change"))),

		createTempDir: (prefix, ctx) => withPath("/tmp", ctx, async (_, signal) => {
			assertValid(!prefix?.includes("/"));
			const path = tempPath(prefix);
			await computer.mkdir(path, false, signal);
			return path;
		}),
		createTempFile: (options, ctx) => withPath("/tmp", ctx, async (_, signal) => {
			assertValid(!options?.prefix?.includes("/") && !options?.suffix?.includes("/"));
			const path = tempPath(options?.prefix, options?.suffix);
			await computer.write(path, new Uint8Array(), signal);
			return path;
		}),

		// Pi reads big files and folders bit by bit through these. A computer gives a folder whole, once.
		openDirReader: (path, ctx) => withPath(path, ctx, async (full, signal) => {
			await requireDir(full, signal);
			const reader = closable(async (signal) => ({ entries: await computer.list(full, signal), at: 0 }));
			return {
				next: (max, ctx) => withPath(full, ctx, async (_, signal) => {
					assertValid(isCount(max) && max > 0);
					const list = await reader.get(signal);
					const entries = list.entries.slice(list.at, list.at + max);
					list.at += entries.length;
					return { entries, done: list.at === list.entries.length };
				}),
				close: reader.close,
			};
		}),
		openBinaryReader: (path, options, ctx) => withPath(path, ctx, async (full, signal) => {
			const info = await computer.stat(full, !options?.noFollow, signal);
			if (info.kind === "directory") throw new ComputerError("is_directory", `Is a folder: ${full}`);
			assertValid(info.kind === "file");
			// A small file is read at once, and stays as it was. Of a big one, many only want the size, so it is read part by
			// part; Pi's read tool asks for `info` before and after, to see whether it changed.
			const small = info.size <= PART ? await computer.read(full, signal) : undefined;
			const reader = closable(async () => small);
			return {
				info: (ctx) => withPath(full, ctx, async (_, signal) => {
					const data = await reader.get();
					return data ? { ...info, size: data.length } : computer.stat(full, true, signal);
				}),
				read: (offset, length, ctx) => withPath(full, ctx, async (_, signal) => {
					assertValid(isCount(offset) && isCount(length));
					const data = await reader.get();
					return Uint8Array.from(data ? data.subarray(offset, offset + length) : await computer.readPart(full, offset, length, signal));
				}),
				scanLines: ({ startLine, endLine }, ctx) => withPath(full, ctx, async (_, signal) => {
					const scanner = new LineScanner(startLine, endLine);
					const data = await reader.get();
					if (data) scanner.push(data);
					else for (let offset = 0; offset < info.size; offset += PART) scanner.push(await computer.readPart(full, offset, PART, signal));
					return scanner.finish();
				}),
				close: reader.close,
			};
		}),
		openTextLineReader: (path, ctx) => withPath(path, ctx, async (full, signal) => {
			const lines = linesOf(await readText(full, signal));
			const reader = closable(async () => lines.values());
			return {
				readLine: (ctx) => withPath(full, ctx, async () => (await reader.get()).next().value),
				close: reader.close,
			};
		}),
		readTextLines: (path, options, ctx) => withPath(path, ctx, async (full, signal) =>
			linesOf(await readText(full, signal)).slice(0, Math.max(0, options?.maxLines ?? Number.POSITIVE_INFINITY)).map((line) => line.text)),

		async exec(command, options, ctx) {
			const stop = new AbortController();
			running.add(stop);
			try {
				return await exec(computer, command, absolute(options?.cwd ?? "."), options ?? {}, ctx, stop);
			} finally {
				running.delete(stop);
			}
		},
		async cleanup() {
			for (const stop of running) stop.abort();
		},
	};
	return env;
}

async function exec(
	computer: Computer, command: string | readonly string[], cwd: string, options: ShellExecOptions, ctx: Context, stop: AbortController,
): Promise<Result<ShellExecResult, ExecutionError>> {
	const { env = {}, inheritEnv = true, timeout, onOutput, spill } = options;
	const fail = (code: ExecutionError["code"], message: string, cause?: Error) => err<ShellExecResult, ExecutionError>(new ExecutionError(code, message, cause));
	if (command.length === 0) return fail("spawn_error", "No command");
	if (timeout !== undefined && !(timeout > 0 && timeout <= 2_147_483)) return fail("timeout", "Invalid timeout");
	if (Object.keys(env).some((name) => !/^[^-=\0][^=\0]*$/.test(name))) return fail("spawn_error", "Invalid name of an environment variable");
	const program = typeof command === "string" ? undefined : command[0]; // text runs in a shell, which reports a missing program itself
	// agentOS itself still adds HOME, PATH and a few others.
	if (!inheritEnv) {
		const envPairs = Object.entries(env).map(([k, v]) => `${k}=${v}`);
		command = ["env", "-i", ...envPairs, ...(typeof command === "string" ? ["sh", "-c", command] : command)];
	}

	let started = false, timedOut = false, timer: NodeJS.Timeout | undefined;
	function onStart() {
		started = true;
		if (timeout !== undefined) timer = setTimeout(() => { timedOut = true; stop.abort(); }, timeout * 1000);
	}
	const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, stop.signal]) : stop.signal;

	const decoders = { stdout: new StreamDecoder(), stderr: new StreamDecoder() };
	function emit(stream: "stdout" | "stderr", data?: Uint8Array) {
		const text = decoders[stream].decode(data);
		if (!text || signal.aborted) return;
		try {
			onOutput?.(text, ctx, { stream });
		} catch (error) {
			throw new ExecutionError("callback_error", toError(error).message, toError(error));
		}
	}
	const kept: Uint8Array[] = [];
	let bytes = 0;
	/** Long output is also kept in a file, which the agent can read later.
	 * Written at the end: the computer saves its disk after every call, and a command can print faster than that. */
	async function saveOutput(): Promise<string | undefined> {
		if (!spill) return;
		const output = Buffer.concat(kept);
		if (bytes <= spill.afterBytes && linesOf(output.toString("latin1")).length <= spill.afterLines) return;
		await removeOldOutputs(computer);
		const path = `${OUTPUTS}/${Date.now()}-${crypto.randomUUID()}.log`;
		const note = bytes > OUTPUT_MAX ? `\n[Only the first ${OUTPUT_MAX / 1024 / 1024} MB of the output are kept here]\n` : "";
		await computer.write(path, Buffer.concat([output.subarray(0, OUTPUT_MAX), Buffer.from(note)]));
		return path;
	}

	let result: Result<ShellExecResult, ExecutionError>;
	let beginning = ""; // first 200 chars of output, used to distinguish missing-program exit 127 from shell exit 127
	try {
		signal.throwIfAborted();
		const exitCode = await computer.run({
			command, cwd,
			...(inheritEnv && options.env && { env }),
			onStart,
			onOutput(stream, data) {
				if (beginning.length < 200) beginning += Buffer.from(data).toString();
				if (spill && bytes < OUTPUT_MAX) kept.push(data);
				bytes += data.length;
				emit(stream, data);
			},
		}, signal);
		emit("stdout");
		emit("stderr");
		signal.throwIfAborted();
		const noProgram = program !== undefined && exitCode === 127 && NO_PROGRAM.test(beginning);
		result = noProgram ? fail("spawn_error", `No such program: ${program}`) : ok({ exitCode });
	} catch (error) {
		if (timedOut) result = fail("timeout", `timeout:${timeout}`);
		else if (signal.aborted) result = fail("aborted", "aborted");
		else if (error instanceof ExecutionError) result = err(error);
		else result = fail(started ? "unknown" : "spawn_error", toError(error).message, toError(error));
	}
	clearTimeout(timer);
	const spillPath = await saveOutput().catch(() => undefined); // how the command ended matters more
	if (spillPath) (result.ok ? result.value : result.error).spillPath = spillPath;
	return result;
}

/** Keeps the 20 most recent spill files; names start with their timestamp. */
async function removeOldOutputs(computer: Computer): Promise<void> {
	const outputs = await computer.list(OUTPUTS).catch(() => []); // no such folder yet
	for (const { path } of outputs.slice(0, -19)) await computer.remove(path, { force: true });
}

const NO_PROGRAM = /ENOENT: command not found on sidecar path|^\/bin\/sh: 1: .*: not found|^env: .*No such file/; // agentOS, Linux, and `env -i`
const toBytes = (data: string | Uint8Array): Uint8Array => (typeof data === "string" ? Buffer.from(data) : Uint8Array.from(data)); // a copy: a big file is sent in parts
const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;

function fileErrorCode(error: unknown, signal?: AbortSignal): FileErrorCode {
	if (signal?.aborted) return "aborted";
	if (error instanceof ComputerError) return error.code;
	if (error instanceof RangeError) return "invalid";
	return "unknown";
}

function assertValid(is: boolean): void {
	if (!is) throw new ComputerError("invalid", "Invalid argument");
}

/** A value that can no longer be used after `close`. It is made at the first use. */
function closable<T>(make: (signal?: AbortSignal) => Promise<T>) {
	let value: T | undefined, closed = false;
	return {
		async get(signal?: AbortSignal): Promise<T> {
			if (closed) throw new ComputerError("invalid", "This reader is closed");
			return (value ??= await make(signal));
		},
		async close() {
			closed = true;
			value = undefined;
		},
	};
}

function linesOf(text: string): { text: string; terminated: boolean }[] {
	const parts = text.split("\n");
	const last = parts.pop()!;
	const lines = parts.map((line) => ({ text: line, terminated: true }));
	return last === "" ? lines : [...lines, { text: last, terminated: false }];
}
