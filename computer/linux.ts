// The other kind of computer: Linux in a Docker container, for programs that agentOS can't run.
// Rivet's own Docker provider makes the container, starts it at wake, stops it at sleep and deletes it at the end:
// https://rivet.dev/docs/actors/agents/sandbox-providers
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import { posix } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import type { FileErrorCode, FileInfo } from "@earendil-works/pi-durable/env";
import type { SandboxActorContext } from "@rivet-dev/sandbox-adapter";
import { DOCKER_SANDBOX_LABEL, dockerProvider } from "@rivet-dev/sandbox-adapter/docker";
import type { RawAccess } from "rivetkit/db";
import { ComputerError, HOME, PART } from "./client.ts";
import { type Machine, oneByOne } from "./machine.ts";
import { ALIVE, OUT } from "./wire.ts";

export const CONTAINER_TABLE = "CREATE TABLE IF NOT EXISTS container (id TEXT)"; // one row, whose id is NULL until the container works
const FILE_CALL_MS = 50_000; // calls wait for each other, so one that hangs must end

export async function startLinux(c: SandboxActorContext & { db: RawAccess }): Promise<Machine> {
	await docker("ps").catch(() => { throw new ComputerError("unknown", "Docker isn't running on the device that runs Pi Roam"); });
	const image = process.env.COMPUTER_IMAGE; // only for a new container
	const provider = dockerProvider({ image: image!, cwd: HOME });
	const [row] = await c.db.execute<{ id: string | null }>("SELECT id FROM container");
	if (row?.id) await provider.suspend!(c, row.id); // if Rivet was killed, the container may still run old commands
	else {
		await deleteContainers(c.actorId); // one from a start that crashed
		if (!image) throw new ComputerError("unknown", "This is a Linux computer that isn't finished yet. Start Pi Roam with COMPUTER_IMAGE set");
		await findImage(image);
		if (!row) await c.db.execute("INSERT INTO container VALUES (NULL)"); // so that deleting the computer looks for one
	}
	const id = row?.id ?? (await provider.create(c));
	let sandbox: Awaited<ReturnType<NonNullable<typeof provider.connect>>>;
	try {
		sandbox = await provider.connect(c, id);
		if (!sandbox) throw new ComputerError("unknown", "The computer's container was deleted, and its files with it");
		await fence(id);
		if (!row?.id) await c.db.execute("UPDATE container SET id = ?", id); // only now: an image that doesn't work is not kept
	} catch (error) {
		await (row?.id ? provider.suspend! : provider.destroy!)(c, id);
		throw error;
	}

	/** Runs a small script in the container and gives its output. */
	const sh = async (script: string, ...args: string[]): Promise<string> => {
		const command = quote(["bash", "-c", `set -eo pipefail; ${script}`, "bash", ...args]);
		const { exitCode, stdout, stderr } = await sandbox.exec(command, { cwd: "/", timeoutMs: FILE_CALL_MS });
		if (exitCode === null) throw new ComputerError("unknown", `Not done after ${FILE_CALL_MS / 1000} seconds`);
		if (exitCode !== 0) throw new ComputerError(codeOf(stderr), stderr.trim());
		return stdout;
	};
	/** The provider writes only text, so bytes travel as base64. */
	const put = async (into: ">" | ">>", path: string, data: Uint8Array): Promise<void> => {
		const text = `/tmp/${crypto.randomUUID()}`;
		await sandbox.writeFile(text, Buffer.from(data).toString("base64"));
		await sh(`trap 'rm "$2"' EXIT; ${NO_PIPE}; mkdir -p "$(dirname "$1")"; base64 -d "$2" ${into} "$1"`, path, text);
	};

	const files: Record<string, (args: any, data: Uint8Array) => Promise<unknown>> = {
		stat: async ({ path, follow }) => entries(follow
			? await sh(`realpath -e "$1" >/dev/null; find -L "$1" -maxdepth 0 ${PRINT}`, path)
			: await sh(`find "$1" -maxdepth 0 ${PRINT}`, path))[0],
		list: async ({ path }) => entries(await sh(`find "$1/" -mindepth 1 -maxdepth 1 ${PRINT}`, path)),
		realpath: async ({ path }) => (await sh('realpath -ez "$1"', path)).slice(0, -1),
		read: async ({ path, offset, length }) => Buffer.from(await sh(`${NO_PIPE}; dd if="$1" skip="$2" count="$3" iflag=skip_bytes,count_bytes bs=64K status=none | base64 -w0`, path, `${offset}`, `${Math.min(length, PART)}`), "base64"),
		write: ({ path }, data) => put(">", path, data),
		append: ({ path }, data) => put(">>", path, data),
		truncate: ({ path, size }) => sh('file=$(realpath -e "$1"); truncate -s "$2" "$file"', path, `${size}`),
		mkdir: ({ path, recursive }) => sh(`mkdir ${recursive ? "-p" : ""} "$1"`, path),
		remove: ({ path, recursive, force }) => sh(`rm -d ${recursive ? "-r" : ""} ${force ? "-f" : ""} "$1"`, path),
		rename: ({ from, to }) => sh('mv -fT "$1" "$2"', from, to),
		replace: ({ from, to }) => sh(`${NO_PIPE}; if [ -e "$1" ]; then [ -w "$1" ] || { echo "Permission denied: $1" >&2; exit 1; }; chmod --reference="$1" "$2"; fi; mv -fT "$2" "$1"`, to, from),
	};

	const inTurn = oneByOne();
	return {
		async call(op, args, data) {
			if (!Object.hasOwn(files, op)) throw new Error(`No such call: ${op}`);
			return inTurn(() => files[op]!(args, data)); // reads too, so that they don't see half a change
		},
		/** The provider gives a program's output and errors as one stream. */
		async run({ command, cwd, env }, signal, tell) {
			tell(ALIVE);
			const line = quote(typeof command === "string" ? ["bash", "-c", command] : command);
			const { exitCode } = await sandbox.exec(line, { cwd, ...(env && { env }), signal, onData: (data) => tell(OUT, data) });
			return exitCode ?? 137;
		},
		save: async () => {}, // Docker keeps the files
		stop: () => inTurn(async () => provider.suspend!(c, id)), // after the calls it took
	};
}

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim();

/** After a while without work, Docker Desktop denies for some seconds that it has an image. So this asks more than once. */
async function findImage(image: string): Promise<void> {
	for (let tries = 1; tries <= 10; tries++) {
		if (await docker("image", "inspect", image).then(() => true, () => false)) return;
		await setTimeout(1000);
	}
	throw new ComputerError("unknown", `Docker has no image called ${image}`);
}

/** Finds them by a label of Rivet's provider, because after a crash we may not know the container's id. */
export async function deleteContainers(actorId: string): Promise<void> {
	const found = await docker("ps", "--all", "--quiet", "--filter", `label=dev.rivet.sandbox-adapter.actor-id=${actorId}`);
	if (found) await docker("rm", "--force", "--volumes", ...found.split("\n"));
}

/** Closes this machine and private networks to the container, and limits its memory. Docker alone would let it in.
 * The rules end when the container stops, so this happens at every wake. The README says what they don't cover. */
async function fence(id: string): Promise<void> {
	const container = await docker("ps", "--quiet", "--filter", `label=${DOCKER_SANDBOX_LABEL}=${id}`);
	await docker("update", "--memory", "4g", "--memory-swap", "4g", "--pids-limit", "2000", container);
	const here = Object.values(networkInterfaces()).flat().filter((at) => at?.family === "IPv4").map((at) => at!.address);
	await docker("exec", "--privileged", "--user", "root", container, "sh", "-ec", `
		rm -rf /tmp/.rivet-exec # the provider's list of running programs, which a program could have broken
		iptables -P OUTPUT DROP
		ip6tables -P OUTPUT DROP
		iptables -A OUTPUT -o lo -j ACCEPT
		for dns in $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf); do iptables -A OUTPUT -d $dns -p udp --dport 53 -j ACCEPT; done
		for net in "$@"; do iptables -A OUTPUT -d $net -j REJECT; done
		iptables -A OUTPUT -j ACCEPT`,
		"sh", "10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", ...here);
}

const quote = (words: readonly string[]) => words.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(" ");

/** Reading or writing one waits for the other side, and meanwhile every other call would wait too. */
const NO_PIPE = '[ ! -p "$1" ] || { echo "A named pipe can only be used by a command: $1" >&2; exit 1; }';

const PRINT = String.raw`-printf '%y\0%s\0%T@\0%p\0'`;

function entries(printed: string): FileInfo[] {
	const found: FileInfo[] = [], words = printed.split("\0");
	for (let at = 0; at + 4 < words.length; at += 4) {
		const [type, size, seconds, path] = words.slice(at, at + 4) as [string, string, string, string];
		const kind = type === "d" ? "directory" : type === "l" ? "symlink" : "file";
		found.push({ name: posix.basename(path), path: posix.normalize(path), kind, size: Number(size), mtimeMs: Number(seconds) * 1000 });
	}
	return found.sort((a, b) => (a.name < b.name ? -1 : 1));
}

const ERRORS: [RegExp, FileErrorCode][] = [
	[/No such file or directory/, "not_found"],
	[/Not a directory/, "not_directory"],
	[/Is a directory|cannot overwrite directory/, "is_directory"],
	[/Permission denied|not permitted/, "permission_denied"],
	[/File exists|not empty|Too many levels/, "invalid"],
];
const codeOf = (message: string): FileErrorCode => ERRORS.find(([words]) => words.test(message))?.[1] ?? "unknown";
