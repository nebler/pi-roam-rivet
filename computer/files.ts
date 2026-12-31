// Does the file calls of a computer: guest.js does them on the computer itself, as the user of its programs.
// Only the bytes of a file are read from outside, which is much faster.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { FileErrorCode, FileInfo } from "@earendil-works/pi-durable/env";
import type { AgentOs } from "@rivet-dev/agentos";
import { ComputerError, PART } from "./client.ts";

export const READS = ["stat", "list", "realpath", "read"];
export const CHANGES = ["write", "append", "truncate", "mkdir", "remove", "rename", "replace"];

const GUEST = readFileSync(new URL("guest.js", import.meta.url), "utf8");
const DO_CALL = `(() => {
	${GUEST}
	try {
		return { result: calls[inputs.op](inputs.args) ?? null };
	} catch (error) {
		return { error: error.message };
	}
})()`;

export async function fileCall(vm: AgentOs, op: string, args: any, data?: Uint8Array): Promise<unknown> {
	try {
		if (op === "read") {
			const file = await onComputer(vm, "realpath", { path: args.path });
			return await vm.filesystem.readFileRange(file, args.offset, Math.min(args.length, PART));
		}
		if (op === "list") return await list(vm, args.path);
		const result = await onComputer(vm, op, { ...args, ...(data && { data: Buffer.from(data).toString("base64") }) });
		return op === "stat" ? { ...result, path: args.path } : result;
	} catch (error) {
		throw asComputerError(error);
	}
}

async function onComputer(vm: AgentOs, op: string, args: any): Promise<any> {
	const answer = await vm.javascript.evaluate<{ result: any; error?: string }>(DO_CALL, { format: "commonjs", inputs: { op, args } });
	if (answer.outcome !== "succeeded") throw new Error(answer.error.message);
	if (answer.value.error) throw new Error(answer.value.error);
	return answer.value.result;
}

/** In parts, because agentOS doesn't take an answer of any size. */
async function list(vm: AgentOs, path: string): Promise<FileInfo[]> {
	const all: FileInfo[] = [];
	for (let after = ""; ; ) {
		const { names, entries } = await onComputer(vm, "list", { path, after, count: 5000 });
		for (const entry of entries) all.push({ ...entry, path: posix.join(path, entry.name) });
		if (names.length < 5000) return all;
		after = names.at(-1);
	}
}

const CODES: Record<string, FileErrorCode> = {
	ENOENT: "not_found", ENOTDIR: "not_directory", EISDIR: "is_directory",
	EACCES: "permission_denied", EPERM: "permission_denied", EROFS: "permission_denied",
	EEXIST: "invalid", ENOTEMPTY: "invalid", EINVAL: "invalid", ELOOP: "invalid",
	ENOSYS: "not_supported", EXDEV: "not_supported",
};

/** agentOS puts the POSIX name into the message. An error without one stays as it is, and actor.ts keeps it from the chat. */
export function asComputerError(error: any): any {
	if (error instanceof ComputerError) return error;
	const text = String(error?.message);
	if (/ENOSPC|maximum filesystem size/.test(text)) return new ComputerError("unknown", "The computer is full: its files can take 1 GB");
	const code = CODES[/\bE[A-Z]{3,}\b/.exec(text)?.[0] ?? ""];
	return code ? new ComputerError(code, text.replace(/^sidecar rejected request \d+: /, "")) : error;
}
