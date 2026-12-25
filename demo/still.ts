// A sharp picture of one answer in a finished chat: node demo/still.ts <chat's address> "<words of the answer>" <file.jpg>
// The recording shows an answer only while it fades in and scrolls away.
import { openRoam } from "./browser.ts";
import { FOLDER } from "./roam.ts";
import { stage } from "./stage.ts";

const [chat = "", words = "", file = ""] = process.argv.slice(2);
const roam = stage({ folder: FOLDER, sleepMs: 30_000 });
const { page, browser } = await openRoam(roam.link, 2);
try {
	await page.goto(new URL(roam.link).origin + chat);
	const answer = page.getByText(words).last();
	await answer.waitFor();
	await page.waitForTimeout(2000); // the chat scrolls to its end first
	await answer.evaluate((it) => it.scrollIntoView({ block: "center" }));
	await page.waitForTimeout(700);
	await page.screenshot({ path: file, type: "jpeg", quality: 92 });
} finally {
	await browser.close();
}
