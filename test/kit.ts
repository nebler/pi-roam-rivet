// A Rivet of its own in a temporary folder, started the way the plugin starts it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Computer, HOME, openComputer } from "../computer/client.ts";
import { HostProcess } from "../host-process.ts";

export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function until(what: string, check: () => unknown, ms = 30_000) {
	for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await check()) return;
	throw new Error(`Waited too long: ${what}`);
}

function pids(pattern: string): string[] {
	try {
		return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim().split("\n");
	} catch {
		return [];
	}
}

/** Where the Rivet with this storage folder listens. Rivet's engine writes it down for itself. */
export const addressOf = (folder: string): string => JSON.parse(readFileSync(join(folder, "rivet/.rivetkit/var/engine/runtime.json"), "utf8")).endpoint;

export async function world(sleepMs: number) {
	const folder = mkdtempSync(join(tmpdir(), "rivet-computer-"));
	process.env.COMPUTER_SLEEP_MS = String(sleepMs);
	Object.assign(process.env, { RIVET_ENDPOINT: "http://127.0.0.1:1", RIVET_NAMESPACE: "other", RIVET_POOL: "other" }); // somebody's own, not for us
	const own = (key: string) => `${key} ${basename(folder)}`; // Rivet makes an actor's id from its key, and Docker is shared by all tests that run
	const start = () => new HostProcess(join(import.meta.dirname, "../computer/host.ts"), folder);
	let host = start();
	/** The host names no folder in its command, but the engine it starts does. */
	const engines = () => pids(folder);
	return {
		folder,
		address: () => addressOf(folder),
		computer: (key: string): Computer => openComputer((...call) => host.sendTo(own(key))(...call)),
		state: (key: string) => host.state(own(key)),
		asleep: (key: string) => until(`${key} asleep`, async () => (await host.state(own(key))) === "asleep"),
		destroy: (key: string) => host.destroy(own(key)),
		/** The folders of computers that are awake. */
		awake: () => readdirSync(join(folder, "awake")),
		/** Kills Rivet and everything in it at once. The next call starts it again. */
		kill() {
			process.kill(host.child!.pid!, "SIGKILL");
			for (const pid of engines()) process.kill(Number(pid), "SIGKILL");
		},
		killHost: () => process.kill(host.child!.pid!, "SIGKILL"),
		killEngine: () => engines().forEach((pid) => process.kill(Number(pid), "SIGKILL")),
		/** Pi Roam stops and starts again at once, while its first Rivet is still saving. */
		restart(): Promise<void> {
			const stopped = host.stop();
			host = start();
			return stopped;
		},
		async end() {
			await host.stop();
			await until("Rivet's engine has ended", () => engines().length === 0, 10_000).catch(() => {});
			const left = engines();
			for (const pid of left) process.kill(Number(pid), "SIGKILL");
			rmSync(folder, { recursive: true, force: true });
			if (left.length > 0) throw new Error("Something of Rivet still ran after its host had stopped");
		},
	};
}

/** Label only containers started by this test, even when other tests use the same image. */
export function newContainers() {
	if (!process.env.COMPUTER_IMAGE) return { list: () => [], remove() {} };
	const path = process.env.PATH!;
	const bin = mkdtempSync(join(tmpdir(), "rivet-docker-"));
	const label = `rivet-test=${crypto.randomUUID()}`;
	writeFileSync(join(bin, "docker"), `#!/bin/sh
export PATH="$PATH_FOR_TEST"
if [ "$1" = run ]; then shift; exec docker run --label "${label}" "$@"; fi
exec docker "$@"
`, { mode: 0o700 });
	process.env.PATH_FOR_TEST = path;
	process.env.PATH = `${bin}:${path}`;
	const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
	const list = () => docker("ps", "--all", "--quiet", "--filter", `label=${label}`).split("\n").filter(Boolean);
	return { list, remove() {
		process.env.PATH = path;
		delete process.env.PATH_FOR_TEST;
		rmSync(bin, { recursive: true, force: true });
		for (const id of list()) docker("rm", "--force", id);
	} };
}

/** Runs a command to its end. */
export async function run(computer: Computer, command: string | string[], signal?: AbortSignal) {
	const out = { stdout: "", stderr: "" };
	const code = await computer.run({ command, cwd: HOME, onOutput: (stream, data) => void (out[stream] += Buffer.from(data)) }, signal);
	return { code, ...out };
}
