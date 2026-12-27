// Who may use a computer, checked on Roam's own test server with the real plugin and a real computer:
//   node --import @earendil-works/pi-roam/v1/testing/register --test test/roam.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as context, type Ctx, type PiRoamPrincipal, type SessionId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections } from "@earendil-works/pi-roam/v1/server/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner as ownerOf, refused, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { HOME, openComputer } from "../computer/client.ts";
import { Relay, RivetComputer } from "../contract.ts";
import { copyPlugin } from "../demo/stage.ts";
import { answerRelay, useRelay } from "../relay.ts";
import { addressOf, run, until, wait } from "./kit.ts";

const folder = realpathSync(mkdtempSync("/tmp/rivet-roam-"));
copyPlugin(`${folder}/plugin`);
process.env.COMPUTER_SLEEP_MS = "2000";
const server = await testServer({ plugins: [`${folder}/plugin`], dataDir: `${folder}/data` }, context);
after(async () => {
	await server.close(context);
	await wait(1500);
	rmSync(folder, { recursive: true, force: true });
});
const owner = await ownerOf(server, context);
const by = { kind: "person", person: owner.person } as const;

const { machine, chat, other } = await server.host.root(async (ctx) => {
	const things = await ctx.get(Things, {});
	const pi = await things.pi({}, ctx);
	const make = async (name: string) => (await makeThing(things, RivetComputer, { workspace: pi, name, input: {}, by }, ctx)).thing;
	/** A chat in a project on that computer. */
	async function chatOn(machine: string): Promise<SessionId> {
		const { workspace } = await makeWorkspace(things, Project, { workspace: pi, name: "Project", input: { machine, folder: ids.folder(HOME) }, by } as never, ctx);
		return (await makeWorkspace(things, SessionWorkspace, { workspace, name: "Chat", input: {}, by }, ctx)).workspace as SessionId;
	}
	const machine = await make("Computer");
	return { machine, chat: await chatOn(machine), other: await chatOn(machine) };
}, context);

/** Does `work` as the worker of a chat, with the computer reached through the relay. */
async function as<T>(session: SessionId, workspace: SessionId, work: (computer: ReturnType<typeof openComputer>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	const worker = await server.client({ kind: "worker", session }, context);
	return worker.root(async (ctx) => work(openComputer(useRelay(await ctx.get(Relay, { workspace, machine }), ctx as never)), ctx as never), context);
}

/** A computer made for everybody is given to every chat, until it is switched off for one. */
async function give(chat: SessionId, shown: boolean) {
	await (await thingsStore(server.host, context)).setSwitch({ workspace: chat, item: { kind: "thing", thing: machine }, shown } as never, context);
}

/** What Rivet itself knows about the computer. */
async function actors(): Promise<any[]> {
	const storage = `${folder}/data/rivet.computer`;
	const response = await fetch(`${addressOf(storage)}/actors?namespace=default&name=computer&key=${machine}`, { headers: { authorization: `Bearer ${readFileSync(`${storage}/token`, "utf8")}` } });
	return ((await response.json()) as any).actors.filter((actor: any) => actor.destroy_ts == null);
}

test("a chat with Work on the computer uses it; others are refused", { timeout: 90_000 }, async () => {
	await as(chat, chat, async (computer, ctx) => {
		assert.deepEqual(await run(computer, "echo hi > file; cat file; exit 3"), { code: 3, stdout: "hi\n", stderr: "" });
		const big = Buffer.alloc(3_000_000, "big");
		await computer.write(`${HOME}/big`, big);
		assert.equal(Buffer.compare(await computer.read(`${HOME}/big`), big), 0);
		assert.equal((await run(computer, "head -c 5000000 /dev/zero | tr '\\0' z")).stdout.length, 5_000_000);
		await run(computer, ["node", "-e", "const fs = require('fs'); fs.mkdirSync('many'); for (let i = 0; i < 3000; i++) fs.writeFileSync('many/' + 'x'.repeat(200) + i, '')"]);
		const entries = await computer.list(`${HOME}/many`);
		assert.equal(entries.length, 3000);
		assert.ok(Buffer.byteLength(JSON.stringify(entries)) > 1024 ** 2, "an answer bigger than one message");
		await assert.rejects(computer.read(`${HOME}/none`), (error: any) => error.code === "not_found");
		await (await ctx.get(Relay, { workspace: chat, machine })).call({ op: "../action/delete", body: Buffer.from('{"args":[]}'), stream: "none" }, ctx);
		assert.equal((await computer.stat(`${HOME}/file`, true)).size, 3, "a chat can't delete the computer");
		const stop = new AbortController();
		const stopped = run(computer, "sleep 3; echo no > stopped", stop.signal);
		setTimeout(() => stop.abort(), 800);
		await assert.rejects(stopped);
		await wait(3000);
		await assert.rejects(computer.read(`${HOME}/stopped`), (error: any) => error.code === "not_found");
	});
	const denied = (error: any) => error.code === "permission_denied" || error.code === "forbidden" || /may no longer|no Work|forbidden/.test(String(error));
	await give(other, false);
	await assert.rejects(as(other, other, (computer) => computer.list(HOME)), denied, "a chat it was switched off for");
	await assert.rejects(as(other, chat, (computer) => computer.list(HOME)), denied, "a chat that names another");
	const person = await server.client({ ...by } as never, context);
	await refused(person.root(async (ctx) => (await ctx.get(Relay, { workspace: chat, machine })).call({ op: "list", body: new Uint8Array(), stream: "none" }, ctx), context), "forbidden");
});

test("taking Work away stops what runs", { timeout: 60_000 }, async () => {
	await as(chat, chat, async (computer) => {
		const running = run(computer, "echo started > started; sleep 4; echo no > ended");
		running.catch(() => {});
		await until("started", () => computer.read(`${HOME}/started`).then(() => true, () => false));
		await give(chat, false);
		await assert.rejects(running);
		await assert.rejects(computer.list(HOME));
		await wait(5000);
		await give(chat, true);
	});
	await as(chat, chat, async (computer) => {
		assert.deepEqual((await computer.list(HOME)).map(({ name }) => name).filter((name) => /started|ended/.test(name)), ["started"]);
	});
});

test("deleting the computer deletes it in Rivet", { timeout: 60_000 }, async () => {
	const { env } = (await (await server.host.registry(MachineConnections, context)).value.reach(machine as never, RivetComputer.name, context))!;
	await env.exists(HOME, context);
	assert.equal((await actors()).length, 1);
	await server.host.root(async (ctx) => (await ctx.get(Things, {})).remove({ thing: machine } as never, ctx), context);
	await until("deleted", async () => (await actors()).length === 0);
	assert.equal((await env.remove(`${HOME}/half an upload`, { force: true }, context)).ok, false); // Roam tidies up like this
	assert.equal((await actors()).length, 0, "it doesn't make a new computer");
});

test("a command can be stopped while it is still being sent", async () => {
	let sent: AbortSignal | undefined;
	const answers: ((response: Response) => void)[] = [];
	const { methods, close } = answerRelay((_op, _body, signal) => { sent = signal; return new Promise((answer) => { answers.push(answer); }); });
	const first = methods.call({ op: "run", body: new Uint8Array(), stream: "s" }, context as never);
	await assert.rejects(methods.call({ op: "stat", body: new Uint8Array(), stream: "s" }, context as never), /in use/, "a second call can't hide the first");
	await methods.stop({ stream: "s" }, context as never);
	assert.equal(sent?.aborted, true);

	void methods.call({ op: "run", body: new Uint8Array(), stream: "s" }, context as never);
	answers[0]!(new Response("late"));
	await assert.rejects(first);
	close();
	assert.equal(sent?.aborted, true, "a late answer to the first doesn't hide the second");
});
