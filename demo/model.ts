// A stand-in for a language model, for a demo that goes the same way every time. It speaks OpenAI's protocol and only
// decides what to do next. The files, the commands and their output are real.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

type Step = { tool: string; args: any } | { say: string };
const bash = (command: string): Step => ({ tool: "bash", args: { command } });
const script: Record<string, Step[]> = {
	"Try out Blood": [ // to try the recorder; what demo/try-blood.ts does too
		bash("curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh"),
		bash("export PATH=~/.blood/bin:$PATH; blood new planet && cd planet && blood test && blood run"),
		{ tool: "write", args: { path: "planet/main.blood", content: readFileSync(new URL("blood/planet.blood", import.meta.url), "utf8") } },
		bash("export PATH=~/.blood/bin:$PATH; cd planet && blood test && blood run"),
		{ say: "Blood works here. The program in planet draws planet.svg." },
	],
	"Is it still there": [
		bash("export PATH=~/.blood/bin:$PATH; cd planet && ls && blood run"),
		{ say: "Yes. The files are still there and the program still runs." },
	],
};

const textOf = ({ content }: any): string => (typeof content === "string" ? content : (content ?? []).map((part: any) => part.text ?? "").join(""));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Starts it and gives its address. "run: <command>" as a message runs that command, for tests. */
export async function scriptedModel(): Promise<{ baseUrl: string; asked: string[]; close(): void }> {
	const asked: string[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const piece of request) body += piece;
		const { messages = [] } = JSON.parse(body || "{}");
		const at = messages.findLastIndex((message: any) => message.role === "user");
		const prompt = at < 0 ? "" : textOf(messages[at]);
		const results = messages.slice(at + 1).filter((message: any) => message.role === "tool");
		const command = /run: (.+)/.exec(prompt)?.[1];
		const steps = Object.entries(script).find(([start]) => prompt.includes(start))?.[1]
			?? (command ? [{ tool: "bash", args: { command } }, { say: `Result: ${textOf(results.at(-1) ?? { content: "" }).trim().slice(-300)}` }] : [{ say: "Hello." }]);
		const step = steps[Math.min(results.length, steps.length - 1)]!;
		asked.push("say" in step ? step.say : JSON.stringify(step.args));

		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta: object, finish_reason: string | null = null) =>
			response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
		if ("say" in step) {
			for (const word of step.say.split(/(?<= )/)) {
				send({ role: "assistant", content: word });
				await pause(40);
			}
			send({}, "stop");
		} else {
			await pause(300);
			send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] });
			send({}, "tool_calls");
		}
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	const { port } = server.address() as { port: number };
	return { baseUrl: `http://127.0.0.1:${port}/v1`, asked, close: () => { server.closeAllConnections(); server.close(); } };
}
