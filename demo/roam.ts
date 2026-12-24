// A Pi Roam to keep, with this plugin and a real model: node demo/roam.ts [stop]. It lives in FOLDER with its sign-in.
// Its path must be short. ROAM=<folder> chooses another.
import { existsSync } from "node:fs";
import { openRoam } from "./browser.ts";
import { stage } from "./stage.ts";

export const FOLDER = process.env.ROAM ?? "/tmp/rivet-demo-kept";

if (import.meta.main) {
	const isNew = !existsSync(FOLDER);
	const roam = stage({ folder: FOLDER, sleepMs: 30_000 });
	if (process.argv[2] === "stop") roam.end();
	else {
		console.log(roam.link);
		if (isNew) {
			const r = await openRoam(roam.link);
			await r.page.waitForTimeout(3000);
			await r.page.screenshot({ path: "demo/out/home.png" });
			console.log(await r.page.locator("body").innerText());
			await r.browser.close();
		}
	}
}
