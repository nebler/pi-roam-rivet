// The same for the other kind of computer, a Linux container. Needs Docker and its image (computer/Dockerfile):
//   COMPUTER_IMAGE=rivet-computer-linux node --test test/linux.test.ts
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { DOCKER_SANDBOX_LABEL } from "@rivet-dev/sandbox-adapter/docker";
import { type Computer, HOME, PART } from "../computer/client.ts";
import { run, until, wait, world } from "./kit.ts";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const containers = () => docker("ps", "--all", "--quiet", "--filter", `label=${DOCKER_SANDBOX_LABEL}`).split("\n").filter(Boolean);

type World = Awaited<ReturnType<typeof world>>;
/** Gives the check a computer and its container, and deletes both at the end. */
function part(name: string, sleepMs: number, check: (c: Computer, w: World, container: string) => Promise<void>) {
	test(name, { timeout: 150_000, skip: !process.env.COMPUTER_IMAGE && "COMPUTER_IMAGE isn't set" }, async () => {
		const w = await world(sleepMs), before = containers();
		const c = w.computer("linux");
		try {
			await c.list(HOME);
			await check(c, w, containers().find((id) => !before.includes(id))!);
		} finally {
			for (const id of containers()) if (!before.includes(id)) docker("rm", "--force", id);
			await w.end();
		}
	});
}
const status = (container: string) => docker("inspect", "--format", "{{.State.Status}}", container);
const text = async (computer: Computer, name: string) => Buffer.from(await computer.read(`${HOME}/${name}`)).toString();
const code = (wanted: string) => (error: any) => {
	assert.equal(error.code, wanted, error.message);
	return true;
};

part("files", 10_000, async (c) => {
	for (const size of [0, 1, PART, PART + 1, 2_000_000]) {
		const data = Buffer.alloc(size, "a1ü\0\n");
		await c.write(`${HOME}/new folder/it's ünï 日本`, data);
		assert.equal(Buffer.compare(await c.read(`${HOME}/new folder/it's ünï 日本`), data), 0, `${size} bytes`);
	}
	assert.equal((await c.list(`${HOME}/new folder`)).length, 1, "no unfinished file is left");
	await Promise.all(["a", "b"].map((letter) => c.append(`${HOME}/log`, Buffer.alloc(PART, letter))));
	assert.match((await text(c, "log")).replace(/(.)\1+/g, "$1"), /^(ab|ba)$/, "two writers don't mix");

	await run(c, "mkdir -p a/b; echo hi > a/b/c; ln -s a/b/c link; ln -s nowhere dead");
	assert.equal(await text(c, "link"), "hi\n");
	assert.equal(await c.realpath(`${HOME}/link`), `${HOME}/a/b/c`);
	assert.equal((await c.stat(`${HOME}/dead`, false)).kind, "symlink");
	assert.deepEqual((await c.list(`${HOME}/a`)).map(({ name, kind }) => [name, kind]), [["b", "directory"]]);
	await assert.rejects(c.stat(`${HOME}/dead`, true), code("not_found"));
	await assert.rejects(c.read(`${HOME}/none`), code("not_found"));
	await assert.rejects(c.read(`${HOME}/a`), code("is_directory"));
	await assert.rejects(c.list(`${HOME}/log`), code("not_directory"));
	await assert.rejects(c.mkdir(`${HOME}/no/no`, false), code("not_found"));
	await assert.rejects(c.truncate(`${HOME}/none`, 1), code("not_found"));
	await assert.rejects(c.remove(`${HOME}/a`, {}), code("invalid"));
	await assert.rejects(c.write("/etc/no", Buffer.from("no")), code("permission_denied"));
	await c.remove(`${HOME}/a`, { recursive: true });
	await c.remove(`${HOME}/a`, { force: true });
	await run(c, "mkdir many; touch many/{1..3000}");
	assert.equal((await c.list(`${HOME}/many`)).length, 3000);
});

part("commands", 10_000, async (c) => {
	assert.deepEqual(await run(c, "echo out; exit 7"), { code: 7, stdout: "out\n", stderr: "" });
	assert.equal((await run(c, ["printf", "%s", "a  b$x 'c'"])).stdout, "a  b$x 'c'");
	assert.equal((await run(c, "no-such-program")).code, 127);
	assert.equal((await run(c, "head -c 40000000 /dev/zero | tr '\\0' z")).stdout.length, 40_000_000);
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 1500);
	await assert.rejects(run(c, "(sleep 5; echo no > never) & sleep 5; echo no > never", stop.signal));
	await wait(5000);
	await assert.rejects(text(c, "never"), code("not_found"));
	assert.equal((await run(c, "echo 'int main() { return 42; }' > a.c && clang a.c && ./a.out")).code, 42, "a native program");
});

part("sleep", 1500, async (c, w, container) => {
	await run(c, "echo kept > file; printf '#!/bin/sh\\necho ran' > program; chmod 755 program");
	for (let n = 0; n < 2; n++) {
		await w.asleep("linux");
		await until("stopped", () => status(container) === "exited");
		await wait(1500);
		assert.equal(await w.state("linux"), "asleep", "asking doesn't wake it");
		assert.equal((await run(c, "cat file; ./program")).stdout, "kept\nran\n");
		assert.equal(status(container), "running");
	}
	assert.equal((await run(c, "sleep 4; echo done")).stdout, "done\n", "a command keeps it awake");
	for (let n = 0; n < 6; n++) { // calls while it falls asleep
		await wait(1400 + n * 50);
		await c.append(`${HOME}/n`, Buffer.from("n"));
	}
	assert.equal(await text(c, "n"), "n".repeat(6));
	await w.asleep("linux");
	await w.destroy("linux");
	await until("deleted", () => !containers().some((id) => container.startsWith(id)));
});

part("kill", 10_000, async (c, w, container) => {
	await c.write(`${HOME}/file`, Buffer.from("kept"));
	const interrupted = run(c, "echo once >> count; sleep 60; echo no > ended");
	await until("running", () => text(c, "count").then((count) => count === "once\n", () => false));
	w.kill();
	const killed = Date.now();
	await assert.rejects(interrupted);
	assert.equal(await text(c, "file"), "kept", "a read waits until Rivet is back");
	console.log(`# kill: back after ${Date.now() - killed} ms`);
	assert.equal(await text(c, "count"), "once\n", "a command never runs twice");
	assert.doesNotMatch((await run(c, "ps -eo args")).stdout, /sleep 60/, "what ran before the crash has ended");
	assert.equal(status(container), "running", "the same container");
});

part("safety", 10_000, async (c, w, container) => { // a command must not reach the machine that hosts the computer
	process.env.SECRET_FOR_TEST = "SECRET";
	const server = createServer((_request, response) => void response.end("SECRET")).listen(0, "0.0.0.0");
	await until("listening", () => server.listening);
	const { port } = server.address() as { port: number };
	const network = Object.values(networkInterfaces()).flat().filter((at) => at?.family === "IPv4").map((at) => at!.address);
	const names = ["host.docker.internal", "gateway.docker.internal", "172.17.0.1", "192.168.65.1", "192.168.65.254", ...network];
	const ask = `for at in ${names.join(" ")}; do for v in -4 -6; do curl -s $v -m 3 http://$at:${port}; done; done; echo end`;
	try {
		const usual = await promisify(execFile)("docker", ["run", "--rm", "--name", "rivet-try-open", process.env.COMPUTER_IMAGE!, "sh", "-c", ask]);
		assert.match(usual.stdout, /SECRET/, "a usual container gets there");
		const { stdout } = await run(c, `${ask}; env; ls /Users /var/run/docker.sock; sudo id; su -c id </dev/null; iptables -F; /usr/sbin/iptables -F; echo end`);
		assert.match(stdout, /end\n$/);
		assert.doesNotMatch(stdout, /SECRET|RIVET|TOKEN|uid=0|Shared/);
		assert.match(stdout, /iptables.*(root|denied|not permitted)/i);
		assert.match((await run(c, "curl -s -m 10 https://example.com")).stdout, /Example Domain/, "the internet works");
		const { HostConfig, Mounts } = JSON.parse(docker("inspect", container))[0];
		assert.deepEqual([HostConfig.Privileged, Mounts, HostConfig.Memory, HostConfig.PidsLimit], [false, [], 4 * 1024 ** 3, 2000]);
	} finally {
		server.close();
	}
});
