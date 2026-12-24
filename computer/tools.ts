// git, curl and ripgrep aren't part of agentOS. It can download them, but does so again for every computer.
// So we keep one checked copy of each on the host.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveRegistrySoftware } from "@rivet-dev/agentos";

const VERSION = "0.5.0-rc.7"; // the agentOS in package.json
const FOLDER = join(homedir(), ".cache", "agentos", "tools");

/** The tools' files on the host, downloaded the first time. */
export const toolFiles = () => Promise.all(["git", "curl", "ripgrep"].map(toolFile));

async function toolFile(name: string): Promise<string> {
	const file = join(FOLDER, `${name}-${VERSION}.aospkg`);
	if (existsSync(file)) return file;
	const { url, digest } = await resolveRegistrySoftware(name, { version: VERSION });
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url} answered ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const hash = createHash("sha256").update(bytes).digest("hex");
	if (digest !== `sha256:${hash}`) throw new Error(`${name} is not the file its registry lists`);
	mkdirSync(FOLDER, { recursive: true });
	const unfinished = `${file}.${crypto.randomUUID()}`;
	writeFileSync(unfinished, bytes);
	renameSync(unfinished, file);
	return file;
}
