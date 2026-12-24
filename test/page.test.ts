// The real Pi Roam in a browser, with a scripted model that runs the commands it is told: node --test test/page.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { openRoam } from "../demo/browser.ts";
import { scriptedModel } from "../demo/model.ts";
import { stage } from "../demo/stage.ts";
import { newContainers, until } from "./kit.ts";

test("chats on a computer", { timeout: 300_000 }, async () => {
	const containers = newContainers();
	const model = await scriptedModel(), roam = stage({ model: { name: "Scripted model", baseUrl: model.baseUrl, apiKey: "none" }, sleepMs: 2000 });
	const r = await openRoam(roam.link);
	/** Has the agent run a command, and gives the end of its output. */
	async function tell(command: string): Promise<string> {
		const before = model.asked.length;
		await r.type(`run: ${command}`);
		await r.send();
		await until(command, () => model.asked.slice(before).some((said) => said.startsWith("Result: ")), 45_000);
		await r.page.locator("[data-composer-stop]").waitFor({ state: "detached" });
		return model.asked.at(-1)!.slice("Result: ".length);
	}
	try {
		await r.makeComputer();
		await r.newChat();
		assert.match(await tell("echo saved > note; cat note"), /saved/);
		const first = r.page.url();
		assert.match(await tell("env"), /HOME=\/home\/agentos/);
		assert.doesNotMatch(model.asked.at(-1)!, /TOKEN|RIVET/);
		const output = process.env.COMPUTER_IMAGE
			? "head -c 3000000 /dev/zero | tr '\\0' x; echo THE-END"
			: `node -e 'process.stdout.write("x".repeat(3e6) + "THE-END")'`;
		assert.match(await tell(output), /THE-END/);
		await until("asleep", async () => (await r.state()) === "asleep");

		await r.newChat();
		assert.match(await tell("cat note; echo both > note"), /saved/, "another chat sees the same files");
		await r.page.goto(first);
		assert.match(await tell("cat note"), /both/);

		for (const line of roam.programs()) if (!line.includes("/chrome")) process.kill(Number.parseInt(line, 10), "SIGKILL");
		const link = /http:\S+/.exec(roam.roam("start"))![0];
		await r.page.goto(new URL(link).origin + new URL(first).pathname + new URL(first).search);
		assert.match(await tell("cat note"), /both/, "after Roam and Rivet were killed");
	} catch (error) {
		await r.page.screenshot({ path: "/tmp/rivet-page-test.png" });
		throw error;
	} finally {
		await r.browser.close();
		model.close();
		roam.end();
		containers.remove();
	}
});
