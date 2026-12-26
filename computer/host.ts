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

function giveUp(why: string): never {
	process.send?.({ problem: `The computer can't start: ${why}` });
	process.exit(1);
}
// RivetKit gives its local engine a log of up to 4 GiB, and the engine doesn't start if that doesn't fit on the disk.
const { bavail, bsize } = statfsSync(storage);
if (bavail * bsize < 4 * 1024 ** 3) giveUp("it needs 4 GB of free disk space on the device that runs Pi Roam");

// Without a token of its own, Rivet would let in any web page open on this machine.
const tokenFile = join(storage, "token");
if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(24).toString("hex"), { mode: 0o600 });
const token = readFileSync(tokenFile, "utf8");
process.env.RIVET__AUTH__ADMIN_TOKEN = token;

// Rivet's data is kept by a program of its own, the engine, and only one may use our folder. It ends after its host has saved
// everything, so we wait for that. If its host was killed, it ends by itself on Linux. On macOS it would run for ever, so we end it.
const exitIfAlone = () => { if (process.connected === false) process.exit(); }; // the plugin is gone
for (let signalled = false; ; await setTimeout(200)) {
	exitIfAlone(); // before the folders below are emptied: the first host may still save
	const engine = programs().find((line) => line.includes(`rivet-engine --config ${process.env.RIVETKIT_STORAGE_PATH}/`));
	if (!engine) break;
	if (process.platform === "linux") continue;
	const [pid, parent] = engine.trim().split(/\s+/).map(Number) as [number, number];
	if (parent !== 1 || signalled) continue;
	process.kill(pid);
	signalled = true;
}
/** The commands of this user's programs. On macOS their ids and their parents' come before them. A small Linux has no `ps`. */
function programs(): string[] {
	if (process.platform === "linux") return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((pid) => {
		try {
			return statSync(`/proc/${pid}`).uid === process.getuid!() ? readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ") : "";
		} catch {
			return ""; // it has just ended
		}
	});
	const env = { ...process.env, LC_ALL: "en_US.UTF-8" }; // else `ps` garbles a letter like ü in our folder's name
	return execFileSync("ps", ["-xwwo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 2 ** 26, env }).split("\n");
}

// Only now, because a host that is slow to stop still saves from there. One that was killed left things in both.
for (const folder of [process.env.COMPUTERS_AWAKE, process.env.TMPDIR]) rmSync(folder, { recursive: true, force: true });
mkdirSync(process.env.TMPDIR);

const isFree = (port: number) => new Promise<boolean>((done) => {
	const server = createServer().once("error", () => done(false));
	server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
});
/** Rivet uses a port, the next one, and the tenth after it. */
async function freePort(): Promise<number> {
	for (;;) {
		const port = 20_000 + Math.floor(Math.random() * 25_000);
		if ((await isFree(port)) && (await isFree(port + 1)) && (await isFree(port + 10))) return port;
	}
}
const port = await freePort();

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
/** Puts the computers to sleep, and ends the engine. */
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
