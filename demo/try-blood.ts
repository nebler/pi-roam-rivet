// Does by hand what an agent does when it is told "Try out Blood", with Pi's own tools and no model:
//   COMPUTER_IMAGE=rivet-computer-linux node demo/try-blood.ts
// What it did and how long it took goes to demo/blood/run.txt, and the picture the Blood program drew beside it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createBashTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { HOME } from "../computer/client.ts";
import { computerEnv } from "../env.ts";
import { until, world } from "../test/kit.ts";

const HERE = join(import.meta.dirname, "blood");
const w = await world(30_000); // it sleeps after 30 seconds, as usual
const computer = w.computer("blood");
const env = computerEnv(computer, { id: "blood", cwd: HOME });

let log = "";
function say(text: string) {
	console.log(text);
	log += `${text}\n`;
}
async function timed(what: string, work: () => Promise<string>) {
	const start = Date.now(), output = await work();
	say(`\n${what}   (${((Date.now() - start) / 1000).toFixed(1)} s)\n${output.trimEnd()}`);
}
const tools = { bash: createBashTool(), read: createReadTool(), write: createWriteTool() };
async function use(tool: any, args: object): Promise<string> {
	let output = "";
	const api = { env, output: (text: string) => { output += text; }, retainedOutput: () => ({ text: output, truncated: false }) };
	const result = await tool.execute(args, api, context);
	return output || result.output.map((part: any) => part.text ?? "").join("");
}
const bash = (command: string) => timed(`$ ${command}`, () => use(tools.bash, { command }));

try {
	await bash("uname -sm");
	await bash("curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh");
	await bash(`echo 'export PATH="$HOME/.blood/bin:$PATH"' > blood.env; . ./blood.env; blood --version; blood guide | head -5`);
	await bash(". ./blood.env; blood new hello && cd hello && blood test && blood run");
	await bash(". ./blood.env; blood new planet");
	await timed("write planet/main.blood", () => use(tools.write, { path: "planet/main.blood", content: readFileSync(join(HERE, "planet.blood"), "utf8") }));
	await bash(". ./blood.env; cd planet && blood test && blood run && ls -l planet.svg");
	writeFileSync(join(HERE, "planet.svg"), await computer.read(`${HOME}/planet/planet.svg`));

	const quiet = Date.now();
	await until("asleep", async () => (await w.state("blood")) === "asleep", 60_000);
	say(`\nNobody needs it: asleep ${((Date.now() - quiet) / 1000).toFixed(0)} s later`);
	await bash("ls planet");
	await bash(". ./blood.env; cd planet && blood test && blood run");
	await timed("read planet/main.blood", async () => (await use(tools.read, { path: "planet/main.blood" })).split("\n").slice(0, 4).join("\n"));
} finally {
	await w.destroy("blood");
	await w.end();
	writeFileSync(join(HERE, "run.txt"), log);
}
