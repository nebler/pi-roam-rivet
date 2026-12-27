// Does the file calls of a computer: guest.js does them on the computer itself, as the user of its programs.
import { readFileSync } from "node:fs";
import type { FileErrorCode } from "@earendil-works/pi-durable/env";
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
		if (op === "read") return await vm.filesystem.readFileRange(args.path, args.offset, Math.min(args.length, PART));
		const inputs = { op, args: { ...args, ...(data && { data: Buffer.from(data).toString("base64") }) } };
		const answer = await vm.javascript.evaluate<{ result: any; error?: string }>(DO_CALL, { format: "commonjs", inputs });
		if (answer.outcome !== "succeeded") throw new Error(answer.error.message);
		if (answer.value.error) throw new Error(answer.value.error);
		return answer.value.result;
	} catch (error) {
		throw asComputerError(error);
	}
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
