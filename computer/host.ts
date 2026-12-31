// Runs Rivet and the computers in it. The plugin starts this program (host-process.ts) and is told where Rivet is.
//   STORAGE             the folder for Rivet's data, which holds the computers' files
//   COMPUTER_IMAGE      if set, new computers are Linux containers of this Docker image, and Docker keeps their files
//   COMPUTER_SLEEP_MS   after how long without work a computer sleeps; the tests make it short
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const storage = process.env.STORAGE!;
mkdirSync(storage, { recursive: true, mode: 0o700 });

// Whoever works with Rivet may have RIVET_ENDPOINT and others set for their own actors. This Rivet must not follow them.
for (const name of Object.keys(process.env)) if (name.startsWith("RIVET") && name !== "RIVET_LOG_LEVEL") delete process.env[name];
process.env.RIVETKIT_STORAGE_PATH = join(storage, "rivet");
process.env.RIVET_LOG_LEVEL ??= "error";
process.env.COMPUTERS_AWAKE = join(storage, "awake");
process.env.TMPDIR = join(storage, "tmp"); // agentOS's small temporary files

// RivetKit gives its local engine a log of up to 4 GiB, and the engine doesn't start if that doesn't fit on the disk.
const { bavail, bsize } = statfsSync(storage);
if (bavail * bsize < 4 * 1024 ** 3) giveUp("it needs 4 GB of free disk space on the device that runs Pi Roam");

// Without a token of its own, Rivet would let in any web page open on this machine.
const tokenFile = join(storage, "token");
if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(24).toString("hex"), { mode: 0o600 });
const token = readFileSync(tokenFile, "utf8");
process.env.RIVET__AUTH__ADMIN_TOKEN = token;

await waitForPreviousEngine(process.env.RIVETKIT_STORAGE_PATH);

// Only now, because a host that is slow to stop still saves from there. One that was killed left things in both.
for (const folder of [process.env.COMPUTERS_AWAKE, process.env.TMPDIR]) rmSync(folder, { recursive: true, force: true });
mkdirSync(process.env.TMPDIR);
const port = await findFreePort();

// Imported after setting env vars so RivetKit reads our storage path and stripped RIVET_* env.
const { resolveSidecarBinary } = await import("@rivet-dev/agentos");
const { setup } = await import("rivetkit");
const { computer } = await import("./actor.ts");
const { toolFiles } = await import("./tools.ts");
const registry = setup({
	use: { computer },
	token,
	noWelcome: true,
	startServices: false, // Rivet's extras, which we don't use; their one fixed port would allow only one Rivet per machine
	startEngine: true,
	engineHost: "127.0.0.1",
	enginePort: port,
	shutdown: { disableSignalHandlers: true }, // on a signal, it would give the computers only 4 seconds to save
});
let stopping: Promise<void> | undefined;
const stop = () => { stopping ??= registry.shutdown().then(() => process.exit()); };
for (const event of ["disconnect", "SIGINT", "SIGTERM"]) process.on(event, stop); // disconnect: the plugin is gone
exitIfAlone();

await registry.startAndWait().catch((error) => stopping ?? Promise.reject(error));
delete process.env.RIVET__AUTH__ADMIN_TOKEN; // agentOS's own process, which we start later, needs no token
// The first time, these two download about 200 MB. Better now than during the first command.
for (const download of [resolveSidecarBinary, toolFiles]) await download().catch((error) => console.error("computer: not downloaded:", error));

const endpoint = `http://127.0.0.1:${port}`;
if (process.connected) process.send!({ endpoint, token });

// Rivet's engine can stop on its own, for example after the laptop slept. Then we end too, at once because everything
// is already saved, and are started again.
let misses = 0;
setInterval(async () => {
	const isWell = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
	misses = isWell ? 0 : misses + 1;
	if (misses === 3) process.exit(1);
}, 2000);

function giveUp(why: string): never {
	process.send?.({ problem: `The computer can't start: ${why}` });
	process.exit(1);
}

function exitIfAlone(): void {
	if (process.connected === false) process.exit(); // the plugin is gone
}

/** Only one Rivet engine may use our storage folder. Wait while a previous host finishes saving; on macOS, an engine
 * orphaned by a killed host would run forever, so terminate it once reparented to PID 1. */
async function waitForPreviousEngine(storagePath: string): Promise<void> {
	for (let signalled = false; ; await setTimeout(200)) {
		exitIfAlone(); // before the caller empties temp folders: the first host may still save
		const engine = listUserProcesses().find((line) => line.includes(`rivet-engine --config ${storagePath}/`));
		if (!engine) return;
		if (process.platform === "linux") continue;
		const [pid, parent] = engine.trim().split(/\s+/).map(Number) as [number, number];
		if (parent !== 1 || signalled) continue;
		process.kill(pid);
		signalled = true;
	}
}

/** Command lines of this user's processes. On macOS each line starts with `pid ppid`. A minimal Linux may lack `ps`. */
function listUserProcesses(): string[] {
	if (process.platform === "linux") {
		return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((pid) => {
			try {
				return statSync(`/proc/${pid}`).uid === process.getuid!() ? readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ") : "";
			} catch {
				return ""; // process just exited
			}
		});
	}
	const env = { ...process.env, LC_ALL: "en_US.UTF-8" }; // else `ps` garbles non-ASCII characters in our folder path
	return execFileSync("ps", ["-xwwo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 2 ** 26, env }).split("\n");
}

function isPortFree(port: number): Promise<boolean> {
	return new Promise((done) => {
		const server = createServer().once("error", () => done(false));
		server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
	});
}

/** Rivet uses a port, the next one, and the tenth after it. */
async function findFreePort(): Promise<number> {
	for (;;) {
		const candidate = 20_000 + Math.floor(Math.random() * 25_000);
		if ((await isPortFree(candidate)) && (await isPortFree(candidate + 1)) && (await isPortFree(candidate + 10))) return candidate;
	}
}
