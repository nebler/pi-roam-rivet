// Tries the recorder without a model account: COMPUTER_IMAGE=rivet-computer-linux node demo/rehearse.ts
// The model is scripted (model.ts); all the rest is what a real recording uses. The take is in demo/takes/rehearsal.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { newContainers } from "../test/kit.ts";
import { scriptedModel } from "./model.ts";
import { stage } from "./stage.ts";

const folder = process.env.ROAM ?? "/tmp/rivet-rehearsal";
if (process.env.ROAM === undefined && existsSync(folder)) throw new Error(`Another rehearsal uses ${folder}`);
const name = "Scripted model";
const containers = newContainers();
const model = await scriptedModel();
const roam = stage({ folder, model: { name, baseUrl: model.baseUrl, apiKey: "none" } });
try {
	const record = spawn(process.execPath, [join(import.meta.dirname, "record.ts"), "rehearsal", "Try out Blood", "Is it still there?"], {
		env: { ...process.env, ROAM: folder, MODEL: name }, stdio: "inherit",
	});
	const [code] = await once(record, "exit");
	process.exitCode = code;
} finally {
	model.close();
	roam.end();
	containers.remove();
}
