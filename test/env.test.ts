// Pi's own tests for machines, on a Rivet computer. With COMPUTER_IMAGE set, on a Linux one.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createEnvConformance } from "@earendil-works/pi-durable/testing";
import { createReadTool, createEditTool, createWriteTool, createBashTool } from "@earendil-works/pi-durable/tools";
import { HOME, PART } from "../computer/client.ts";
import { computerEnv, OUTPUT_MAX, OUTPUTS } from "../env.ts";
import { wait, world } from "./kit.ts";

const onLinux = Boolean(process.env.COMPUTER_IMAGE);
const w = await world(60_000);
const computer = w.computer("env");
after(async () => {
	await w.destroy("env");
	await w.end();
});

function errorCode(result: { ok: true } | { ok: false; error: { code: string } }) {
	return result.ok ? undefined : result.error.code;
}

/** Every case gets a folder of its own. */
async function withEnv(use: (env: ExecutionEnv) => Promise<void>) {
	const env = computerEnv(computer, { id: "test", cwd: `${HOME}/test-${crypto.randomUUID()}` });
	getOrThrow(await env.createDir(".", undefined, ctx));
	try {
		await use(env);
	} finally {
		await env.cleanup(ctx);
	}
}

test("Pi coding tools and shell search", () => withEnv(async env => {
	let output = "";
	const api = {
		env, output(text: string) { output += text; },
		retainedOutput: () => ({ text: output, truncated: false }),
	} as never;
	const path = "src/file.txt";
	await createWriteTool().execute({ path, content: "first\nsecond\n" }, api, ctx);
	await createEditTool().execute({ path, edits: [{ oldText: "first", newText: "updated" }] }, api, ctx);
	const read = await createReadTool().execute({ path }, api, ctx);
	assert.match(JSON.stringify(read), /updated/);
	await createBashTool().execute({ command: "grep updated src/file.txt && find src -type f && ls src" }, api, ctx);
	assert.equal(output, "updated\nsrc/file.txt\nfile.txt\n");
}));

test("Files upload, listing, prompt reads, temp paths and errors", () => withEnv(async env => {
	getOrThrow(await env.writeFile(".upload", new Uint8Array([65]), ctx));
	getOrThrow(await env.appendFile(".upload", "B\nC!", ctx));
	getOrThrow(await env.truncateFile(".upload", 4, ctx));
	getOrThrow(await env.flushFile(".upload", ctx));
	getOrThrow(await env.renameFile(".upload", "AGENTS.md", ctx));
	getOrThrow(await env.flushDir(".", ctx));
	assert.equal(getOrThrow(await env.canonicalPath("AGENTS.md", ctx)), env.cwd + "/AGENTS.md");
	assert.equal(getOrThrow(await env.absolutePath("~/" + env.cwd.split("/").at(-1), ctx)), env.cwd);
	assert.equal(getOrThrow(await env.absolutePath("file://" + HOME, ctx)), HOME);
	assert.deepEqual(getOrThrow(await env.readTextLines("AGENTS.md", undefined, ctx)), ["AB", "C"]);
	assert.equal(getOrThrow(await env.listDir(".", ctx))[0].name, "AGENTS.md");
	const dir = getOrThrow(await env.createTempDir("pi-", ctx));
	const temp = getOrThrow(await env.createTempFile({ suffix: ".txt" }, ctx));
	assert.ok(temp.endsWith(".txt"));
	getOrThrow(await env.remove(dir, { recursive: true }, ctx));
	getOrThrow(await env.remove(temp, undefined, ctx));
	assert.equal(errorCode(await env.readBinaryFile(temp, ctx)), "not_found");
}));

test("spill includes raw prefix and partial line, callbacks and cleanup", () => withEnv(async env => {
	let seen = "";
	const result = getOrThrow(await env.exec("printf '%s\\nend' \"$WORD\"", {
		env: { WORD: "hello" }, spill: { afterBytes: 100, afterLines: 1 }, onOutput: text => seen += text,
	}, ctx));
	assert.equal(seen, "hello\nend");
	assert.equal(getOrThrow(await env.readTextFile(result.spillPath!, ctx)), seen);
	const bad = await env.exec("echo hi", { onOutput() { throw Error("stop"); } }, ctx);
	assert.equal(errorCode(bad), "callback_error");
	const running = env.exec("sleep 5", undefined, ctx);
	await env.cleanup(ctx);
	assert.equal(errorCode(await running), "aborted");
}));

test("the start of long output is saved, in a place that is kept", () => withEnv(async env => {
	for (let n = 10; n < 35; n++) await computer.write(`${OUTPUTS}/${n}.log`, Buffer.from("old"));
	let seen = "";
	const { exitCode, spillPath } = getOrThrow(await env.exec(`head -c ${OUTPUT_MAX + 9} /dev/zero | tr '\\0' z; echo; exit 3`, {
		spill: { afterBytes: 50_000, afterLines: 10 }, onOutput: text => seen += text,
	}, ctx));
	assert.equal(exitCode, 3);
	assert.equal(seen, "z".repeat(OUTPUT_MAX + 9) + "\n");
	assert.equal(getOrThrow(await env.readTextFile(spillPath!, ctx)), "z".repeat(OUTPUT_MAX) + "\n[Only the first 4 MB of the output are kept here]\n");
	const kept = (await computer.list(OUTPUTS)).map(({ path }) => path);
	assert.ok(kept.includes(spillPath!) && kept.length === 20, "old ones go");
}));

test("how a command ended is told, whether its output could be saved or not", () => withEnv(async env => {
	const spill = { afterBytes: 2, afterLines: 5 };
	const unsaved = { ...computer, write: () => Promise.reject(Error("not saved")) };
	assert.deepEqual(getOrThrow(await computerEnv(unsaved, env).exec("echo long; exit 3", { spill }, ctx)), { exitCode: 3 });
	const lost = computerEnv({ ...computer, run: async ({ onOutput }) => { await onOutput("stdout", Buffer.from("long")); throw Error("lost"); } }, env);
	const result = await lost.exec("sleep 5", { spill }, ctx);
	assert.ok(!result.ok);
	assert.equal(result.error.message, "lost");
	assert.equal(getOrThrow(await env.readTextFile(result.error.spillPath!, ctx)), "long");
}));

test("the time limit counts from the start of the program", () => withEnv(async env => {
	const slow = computerEnv({ ...computer, run: async ({ onStart }) => { await wait(400); onStart?.(); return 0; } }, env);
	assert.equal(getOrThrow(await slow.exec("true", { timeout: 0.2 }, ctx)).exitCode, 0);
	assert.equal(errorCode(await env.exec("sleep 9", { timeout: 0.2 }, ctx)), "timeout");
}));

test("a command that is lost after it started is no spawn error", () => withEnv(async env => {
	const lost = computerEnv({ ...computer, run: async ({ onStart }) => { onStart?.(); throw Error("lost"); } }, env);
	assert.equal(errorCode(await lost.exec("sleep 5", undefined, ctx)), "unknown");
}));

test("a big write keeps the file's rights, and a link to it", () => withEnv(async env => {
	getOrThrow(await env.exec("mkdir there; echo a > there/program; chmod 751 there/program; ln -s there/program link", undefined, ctx));
	getOrThrow(await env.writeFile("link", Buffer.alloc(PART + 1, "b"), ctx));
	let seen = "";
	getOrThrow(await env.exec("stat -c %a%s there/program; readlink link; ls there", { onOutput: text => seen += text }, ctx));
	assert.equal(seen, `751${PART + 1}\nthere/program\nprogram\n`);
	assert.equal(errorCode(await env.writeFile("there", Buffer.alloc(PART + 1), ctx)), "is_directory");
}));

test("Pi's tools change the file behind a link, and a link to nothing is an error or makes the file", () => withEnv(async env => {
	getOrThrow(await env.exec("mkdir there; echo old > there/file; ln -s there/file link; ln -s $PWD/link again; ln -s there/none nothing", undefined, ctx));
	const api = { env } as never;
	await createEditTool().execute({ path: "link", edits: [{ oldText: "old", newText: "new" }] }, api, ctx);
	assert.equal(getOrThrow(await env.readTextFile("there/file", ctx)), "new\n");
	await createWriteTool().execute({ path: "again", content: "newer" }, api, ctx);
	getOrThrow(await env.appendFile("again", " still", ctx));
	assert.equal(getOrThrow(await env.readTextFile("there/file", ctx)), "newer still");

	for (const size of [1, PART + 1]) {
		const written = await env.writeFile("nothing", Buffer.alloc(size), ctx);
		if (written.ok) assert.equal(getOrThrow(await env.fileInfo("there/none", ctx)).size, size);
		else assert.equal(written.error.code, "not_found");
		assert.equal(getOrThrow(await env.fileInfo("nothing", ctx)).kind, "symlink");
		getOrThrow(await env.remove("there/none", { force: true }, ctx));
	}
}));

test("a big file is read part by part, and only when somebody wants it", () => withEnv(async env => {
	getOrThrow(await env.exec("truncate -s 300M empty", undefined, ctx));
	const start = Date.now(), reader = getOrThrow(await env.openBinaryReader("empty", undefined, ctx));
	assert.equal(getOrThrow(await reader.info(ctx)).size, 300 * 1024 ** 2);
	assert.deepEqual(getOrThrow(await reader.read(200_000_000, 3, ctx)), new Uint8Array(3));
	assert.ok(Date.now() - start < 1000);
	await reader.close(ctx);
	assert.equal(errorCode(await reader.info(ctx)), "invalid");
	assert.ok((await computer.read("/dev/zero")).length <= PART, "a file without an end");
}));

test("abort retains the spill and stops the running command", () => withEnv(async env => {
	const stop = new AbortController();
	const result = await env.exec("printf abc; sleep 5", {
		spill: { afterBytes: 2, afterLines: 5 },
		onOutput() { stop.abort(); },
	}, withAbortSignal(stop.signal, ctx));
	assert.ok(!result.ok);
	assert.equal(result.error.code, "aborted");
	assert.equal(getOrThrow(await env.readTextFile(result.error.spillPath!, ctx)), "abc");
}));

test("exec honors inheritEnv and validates cwd and timeout", () => withEnv(async env => {
	let output = "";
	const result = getOrThrow(await env.exec(["env"], {
		env: { TOKEN_FOR_TEST: "a b" }, inheritEnv: false, onOutput: text => output += text,
	}, ctx));
	assert.equal(result.exitCode, 0);
	// AgentOS injects these defaults into every program, including children of env -i.
	const lines = output.trimEnd().split("\n");
	assert.ok(lines.includes("TOKEN_FOR_TEST=a b"));
	const names = lines.map(line => line.split("=")[0]).filter(name => name !== "TOKEN_FOR_TEST");
	assert.deepEqual(names.sort(), onLinux ? [] : ["HOME", "LOGNAME", "PATH", "PWD", "SHELL", "TMPDIR", "USER"]);
	assert.equal(getOrThrow(await env.exec(["sh", "-c", "exit 127"], undefined, ctx)).exitCode, 127);
	for (const inheritEnv of [true, false]) assert.equal(errorCode(await env.exec(["no-such-program"], { inheritEnv }, ctx)), "spawn_error");
	// Text runs in a shell, so there a missing program is the shell's exit code.
	for (const inheritEnv of [true, false]) assert.equal(getOrThrow(await env.exec("no-such-program", { inheritEnv }, ctx)).exitCode, 127);
	assert.equal(errorCode(await env.exec("pwd", { cwd: "missing" }, ctx)), "spawn_error");
	assert.equal(errorCode(await env.exec("pwd", { timeout: -1 }, ctx)), "timeout");
}));

const cases = createEnvConformance({
	withEnv,
	assertions: {
		...assert, partialDeepEqual: assert.partialDeepStrictEqual,
		greaterThan: (a, b) => assert.ok(a > b),
		rejects: async (operation, message) => assert.rejects(operation, (e: Error) => e.message.includes(message)),
	},
});
/** Why a computer can't do what this case asks, if so. */
function missing(name: string): string | false {
	if (name.startsWith("watch ")) return "no file events";
	if (onLinux && name.startsWith("exec reports the stream")) return "Rivet's Docker provider mixes output and errors";
	return false;
}
for (const item of cases) test(item.name, { skip: missing(item.name) }, item.run);
