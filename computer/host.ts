// Runs Rivet and the computers in it. The plugin starts this program (host-process.ts) and is told where Rivet is.
//   STORAGE          the folder for Rivet's data, which holds the computers' files
//   COMPUTER_IMAGE   if set, new computers are Linux containers of this Docker image, and Docker keeps their files
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

const storage = resolve(process.env.STORAGE ?? ".computers");
mkdirSync(storage, { recursive: true });
process.env.RIVETKIT_STORAGE_PATH = join(storage, "rivet");
process.env.RIVET_LOG_LEVEL ??= "error";
process.env.COMPUTERS_AWAKE = join(storage, "awake");
rmSync(process.env.COMPUTERS_AWAKE, { recursive: true, force: true }); // left by a host that was killed; Rivet has the files

function giveUp(why: string): never {
	process.send?.({ problem: `The computer can't start: ${why}` });
	process.exit(1);
}
const { bavail, bsize } = statfsSync(storage);
if (bavail * bsize < 4 * 1024 ** 3) giveUp("it needs 4 GB of free disk space on the device that runs Pi Roam");
const image = process.env.COMPUTER_IMAGE;
if (image) {
	const works = (...command: string[]) => spawnSync("docker", command).status === 0;
	if (!works("ps", "--all")) giveUp("Docker isn't running on the device that runs Pi Roam");
	// After a while without work, Docker Desktop denies for some seconds that it has the image. So ask more than once.
	for (let tries = 1; !works("image", "inspect", image); tries++) {
		if (tries === 10) giveUp(`Docker has no image called ${image}`);
		await setTimeout(1000);
	}
}

/** A value that is made once and then kept in a file. */
async function kept(name: string, make: () => string | Promise<string>): Promise<string> {
	const file = join(storage, name);
	if (!existsSync(file)) writeFileSync(file, await make(), { mode: 0o600 });
	return readFileSync(file, "utf8");
}
// Without a token of its own, Rivet would let in any web page open on this machine.
const token = await kept("token", () => randomBytes(24).toString("hex"));
process.env.RIVET__AUTH__ADMIN_TOKEN = token;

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
const answers = (port: number) => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);

// A Rivet that outlived its host still holds the data, and is used again. Otherwise any free port will do.
let port = Number(await kept("port", async () => String(await freePort())));
if (!(await answers(port))) {
	port = await freePort();
	writeFileSync(join(storage, "port"), String(port));
}

const { AgentOs } = await import("@rivet-dev/agentos");
const { setup } = await import("rivetkit");
const { computer } = await import("./actor.ts");
const { toolFiles } = await import("./tools.ts");
await setup({
	use: { computer },
	token,
	noWelcome: true,
	startServices: false, // Rivet's extras, which we don't use; their one fixed port would allow only one Rivet per machine
	startEngine: true,
	engineHost: "127.0.0.1",
	enginePort: port,
}).startAndWait();
// The first time, these two download about 200 MB. Better now than during the first command.
await (await AgentOs.createSidecar()).dispose();
await toolFiles().catch((error) => console.error("computer: no git, curl and ripgrep:", error));

const endpoint = `http://127.0.0.1:${port}`;
process.send?.({ endpoint, token });
console.log(`ready ${endpoint}`);

const stop = () => process.kill(process.pid, "SIGTERM"); // Rivet stops its engine then
process.once("disconnect", stop); // the plugin is gone

// Rivet's engine can stop on its own, for example after the laptop slept. Then we end too, at once because everything
// is already saved, and are started again.
let misses = 0;
setInterval(async () => {
	misses = (await answers(port)) ? 0 : misses + 1;
	if (misses === 3) process.exit(1);
}, 2000);
