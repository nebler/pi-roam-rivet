// Runs computer/host.ts beside Roam's server: started when a computer is first needed, and again if it stopped.
// A program of its own, because it sets the environment Rivet reads, and ends itself when Rivet's engine is lost.
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import type { Registry } from "rivetkit";
import { type Client, createClient } from "rivetkit/client";
import type { computer } from "./computer/actor.ts";
import type { Send } from "./computer/client.ts";
import { FALLING_ASLEEP } from "./computer/wire.ts";
import type { State } from "./contract.ts";

// Calls that can be sent again without harm: they change nothing, or the actor knows the command already.
const REPEATABLE = ["stat", "list", "realpath", "read", "run"];
const PATIENCE_MS = 60_000; // for how long; a killed Rivet needs up to 30 seconds

type Rivet = { endpoint: string; token: string; client: Client<Registry<{ computer: typeof computer }>> };
type HostMessage = { problem: string } | { endpoint: string; token: string };
type EngineActor = { actor_id: string; connectable_ts?: number | null; sleep_ts?: number | null; destroy_ts?: number | null };

/** Something the person can do something about, so the chat is told. */
class Problem extends Error {}

// RivetKit's handle.fetch() retries actor lifecycle codes for ~6s, which doesn't cover our sleep-save window,
// `actor_stopped_while_waiting`, `no_nodes`, `request_outcome_unknown`, or restarting a crashed host process (~30s lease).
const NOT_DONE = [FALLING_ASLEEP, "actor_stopped_while_waiting", "no_nodes"];
const MAYBE_DONE = "request_outcome_unknown";

export class HostProcess {
	#program: string;
	#storage: string;
	child: ChildProcess | undefined; // the tests kill it
	#rivet: Promise<Rivet> | undefined;
	#broken = false; // the last start failed
	#stopped = false;

	constructor(program: string, storage: string) {
		this.#program = program;
		this.#storage = storage;
	}

	async #connect(): Promise<Rivet> {
		if (this.#stopped) throw new Problem("Pi Roam is stopping");
		this.#rivet ??= new Promise<Rivet>((resolve, reject) => {
			this.#broken = true; // until it answers
			const child = fork(this.#program, { env: { ...process.env, STORAGE: this.#storage }, stdio: ["ignore", 2, 2, "ipc"] });
			this.child = child;
			child.once("message", (msg: HostMessage) => {
				if ("problem" in msg) return reject(new Problem(msg.problem));
				this.#broken = false;
				// Explicit namespace/pool prevent createClient from reading the user's RIVET_NAMESPACE or RIVET_POOL.
				const client = createClient<Registry<{ computer: typeof computer }>>({
					endpoint: msg.endpoint, token: msg.token, namespace: "default", poolName: "default",
				});
				resolve({ endpoint: msg.endpoint, token: msg.token, client });
			});
			child.once("error", reject);
			child.once("exit", () => {
				this.#rivet = undefined; // the next call starts it again
				reject(new Error("Rivet didn't start; Roam's log says why"));
			});
		});
		return this.#rivet;
	}

	/** Rivet has ended, and every computer is saved, when this is done. Rivet gives a computer 30 seconds for it. */
	async stop(): Promise<void> {
		this.#stopped = true;
		if (!this.child?.connected) return;
		const ended = once(this.child, "exit");
		this.child.disconnect(); // it stops itself then
		await ended;
	}

	/** Carries calls to the computer named `key`. Rivet makes it at the first call and wakes it when it sleeps. */
	sendTo(key: string): Send {
		return async (op, body, signal) => {
			const path = `/?op=${encodeURIComponent(op)}`; // not in the path: a chat must not get to `../action/delete`
			const deadline = Date.now() + PATIENCE_MS;
			const isRepeatable = REPEATABLE.includes(op);
			const timedOut = () => Date.now() > deadline;
			for (;;) {
				try {
					const { client } = await this.#connect();
					const answer = await client.computer.getOrCreate([key]).fetch(path, {
						method: "POST", body: Buffer.from(body), signal: signal ?? null,
					});
					if (answer.ok || timedOut()) return answer;
					const { code } = await answer.clone().json().catch(() => ({}));
					if (!NOT_DONE.includes(code) && !(isRepeatable && code === MAYBE_DONE)) return answer;
					await setTimeout(200);
				} catch (error) {
					if (signal?.aborted) throw error;
					if (error instanceof Problem) return Response.json({ code: "unknown", message: error.message }, { status: 400 });
					if (isRepeatable && !timedOut()) {
						await setTimeout(1000);
						continue;
					}
					console.error("rivet.computer:", error); // the chat isn't told details about this machine
					return Response.json({ code: "unknown", message: "The computer can't be reached right now" }, { status: 400 });
				}
			}
		};
	}

	/** Queries the engine API directly so checking status never wakes the actor. Avoids restarting a broken host on poll. */
	async state(key: string): Promise<State> {
		if (this.#rivet === undefined && !this.#broken) void this.#connect().catch(() => {});
		if (!this.#rivet) return "unknown";
		const rivet = await Promise.race([this.#rivet.catch(() => undefined), setTimeout(100, "wait" as const)]);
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
		if (actor) await rivet.client.computer.getForId(actor.actor_id).delete();
	}

	async #find({ endpoint, token }: Rivet, key: string): Promise<EngineActor | undefined> {
		const url = `${endpoint}/actors?namespace=default&name=computer&key=${encodeURIComponent(key)}`;
		const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
		if (!response.ok) throw new Error(`Rivet answered ${response.status}`);
		const { actors } = (await response.json()) as { actors: EngineActor[] };
		return actors.find((actor) => actor.destroy_ts == null);
	}
}
