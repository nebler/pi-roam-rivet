// Runs computer/host.ts beside Roam's server: started when a computer is first needed, and again if it stopped.
import { type ChildProcess, fork } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { createClient } from "rivetkit/client";
import { openComputer, type Send } from "./computer/client.ts";
import { FALLING_ASLEEP } from "./computer/wire.ts";

export type State = "awake" | "asleep" | "starting" | "new" | "unknown";

const READS = ["stat", "list", "realpath", "read"]; // calls that can be made twice without harm
const PATIENCE_MS = 60_000; // how long they are made again; a killed Rivet needs up to 30 seconds

type Rivet = { endpoint: string; token: string; client: ReturnType<typeof createClient<any>> };

/** Something the person can do something about, so the chat is told. */
class Problem extends Error {}

/** The computer was falling asleep and did nothing with the call. The second name is what Rivet itself says. */
async function cameTooLate(answer: Response): Promise<boolean> {
	const { code } = await answer.clone().json().catch(() => ({}));
	return code === FALLING_ASLEEP || code === "actor_stopped_while_waiting";
}

export class HostProcess {
	#program: string;
	#storage: string;
	child: ChildProcess | undefined;
	#rivet: Promise<Rivet> | undefined;

	constructor(program: string, storage: string) {
		this.#program = program;
		this.#storage = storage;
	}

	#connect(): Promise<Rivet> {
		this.#rivet ??= new Promise<Rivet>((resolve, reject) => {
			const child = fork(this.#program, { env: { ...process.env, STORAGE: this.#storage }, stdio: ["ignore", 2, 2, "ipc"] });
			this.child = child;
			child.once("message", ({ problem, endpoint, token }: any) => {
				if (problem) reject(new Problem(problem));
				else resolve({ endpoint, token, client: createClient({ endpoint, token }) });
			});
			child.once("error", reject);
			child.once("exit", () => {
				this.#rivet = undefined; // the next call starts it again
				reject(new Error("Rivet didn't start; Roam's log says why"));
			});
		});
		return this.#rivet;
	}

	stop(): void {
		this.child?.kill();
	}

	/** Carries calls to the computer named `key`. Rivet makes it at the first call and wakes it when it sleeps. */
	sendTo(key: string): Send {
		return async (op, body, signal) => {
			const start = Date.now();
			const giveUp = start + (READS.includes(op) ? PATIENCE_MS : 0);
			for (;;) {
				try {
					const { client } = await this.#connect();
					const answer = await client.computer!.getOrCreate([key]).fetch(`/${op}`, { method: "POST", body: Buffer.from(body), signal: signal ?? null });
					if (answer.ok || Date.now() > start + PATIENCE_MS || !(await cameTooLate(answer))) return answer;
					await setTimeout(200);
				} catch (error) {
					if (signal?.aborted) throw error;
					if (error instanceof Problem) return Response.json({ code: "unknown", message: error.message }, { status: 400 });
					if (Date.now() < giveUp) {
						await setTimeout(1000);
						continue;
					}
					console.error("rivet.computer:", error); // the chat isn't told details about this machine
					return Response.json({ code: "unknown", message: "The computer can't be reached right now" }, { status: 400 });
				}
			}
		};
	}

	/** Asks Rivet, which wakes nobody. */
	async state(key: string): Promise<State> {
		if (this.#rivet === undefined) void this.#connect().catch(() => {});
		const rivet = await Promise.race([this.#rivet?.catch(() => undefined), setTimeout(100, "wait" as const)]);
		if (rivet === "wait") return "starting";
		if (rivet === undefined) return "unknown";
		const actor = await this.#find(rivet, key).catch(() => null);
		if (actor === null) return "unknown";
		if (actor === undefined) return "new";
		if (actor.connectable_ts != null) return "awake";
		return actor.sleep_ts != null ? "asleep" : "starting";
	}

	/** Deletes the computer with its files. */
	async destroy(key: string): Promise<void> {
		const rivet = await this.#connect();
		const actor = await this.#find(rivet, key);
		if (!actor) return;
		// Rivet doesn't tell a sleeping actor that it is deleted, and a Linux computer must delete its container. So wake it.
		await openComputer(this.sendTo(key)).stat("/", false); // let Roam retry if waking failed
		await this.#engine(rivet, "DELETE", `/actors/${actor.actor_id}?namespace=default`);
	}

	async #find(rivet: Rivet, key: string): Promise<any> {
		const { actors } = await this.#engine(rivet, "GET", `/actors?namespace=default&name=computer&key=${encodeURIComponent(key)}`);
		return actors.find((actor: any) => actor.destroy_ts == null);
	}

	async #engine({ endpoint, token }: Rivet, method: string, path: string): Promise<any> {
		const response = await fetch(endpoint + path, { method, headers: { authorization: `Bearer ${token}` } });
		if (!response.ok) throw new Error(`Rivet answered ${response.status}`);
		return response.json();
	}
}

