// Makes demo.mp4 and demo.png from the recordings and film.html: npm run demo. Needs Google Chrome and ffmpeg.
// node demo/film.ts 3 7.5   saves only the pictures at these seconds, for a look.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const HERE = import.meta.dirname, out = join(HERE, "out"), FPS = 60, PARTS = 6, COVER = 30;
rmSync(out, { recursive: true, force: true });
mkdirSync(out);

const takes = Object.fromEntries(["first", "steps", "play", "later", "dance"].map((name) => {
	const { pictures, events } = JSON.parse(readFileSync(join(HERE, "takes", name, "take.json"), "utf8"));
	return [name, { events, pictures: pictures.map((at: number, n: number) => [at, n]).sort(([a]: number[], [b]: number[]) => a! - b!) }];
}));
const made = { hex: readFileSync(join(HERE, "made/pixel.hex"), "utf8"), wasm: [...readFileSync(join(HERE, "made/pixel.wasm"))] };

const browser = await chromium.launch({ channel: "chrome", args: ["--allow-file-access-from-files"] });
async function open() {
	const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
	page.on("pageerror", (error) => { throw error; });
	await page.addInitScript(`window.takes = ${JSON.stringify(takes)}; window.made = ${JSON.stringify(made)}`);
	await page.goto(pathToFileURL(join(HERE, "film.html")).href);
	await page.evaluate("Promise.all([document.fonts.load('20px Sans'), document.fonts.load('20px Mono')]).then(() => {})");
	return (t: number) => page.evaluate(`draw(${t})`).then(() => page.screenshot({ type: "jpeg", quality: 96 }));
}

const wanted = process.argv.slice(2).map(Number);
if (wanted.length) {
	const shoot = await open();
	for (const t of wanted) writeFileSync(join(out, `${t.toFixed(2).padStart(5, "0")}.jpg`), await shoot(t));
} else {
	const shoot = await open();
	const length = Math.round(Number(await browser.contexts().at(-1)!.pages()[0]!.evaluate("LENGTH")) * FPS);
	writeFileSync(join(out, "cover.jpg"), await shoot(COVER));
	const part = (i: number) => join(out, `${i}.mp4`);
	await Promise.all(Array.from({ length: PARTS }, async (_, i) => { // each page draws its share of the pictures
		const shoot = await open();
		const video = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-r", String(FPS), "-i", "-", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:v", "libx264", "-crf", "20", "-preset", "medium", part(i)], { stdio: ["pipe", "inherit", "inherit"] });
		for (let n = Math.round((length * i) / PARTS); n < Math.round((length * (i + 1)) / PARTS); n++) if (!video.stdin.write(await shoot(n / FPS))) await once(video.stdin, "drain");
		video.stdin.end();
		await once(video, "close");
	}));
	writeFileSync(join(out, "parts.txt"), Array.from({ length: PARTS }, (_, i) => `file '${part(i)}'`).join("\n"));
	execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(out, "parts.txt"), "-c", "copy", "-movflags", "+faststart", join(HERE, "demo.mp4")]);
	execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(out, "cover.jpg"), join(HERE, "demo.png")]);
}
await browser.close();
