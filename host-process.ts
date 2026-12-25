// Runs computer/host.ts beside Roam's server: started when a computer is first needed, and again if it stopped.
import { type ChildProcess, fork } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { createClient } from "rivetkit/client";
import type { Send } from "./computer/client.ts";
import { FALLING_ASLEEP } from "./computer/wire.ts";

export type State = "awake" | "asleep" | "starting" | "new" | "unknown";

const READS = ["stat", "list", "realpath", "read"]; // calls that change nothing
const PATIENCE_MS = 60_000; // how long reads are made again; a killed Rivet needs up to 30 seconds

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
	#broken = false; // the last start failed

	constructor(program: string, storage: string) {
		this.#program = program;
		this.#storage = storage;
	}

	#connect(): Promise<Rivet> {
		this.#rivet ??= new Promise<Rivet>((resolve, reject) => {
			this.#broken = true; // until it answers
			const child = fork(this.#program, { env: { ...process.env, STORAGE: this.#storage }, stdio: ["ignore", 2, 2, "ipc"] });
			this.child = child;
			child.once("message", ({ problem, endpoint, token }: any) => {
				if (problem) return reject(new Problem(problem));
				this.#broken = false;
				resolve({ endpoint, token, client: createClient({ endpoint, token }) });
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
			const path = `/${encodeURIComponent(op)}`; // a chat must not get to `../action/delete`
			const start = Date.now();
			const giveUp = start + (READS.includes(op) ? PATIENCE_MS : 0);
			for (;;) {
				try {
					const { client } = await this.#connect();
					const answer = await client.computer!.getOrCreate([key]).fetch(path, { method: "POST", body: Buffer.from(body), signal: signal ?? null });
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

	/** Asks Rivet, which wakes nobody. If Rivet can't start, only the next call tries again: a page asks every second. */
	async state(key: string): Promise<State> {
		if (this.#rivet === undefined && !this.#broken) void this.#connect().catch(() => {});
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
		if (actor) await rivet.client.computer!.getForId(actor.actor_id).action({ name: "delete", args: [] });
	}

	async #find({ endpoint, token }: Rivet, key: string): Promise<any> {
		const url = `${endpoint}/actors?namespace=default&name=computer&key=${encodeURIComponent(key)}`;
		const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
		if (!response.ok) throw new Error(`Rivet answered ${response.status}`);
		const { actors } = (await response.json()) as any;
		return actors.find((actor: any) => actor.destroy_ts == null);
	}
}

