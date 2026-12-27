// Both ends of `Relay` (contract.ts): a chat's worker sends its calls to Roam's server, which sends them to Rivet.
import { type Context, type Ctx, type Implementation, isChordError, type PiRoamPrincipal, type Reference, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ComputerError, PART, type Send } from "./computer/client.ts";
import type { Relay } from "./contract.ts";

/** The server's end. `close` stops every command that still runs, for when the chat ends or may no longer work here. */
export function answerRelay(send: Send): { methods: Implementation<typeof Relay>; close(): void } {
	const streams = new Map<string, { command: AbortController; reader?: ReadableStreamDefaultReader<Uint8Array> }>();
	/** Runs `work`, and stops `command` if the caller leaves meanwhile. */
	async function whileWanted<T>(context: Context, command: AbortController, work: () => Promise<T>): Promise<T> {
		const leave = () => command.abort();
		context.abortSignal?.addEventListener("abort", leave, { once: true });
		try {
			return await work();
		} finally {
			context.abortSignal?.removeEventListener("abort", leave);
		}
	}

	return {
		methods: {
			async call({ op, body, stream }, context) {
				if (streams.has(stream)) throw new Error("This stream is in use"); // or `stop` and `close` would lose its command
				const command = new AbortController();
				streams.set(stream, { command }); // already now, so that `stop` and `close` find it
				return whileWanted(context, command, async () => {
					const response = await send(op, body, command.signal);
					command.signal.throwIfAborted(); // after `stop`, the stream's name may belong to another command
					let answer = response.body!;
					if (op !== "run" || !response.ok) {
						const whole = await response.blob();
						command.signal.throwIfAborted();
						if (whole.size <= PART) {
							streams.delete(stream);
							return { ok: response.ok, body: await whole.bytes() };
						}
						answer = whole.stream(); // for example the list of a very big folder
					}
					streams.set(stream, { command, reader: answer.getReader() });
					return { ok: response.ok };
				});
			},
			async next({ stream }, context) {
				const found = streams.get(stream);
				if (!found?.reader) return {};
				const { done, value } = await whileWanted(context, found.command, () => found.reader!.read());
				found.command.signal.throwIfAborted();
				if (!done) return { chunk: value };
				streams.delete(stream);
				return {};
			},
			async stop({ stream }) {
				streams.get(stream)?.command.abort();
				streams.delete(stream);
				return null;
			},
		},
		close() {
			for (const { command } of streams.values()) command.abort();
		},
	};
}

/** The worker's end, used as long as `ctx` lives. */
export function useRelay(relay: Reference<typeof Relay>, ctx: Ctx<PiRoamPrincipal>): Send {
	return async (op, body, signal) => {
		const context = signal ? withAbortSignal(signal, ctx) : ctx;
		const stream = crypto.randomUUID();
		const stop = () => relay.stop({ stream }, ctx).then(() => {}, () => {});
		const { ok, body: whole } = await relay.call({ op, body, stream }, context).catch((error) => {
			void stop(); // the command may have started, and only the answer got lost
			if (isChordError(error, "forbidden")) throw new ComputerError("permission_denied", "The agent may no longer work on this computer");
			throw error;
		});
		const status = ok ? 200 : 400;
		if (whole) return new Response(Buffer.from(whole), { status });
		return new Response(new ReadableStream<Uint8Array<ArrayBuffer>>({
			async pull(output) {
				try {
					const { chunk } = await relay.next({ stream }, context);
					if (chunk) output.enqueue(new Uint8Array(chunk));
					else output.close();
				} catch (error) {
					void stop();
					throw error;
				}
			},
			cancel: stop,
		}), { status });
	};
}
