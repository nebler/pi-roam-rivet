// Uses Pi Roam's page the way a person does.
import { chromium } from "playwright-core";

/** `link` signs the owner in. Needs Google Chrome. */
export async function openRoam(link: string, deviceScaleFactor = 1) {
	const browser = await chromium.launch({ channel: "chrome", headless: !process.env.SHOW, args: [`--force-device-scale-factor=${deviceScaleFactor}`, "--disable-site-isolation-trials", "--disable-features=IsolateSandboxedIframes,IsolateOrigins,site-per-process"] });
	const page = await browser.newPage({ viewport: { width: 1120, height: 630 }, deviceScaleFactor });
	page.setDefaultTimeout(12_000);
	const home = `${new URL(link).origin}/?app=pi.coding.app`;
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	const text = (words: string) => page.getByText(words, { exact: true }).last();
	await page.goto(link);
	await page.waitForURL((url) => !url.pathname.includes("sign-in"));

	return {
		browser, page, button, text,
		async makeComputer() {
			await page.goto(home);
			await button("Settings").click();
			await button("New here").click();
			await text("Machines").click();
			await text("Rivet computer").click();
			await button("Make").click();
			await page.waitForURL(/\/t\//);
		},
		/** Opens an empty chat that works on the computer. Its first message creates it. */
		async newChat() {
			await page.goto(home);
			await page.getByText("without a project").first().click();
			await page.getByText("Choose a folder").click();
			await text("Rivet computer").click();
			await page.getByText("/home/agentos").last().click({ timeout: 60_000 }); // the first time, Rivet starts
			await page.getByText("Work in").waitFor();
		},
		/** Picks the model of the open, still empty chat. */
		async chooseModel(name: string) {
			if (await page.locator("button", { hasText: name }).last().isVisible()) return;
			await page.locator("button", { hasText: "(OpenAI)" }).last().click();
			await page.keyboard.type(name);
			await page.getByRole("option", { name }).or(text(name)).first().click();
			await page.locator("button", { hasText: name }).last().waitFor();
		},
		async type(message: string, delay = 0) {
			await page.getByRole("textbox").last().click();
			await page.keyboard.type(message, { delay });
		},
		send: () => page.keyboard.press("Enter"),
		/** What the chat says about the computer: awake, asleep, starting… */
		state: () => page.locator("[data-rivet-chat-state]").getAttribute("data-rivet-chat-state"),
		/** The page inside the open HTML file. */
		file: page.frameLocator("iframe"),
	};
}
