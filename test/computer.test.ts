// The real thing: Rivet, agentOS and one or more computers. Run one part:
//   node --test --test-name-pattern=sleep test/computer.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { type Computer, HOME, openComputer, PART } from "../computer/client.ts";
import { fileCall } from "../computer/files.ts";
import { startAgentOs } from "../computer/machine.ts";
import { unpack } from "../computer/wire.ts";
import { HostProcess } from "../host-process.ts";
import { run, until, wait, world } from "./kit.ts";

type World = Awaited<ReturnType<typeof world>>;
function part(name: string, sleepMs: number, check: (w: World) => Promise<void>) {
	test(name, { timeout: 100_000 }, async () => {
		const w = await world(sleepMs);
		try {
			await check(w);
		} finally {
			await w.end();
		}
	});
}
const text = async (computer: Computer, name: string) => Buffer.from(await computer.read(`${HOME}/${name}`)).toString();
const code = (wanted: string) => (error: any) => {
	assert.equal(error.code, wanted, error.message);
	return true;
};

test("a file that is replaced while it is read is read again", async () => {
	let letter = "a";
	const c = openComputer(async (op, body) => {
		if (op === "stat") return Response.json({ size: PART + 1, mtimeMs: letter.charCodeAt(0) });
		const { offset } = unpack(body).args;
		const answer = new Response(Buffer.alloc(offset === 0 ? PART : 1, letter));
		if (offset === 0) letter = letter === "a" ? "b" : "c"; // twice, each time after the first part
		return answer;
	});
	assert.equal(new Set(await c.read("/file")).size, 1);
});

test("an error of Rivet itself has no code that Pi knows", async () => {
	const c = openComputer(async () => Response.json({ group: "actor", code: "invalid_key", message: "Too long" }, { status: 400 }));
	await assert.rejects(c.list(HOME), code("unknown"));
});

test("a file is not replaced if we can't see what is there", async () => {
	const asked: string[] = [];
	const c = openComputer(async (op) => {
		asked.push(op);
		return Response.json({ code: "unknown", message: "No" }, { status: 400 });
	});
	await assert.rejects(c.write("/file", new Uint8Array(300_000)), code("unknown"));
	assert.deepEqual(asked, ["stat"]);
});

test("one read gives at most a part", async () => {
	const filesystem = { readFileRange: async (_path: string, _offset: number, length: number) => length };
	const javascript = { evaluate: async () => ({ outcome: "succeeded", value: { result: "/file" } }) };
	assert.equal(await fileCall({ filesystem, javascript } as any, "read", { path: "/file", offset: 0, length: PART + 1 }), PART);
});

part("files", 5000, async (w) => {
	const c = w.computer("with / odd, ü key");
	assert.deepEqual(await c.list(HOME), []);
	for (const size of [0, 1, PART, PART + 1, 9_000_000]) {
		const data = randomBytes(size); // not text, which agentOS sends in another way
		await c.write(`${HOME}/new folder/ünï 日本`, data);
		assert.equal(Buffer.compare(await c.read(`${HOME}/new folder/ünï 日本`), data), 0, `${size} bytes`);
	}
	assert.equal((await c.list(`${HOME}/new folder`)).length, 1, "no unfinished file is left");

	await Promise.all(["a", "b"].map((letter) => c.append(`${HOME}/log`, Buffer.alloc(PART, letter))));
	assert.match((await text(c, "log")).replace(/(.)\1+/g, "$1"), /^(ab|ba)$/, "two writers don't mix");
	const stop = new AbortController();
	const givenUp = c.write(`${HOME}/log`, Buffer.alloc(20_000_000), stop.signal);
	setTimeout(() => stop.abort(), 100);
	await assert.rejects(givenUp);
	assert.equal((await c.stat(`${HOME}/log`, true)).size, 2 * PART, "a write that is given up leaves the old file");

	await assert.rejects(c.truncate(`${HOME}/log`, 2 ** 31), /is full/);

	await run(c, "mkdir -p a/b; echo hi > a/b/c; ln -s a/b/c link; ln -s nowhere dead");
	assert.equal(await text(c, "link"), "hi\n");
	assert.equal(await c.realpath(`${HOME}/link`), `${HOME}/a/b/c`);
	assert.equal((await c.stat(`${HOME}/dead`, false)).kind, "symlink");
	await assert.rejects(c.stat(`${HOME}/dead`, true), code("not_found"));
	await assert.rejects(c.read(`${HOME}/none`), code("not_found"));
	await assert.rejects(c.read(`${HOME}/a`), code("is_directory"));
	await assert.rejects(c.list(`${HOME}/log`), code("not_directory"));
	await assert.rejects(c.mkdir(`${HOME}/no/no`, false), code("not_found"));
	await assert.rejects(c.remove(`${HOME}/a`, {}), code("invalid"));
	await c.remove(`${HOME}/a`, { recursive: true });
	await c.remove(`${HOME}/a`, { force: true });
	await c.write("/tmp/x", Buffer.from("x"));
	await assert.rejects(c.rename("/tmp/x", `${HOME}/x`), code("not_supported"));

	await run(c, "mkdir d; echo abc > d/f; ln -s $PWD/d abs; ln -s d rel"); // links to a folder
	for (const link of ["abs", "rel"]) {
		await c.append(`${HOME}/${link}/f`, Buffer.from(link));
		await c.write(`${HOME}/${link}/new-${link}`, Buffer.from("x"));
		await c.mkdir(`${HOME}/${link}`, true);
		assert.equal((await c.list(`${HOME}/${link}`))[0]!.path, `${HOME}/${link}/f`);
	}
	assert.equal(await text(c, "d/f"), "abc\nabsrel");
	assert.equal(await text(c, "/d//f"), "abc\nabsrel");
	await c.remove(`${HOME}/abs/new-rel`, {});
	assert.deepEqual((await c.list(`${HOME}/d`)).map((entry) => entry.name), ["f", "new-abs"]);
	await assert.rejects(c.mkdir(`${HOME}/d/f`, true), code("invalid"));
	await assert.rejects(c.mkdir(`${HOME}/dead`, true), code("invalid"));
	await assert.rejects(c.write(`${HOME}/d/f/x`, Buffer.from("x")), code("not_directory"));
	await assert.rejects(c.append(`${HOME}/d/f/x`, Buffer.from("x")), code("not_directory"));

	for (const wrong of ["d/f/", "d/f/.", "d/f/x/y"]) { // `d/f` is a file
		await assert.rejects(c.write(`${HOME}/${wrong}`, Buffer.from("x")), code("not_directory"));
		await assert.rejects(c.remove(`${HOME}/${wrong}`, { recursive: true }), code("not_directory"));
		await assert.rejects(text(c, wrong), code("not_directory"));
	}
	await assert.rejects(c.remove(`${HOME}/d/none/..`, { recursive: true, force: true }), code("not_found"));
	await c.rename(`${HOME}/abs/f`, `${HOME}/d/f`); // the same file
	await assert.rejects(c.rename(`${HOME}/none`, `${HOME}/none`), code("not_found"));
	assert.equal(await text(c, "d/f"), "abc\nabsrel");
	await run(c, "ln -s none/../d/f wrong; mkdir -p d/in/side; ln -s d/in/side side; ln -s side/.. up; echo up > d/in/file; echo top > file");
	await assert.rejects(c.write(`${HOME}/wrong`, Buffer.from("x")), code("not_found"));
	assert.equal(await text(c, "d/f"), "abc\nabsrel");
	for (const path of ["up/file", "side/../file"]) { // `..` is where the link leads, not where it is
		assert.equal(await text(c, path), "up\n");
		await c.append(`${HOME}/${path}`, Buffer.from(""));
		await c.write(`${HOME}/${path}`, Buffer.from("up\n"));
	}
	assert.equal(await text(c, "file"), "top\n");

	await run(c, ["node", "-e", "const fs = require('fs'); fs.mkdirSync('many'); for (let i = 0; i < 5001; i++) fs.writeFileSync('many/' + i, '')"]);
	assert.equal((await c.list(`${HOME}/many`)).length, 5001, "more than one part of a list");
});

part("full", 5000, async (w) => {
	const c = w.computer("full");
	await c.write(`${HOME}/old`, Buffer.from("original"));
	await c.write(`${HOME}/pad`, new Uint8Array());
	for (let size = 2 ** 30; ; size -= 10_000) { // as big as it can get
		if (await c.truncate(`${HOME}/pad`, size).then(() => true, () => false)) break;
	}
	for (const name of ["old", "new"]) await assert.rejects(c.write(`${HOME}/${name}`, new Uint8Array(200_000)), /is full/);
	await assert.rejects(c.append(`${HOME}/old`, new Uint8Array(500_000)), /is full/);
	await c.remove(`${HOME}/pad`, {});
	assert.equal(await text(c, "old"), "original");
	assert.deepEqual((await c.list(HOME)).map((entry) => entry.name), ["old"]);
});

part("commands", 5000, async (w) => {
	const c = w.computer("commands");
	assert.deepEqual(await run(c, "echo out; echo bad >&2; exit 7"), { code: 7, stdout: "out\n", stderr: "bad\n" });
	assert.equal((await run(c, ["node", "-e", "console.log(process.argv[1])", "a  b$x"])).stdout, "a  b$x\n");
	assert.equal((await run(c, "no-such-program")).code, 127);
	assert.equal((await run(c, "head -c 40000000 /dev/zero | tr '\\0' z")).stdout.length, 40_000_000);

	const stop = new AbortController();
	setTimeout(() => stop.abort(), 1500);
	await assert.rejects(run(c, "sleep 5; echo no > never", stop.signal));
	await wait(5000);
	await assert.rejects(text(c, "never"), code("not_found"));

	assert.match((await run(c, "git init -q r && cd r && git config user.name a && git config user.email a@b.c && echo 1 > f && git add f && git commit -qm one; git log --oneline; rg -c 1 f; curl --version")).stdout, /one\n1\ncurl/);
});

part("sent twice", 5000, async (w) => { // as host-process.ts does when Rivet crashed
	const c = w.computer("twice");
	const sameId = mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-000000000000");
	await run(c, "echo once >> count");
	await assert.rejects(run(c, "echo once >> count"));
	sameId.mock.restore();
	assert.equal(await text(c, "count"), "once\n");
});

part("not saved", 5000, async (w) => {
	const c = w.computer("n");
	const running = run(c, "head -c 100000 /dev/zero > big; mkdir now; sleep 3"); // a new folder makes agentOS write its blocks
	await until("written", () => c.stat(`${HOME}/now`, false).then(() => true, () => false));
	rmSync(`${w.folder}/awake/${w.awake()[0]}/blocks`, { recursive: true });
	await assert.rejects(running, /^ComputerError: The last changes to the files could not be saved. Roam's log says why$/);
});

test("a page that looks doesn't start a broken Rivet again and again", async () => {
	const folder = mkdtempSync(`${tmpdir()}/rivet-broken-`), starts = () => readFileSync(`${folder}/starts`, "utf8").length;
	writeFileSync(`${folder}/host.mjs`, `import fs from "node:fs"; fs.appendFileSync("${folder}/starts", "x"); process.send({ problem: "broken" }); process.exit(1);`);
	const host = new HostProcess(`${folder}/host.mjs`, folder);
	await until("given up", async () => (await host.state("a")) === "unknown");
	for (let n = 0; n < 5; n++) await host.state("a").then(() => wait(200));
	assert.equal(starts(), 1);
	assert.match(await (await host.sendTo("a")("list", new Uint8Array())).text(), /broken/);
	assert.equal(starts(), 2, "a call tries again");
	rmSync(folder, { recursive: true });
});

part("sleep", 1000, async (w) => {
	assert.equal(await w.state("s"), "starting"); // Rivet itself
	const c = w.computer("s");
	await run(c, "echo kept > file; echo gone > /tmp/file; printf '#!/bin/sh\\necho ran' > program; chmod 755 program");
	const big = randomBytes(20_000_000); // so that waking takes a moment
	await c.write(`${HOME}/big`, big);
	assert.equal(w.awake().length, 1);
	for (let n = 0; n < 2; n++) {
		await w.asleep("s");
		assert.deepEqual(w.awake(), [], "no file of a sleeping computer is left outside Rivet");
		await wait(1500);
		assert.equal(await w.state("s"), "asleep", "asking doesn't wake it");
		assert.equal((await run(c, "cat file; ./program; ls /tmp/file")).stdout, "kept\nran\n");
		assert.equal(Buffer.compare(await c.read(`${HOME}/big`), big), 0);
	}
	assert.equal((await run(c, "sleep 4; echo done")).stdout, "done\n", "a command keeps it awake");
	for (let n = 0; n < 10; n++) { // calls while it falls asleep
		await wait(900 + n * 25);
		await c.append(`${HOME}/n`, Buffer.from("n"));
	}
	assert.equal(await text(c, "n"), "n".repeat(10));
	await w.asleep("s");
	const late = run(c, "echo no > file").catch(() => {});
	await wait(100);
	await w.destroy("s"); // while it wakes
	await late; // it must not make a new computer
	await until("deleted", async () => (await w.state("s")) === "new");
	assert.deepEqual(await c.list(HOME), []);
});

part("restart", 60_000, async (w) => {
	const c = w.computer("r");
	const running = run(c, ["node", "-e", `
		const fs = require("fs");
		for (let i = 0; i < 1000; i++) fs.writeFileSync("f" + i, Buffer.alloc(65536, i + " "));
		fs.mkdirSync("written"); setTimeout(() => {}, 60000)`]);
	running.catch(() => {});
	await until("written", () => c.stat(`${HOME}/written`, false).then(() => true, () => false), 60_000); // slow in Docker on a Mac
	const stopped = w.restart();
	await w.state("r"); // starts the second one, which is stopped again while it waits for the first
	await wait(500);
	void w.restart();
	assert.equal((await c.list(HOME)).length, 1001, "the third Rivet waits until the first has saved");
	await stopped;
	await assert.rejects(running);
});

for (const how of ["kill", "killEngine", "killHost"] as const) {
	part(how, 5000, async (w) => {
		const c = w.computer("k");
		await run(c, ["node", "-e", "const fs = require('fs'); for (let i = 0; i < 300; i++) fs.writeFileSync('f' + i, 'x')"]);
		await c.write(`${HOME}/last`, Buffer.from("kept"));
		w[how]();
		const killed = Date.now();
		assert.equal((await c.list(HOME)).length, 301, "a read waits until Rivet is back");
		assert.equal(await text(c, "last"), "kept", "a file call is saved once it returns");
		console.log(`# ${how}: back after ${Date.now() - killed} ms`);

		const interrupted = run(c, "echo once >> count; sleep 20");
		await until("running", () => text(c, "count").then((count) => count === "once\n", () => false));
		w[how]();
		await assert.rejects(interrupted);
		assert.equal((await run(c, "cat last")).stdout, "kept", "a command waits until Rivet is back too");
		assert.notEqual(await text(c, "count").catch(() => ""), "once\nonce\n", "a command never runs twice");
	});
}

part("saving", 5000, async (w) => { // programs must be able to write while their files are being saved
	const c = w.computer("saving");
	await run(c, ["node", "-e", "const fs = require('fs'); for (let i = 0; i < 2000; i++) fs.writeFileSync('f' + i, 'x')"]);
	assert.equal((await run(c, "mkdir .saving; echo a name we once used > .saving/file")).code, 0);
	const writer = run(c, ["node", "-e", `
		const fs = require("fs"); let failed = 0, n = 0;
		for (const end = Date.now() + 12000; Date.now() < end; n++) try {
			fs.writeFileSync("w" + n % 50, "y".repeat(n % 9000));
			fs.writeFileSync("big" + n % 2, Buffer.alloc(70000, n + " ")); // often replaced before the save has read it, which then looks again
		} catch { failed++; }
		console.log(failed + " of " + (n > 100 ? "many" : n))`]);
	let busy = true;
	writer.finally(() => { busy = false; }).catch(() => {});
	const kept = (n: number) => Buffer.alloc(200_000, `${n} `);
	let count = 0;
	for (; busy; count++) await c.write(`${HOME}/kept${count}`, kept(count));
	assert.equal((await writer).stdout, "0 of many\n");
	await w.asleep("saving");
	for (let n = 0; n < count; n++) assert.equal(Buffer.compare(await c.read(`${HOME}/kept${n}`), kept(n)), 0, `file ${n} of ${count}`);
});

test("a start that fails leaves nothing", async () => {
	const awake = process.env.COMPUTERS_AWAKE = mkdtempSync(join(tmpdir(), "rivet-computer-"));
	const index = new DatabaseSync(":memory:");
	index.exec("CREATE TABLE agentos_fs_chunks (block_key TEXT)"); // agentOS starts, but can't use this index
	const hex = Buffer.from(index.serialize()).toString("hex");
	const db = { execute: async (sql: string) => sql.includes("hex") ? [{ hex }] : sql.includes("FROM disk") ? [{ pieces: '["index"]' }] : [] };
	await assert.rejects(startAgentOs(db as any));
	assert.deepEqual(readdirSync(awake), []);
	assert.throws(() => execFileSync("pgrep", ["-P", String(process.pid)]), "no process is left");
	rmSync(awake, { recursive: true });
});

part("apart", 5000, async (w) => {
	const a = w.computer("a"), b = w.computer("b");
	await Promise.all([a.write(`${HOME}/same`, Buffer.from("A")), b.write(`${HOME}/same`, Buffer.from("B"))]);
	assert.equal((await text(a, "same")) + (await text(b, "same")), "AB");
	await w.destroy("b");
	assert.equal(await text(a, "same"), "A");
});

part("safety", 5000, async (w) => { // a command must not reach the machine that hosts the computer
	process.env.SECRET_FOR_TEST = "SECRET";
	writeFileSync(`${w.folder}/secret`, "SECRET");
	const server = createServer((_request, response) => void response.end("SECRET")).listen(0, "0.0.0.0");
	try {
		const c = w.computer("safety");
		assert.match((await run(c, "curl -s -m 10 https://example.com")).stdout, /Example Domain/, "the internet works");
		const { port } = server.address() as { port: number };
		const network = Object.values(networkInterfaces()).flat().find((at) => at?.family === "IPv4" && !at.internal)?.address ?? "127.0.0.1";
		const addresses = ["127.0.0.1", network, "localhost", "0.0.0.0", "[::1]", "[::ffff:127.0.0.1]"].map((host) => `http://${host}:${port}`);
		for (const address of addresses.slice(0, 2)) assert.equal(await (await fetch(address)).text(), "SECRET", "this machine itself gets there");
		addresses.push(`${w.address()}/health`);
		const { stdout } = await run(c, `for at in ${addresses.map((at) => `'${at}'`).join(" ")}; do curl -s -m 3 $at; done; cat ${w.folder}/secret; ls /Users /private; env; echo end`);
		assert.match(stdout, /end\n$/);
		assert.doesNotMatch(stdout, /SECRET|RIVET|"status"|Shared/);
	} finally {
		server.close();
	}
});
