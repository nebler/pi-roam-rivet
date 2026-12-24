// A Rivet of its own in a temporary folder, started the way the plugin starts it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_SANDBOX_LABEL } from "@rivet-dev/sandbox-adapter/docker";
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

export async function world(sleepMs: number) {
	const folder = mkdtempSync(join(tmpdir(), "rivet-computer-"));
	process.env.COMPUTER_SLEEP_MS = String(sleepMs);
	const start = () => new HostProcess(join(import.meta.dirname, "../computer/host.ts"), folder);
	let host = start();
	/** The host names no folder in its command, but the engine it starts does. */
	const engines = () => pids(folder);
	return {
		folder,
		computer: (key: string): Computer => openComputer((...call) => host.sendTo(key)(...call)),
		state: (key: string) => host.state(key),
		asleep: (key: string) => until(`${key} asleep`, async () => (await host.state(key)) === "asleep"),
		destroy: (key: string) => host.destroy(key),
		/** The folders of computers that are awake. */
		awake: () => readdirSync(join(folder, "awake")),
		/** Kills Rivet and everything in it at once. The next call starts it again. */
		kill() {
			process.kill((host as any).child.pid, "SIGKILL");
			for (const pid of engines()) process.kill(Number(pid), "SIGKILL");
		},
		killEngine: () => engines().forEach((pid) => process.kill(Number(pid), "SIGKILL")),
		async end() {
			host.stop();
			await until("everything stopped", () => engines().length === 0).catch(() => {});
			rmSync(folder, { recursive: true, force: true });
		},
	};
}

/** The containers of Linux computers made after this call. Without COMPUTER_IMAGE there are none. */
export function newContainers() {
	const image = process.env.COMPUTER_IMAGE;
	const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" });
	const all = () => (image ? docker("ps", "--all", "--quiet", "--filter", `ancestor=${image}`, "--filter", `label=${DOCKER_SANDBOX_LABEL}`).split("\n").filter(Boolean) : []);
	const before = all();
	const list = () => all().filter((id) => !before.includes(id));
	return { list, remove: () => list().forEach((id) => docker("rm", "--force", id)) };
}

/** Runs a command to its end. */
export async function run(computer: Computer, command: string | string[], signal?: AbortSignal) {
	const out = { stdout: "", stderr: "" };
	const code = await computer.run({ command, cwd: HOME, onOutput: (stream, data) => void (out[stream] += Buffer.from(data)) }, signal);
	return { code, ...out };
}
