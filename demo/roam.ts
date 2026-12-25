// A Pi Roam to keep, with this plugin and a real model: node demo/roam.ts. Sign in to the model on its page.
// It lives in FOLDER, whose path must be short. ROAM=<folder> chooses another.
// `node demo/roam.ts remove` deletes it, with its chats and the sign-in. The containers of Linux computers stay in Docker.
import { remove, stage } from "./stage.ts";

export const FOLDER = process.env.ROAM ?? "/tmp/rivet-demo-kept";

if (import.meta.main) {
	if (process.argv[2] === "remove") remove(FOLDER);
	else console.log(stage({ folder: FOLDER, sleepMs: 30_000 }).link);
}
