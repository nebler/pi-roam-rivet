// Records a look around in the finished chat, for the video's close-ups: CHAT=<address> node demo/look.ts
// The steps the agent took (takes/steps), and what it made after the first (takes/play) and the second message (takes/dance).
import { join } from "node:path";
import { wait } from "../test/kit.ts";
import { openRoam } from "./browser.ts";
import { camera } from "./record.ts";
import { FOLDER } from "./roam.ts";
import { stage } from "./stage.ts";

const roam = stage({ folder: FOLDER, sleepMs: 30_000 });
const r = await openRoam(roam.link, 2), { page } = r;
const take = (name: string) => camera(page, join(import.meta.dirname, "takes", name));
let film = await take("steps");

/** Chrome's pictures show no mouse, so its way is noted and drawn later. */
async function click(target: any) {
	const { x, y, width, height } = await target.boundingBox();
	const to = { x: x + width / 2, y: y + height / 2 };
	film.note("mouse", to);
	await page.mouse.move(to.x, to.y, { steps: 20 });
	await wait(700);
	film.note("click", to);
	await page.mouse.click(to.x, to.y);
}

await page.goto(new URL(roam.link).origin + process.env.CHAT);
await page.getByText("Now make them dance").waitFor();
await page.mouse.move(700, 300);
for (let i = 0; i < 12; i++) {
	await page.mouse.wheel(0, -900);
	await wait(120);
}
await wait(1000);
await click(page.getByText(/Ran 7 commands/).first());
await page.getByText("exit 1").first().waitFor();
await wait(4000);
await film.stop();

await page.getByText("Pocket Xenologist", { exact: true }).first().click();
const toy = page.frameLocator("iframe").last();
await toy.getByText(/Scan for life/).waitFor();
const version = (n: number) => page.getByRole("button", { name: `Version ${n}`, exact: true }).click();
await version(2);
await version(1);
await wait(2500);
film = await take("play");
await wait(1000);
for (let i = 0; i < 6; i++) {
	await click(toy.getByText(/Scan for life/));
	await wait(i === 0 ? 1500 : 700);
}
await film.stop();

await version(2);
await version(3);
await wait(2500);
film = await take("dance");
await wait(7000);
await click(toy.getByText(/Scan for life/));
await wait(6000);
await film.stop();
await r.browser.close();
