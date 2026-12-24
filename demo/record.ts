// Records Pi Roam's own page while a real agent works: node demo/record.ts <name> "<message>" ["<later message>" …]
// Pictures go to demo/takes/<name>, with the time of each, what was sent and how the computer's state changed.
// Before each later message it waits until the computer sleeps. With CHAT=<address> it goes on in that chat.
// With COMPUTER_IMAGE=<image> it makes a new computer first, a Linux one. MODEL=<name> is another model than usual.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until, wait } from "../test/kit.ts";
import { openRoam } from "./browser.ts";
import { FOLDER } from "./roam.ts";
import { stage } from "./stage.ts";

const LONGEST = 15 * 60_000;

/** Films a page. Chrome gives a picture whenever something changed. */
export async function camera(page: any, folder: string) {
	rmSync(folder, { recursive: true, force: true });
	mkdirSync(folder, { recursive: true });
	const pictures: number[] = [], events: { at: number; what: string; more?: unknown }[] = [];
	const start = Date.now(), now = () => (Date.now() - start) / 1000;
	const chrome = await page.context().newCDPSession(page);
	chrome.on("Page.screencastFrame", ({ data, metadata, sessionId }: any) => {
		writeFileSync(join(folder, `${pictures.length}.jpg`), Buffer.from(data, "base64"));
		pictures.push(metadata.timestamp - start / 1000);
		void chrome.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
	});
	await chrome.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
	return {
		note: (what: string, more?: unknown) => void events.push({ at: now(), what, ...(more !== undefined && { more }) }),
		async stop() {
			await chrome.send("Page.stopScreencast");
			writeFileSync(join(folder, "take.json"), JSON.stringify({ pictures, events }, null, "\t"));
		},
	};
}

if (import.meta.main) {
	const [name = "", ...messages] = process.argv.slice(2);
	const roam = stage({ folder: FOLDER, sleepMs: 30_000 });
	const r = await openRoam(roam.link, 2);
	if (process.env.CHAT) {
		await r.page.goto(new URL(roam.link).origin + process.env.CHAT);
		await r.page.locator("[data-rivet-chat-state=asleep]").waitFor({ timeout: 90_000 });
	} else {
		if (process.env.COMPUTER_IMAGE) await r.makeComputer();
		await r.newChat();
		await r.chooseModel(process.env.MODEL ?? "GPT-6.3 Astra");
	}
	const film = await camera(r.page, join(import.meta.dirname, "takes", name));
	let last: string | null = null;
	const looking = setInterval(async () => {
		const state = await r.state().catch(() => last);
		if (state !== last) film.note("computer", (last = state));
	}, 100);
	try {
		for (const [i, message] of messages.entries()) {
			if (i > 0) {
				await until("asleep", async () => (await r.state()) === "asleep", 120_000);
				await wait(3000);
			}
			film.note("typing", message);
			await r.type(message, 45);
			await wait(500);
			await r.send();
			film.note("sent");
			const working = r.page.locator("[data-composer-stop]");
			await working.waitFor({ timeout: 30_000 });
			await working.waitFor({ state: "detached", timeout: LONGEST });
			film.note("done");
			await wait(3000);
		}
	} finally {
		clearInterval(looking);
		film.note("page", r.page.url());
		writeFileSync(join(import.meta.dirname, "takes", name, "page.txt"), await r.page.locator("body").innerText());
		await film.stop();
		await r.browser.close();
	}
}
