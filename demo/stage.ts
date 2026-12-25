// A new Pi Roam with this plugin installed, in a temporary folder: the real program, set up as the README says.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(import.meta.dirname, "..");
const PLUGIN = ["plugin.json", "package.json", "computer", "contract.ts", "env.ts", "host-process.ts", "messages.ts", "plugin.ts", "relay.ts", "server.ts", "web.tsx", "worker.ts"];

/** Roam refuses a plugin whose folder also holds the running Roam, so the plugin gets a folder of its own. */
export function copyPlugin(to: string): void {
	mkdirSync(to, { recursive: true });
	execFileSync("cp", [process.platform === "darwin" ? "-Rc" : "-R", join(HERE, "node_modules"), to]);
	for (const name of PLUGIN) cpSync(join(HERE, name), join(to, name), { recursive: true });
}

type Options = {
	/** An OpenAI-compatible endpoint. Without it, sign in to a model on the page. */
	model?: { name: string; baseUrl: string; apiKey: string };
	/** Where to keep it. What is there already is used again. */
	folder?: string;
	sleepMs?: number;
};

export function stage({ model, folder: kept, sleepMs = 5000 }: Options) {
	const isNew = kept === undefined || !existsSync(kept);
	if (kept !== undefined) mkdirSync(kept, { recursive: true, mode: 0o700 });
	const folder = realpathSync(kept ?? mkdtempSync("/tmp/rivet-demo-")); // short, because a socket's path below it must be
	const at = (name: string) => join(folder, name);
	if (isNew) copyPlugin(at("plugin"));

	mkdirSync(at("home/.cache"), { recursive: true });
	const tools = join(process.env.HOME!, ".cache/agentos");
	if (isNew && existsSync(tools)) cpSync(tools, at("home/.cache/agentos"), { recursive: true }); // spares the download
	const roam = (...args: string[]) => piRoam(folder, args, sleepMs);
	const { config } = JSON.parse(roam("paths", "--json"));
	mkdirSync(config, { recursive: true });
	if (model) writeFileSync(join(config, "models.json"), JSON.stringify({
		providers: { demo: { name: model.name, api: "openai-completions", baseUrl: model.baseUrl, apiKey: model.apiKey, models: [{ id: model.name, name: model.name }] } },
	}));
	if (!isNew) { // the plugin may have changed since, and the server reads its settings only when it starts
		roam("stop");
		rmSync(at("plugin"), { recursive: true, force: true });
		copyPlugin(at("plugin"));
	}
	const link = /http:\S+/.exec(roam("start", "--port", "0"))![0];
	if (isNew) roam("plugin", "install", at("plugin"), "--yes");

	return { link, folder, roam, programs: () => programsOf(folder), end: () => remove(folder) };
}

/** Runs one command of the Pi Roam in `folder`. */
function piRoam(folder: string, args: string[], sleepMs = 0): string {
	const { stdout, stderr, status } = spawnSync(process.execPath, [join(HERE, "node_modules/@earendil-works/pi-roam/dist/pi-roam.js"), ...args, "--dir", join(folder, "pi")], {
		env: { ...process.env, HOME: join(folder, "home"), COMPUTER_SLEEP_MS: String(sleepMs) }, encoding: "utf8",
	});
	if (status !== 0) throw new Error(`pi-roam ${args[0]}: ${stdout}${stderr}`);
	return stdout + stderr;
}

const programsOf = (folder: string) => execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(`${folder}/`));

/** Stops and deletes the Pi Roam in a folder, also one that never started. */
export function remove(kept: string): void {
	if (!existsSync(join(kept, "plugin"))) throw new Error(`No Pi Roam in ${kept}`);
	const folder = realpathSync(kept);
	try { piRoam(folder, ["stop"]); } catch {}
	for (const line of programsOf(folder)) try { process.kill(Number.parseInt(line, 10), "SIGKILL"); } catch {}
	rmSync(folder, { recursive: true, force: true });
}
