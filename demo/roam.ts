// A Pi Roam to keep, with this plugin and a real model: node demo/roam.ts. Sign in to the model on its page.
// It lives in FOLDER, whose path must be short. ROAM=<folder> chooses another.
// `node demo/roam.ts remove` deletes it, with its chats and the sign-in. The containers of Linux computers stay in Docker.
import { stage } from "./stage.ts";

export const FOLDER = process.env.ROAM ?? "/tmp/rivet-demo-kept";

if (import.meta.main) {
	const roam = stage({ folder: FOLDER, sleepMs: 30_000 });
	if (process.argv[2] === "remove") roam.end();
	else console.log(roam.link);
}
