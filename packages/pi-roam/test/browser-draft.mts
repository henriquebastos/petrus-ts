import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { Browser, OpenedPage } from "@earendil-works/pi-roam/v1/testing";
import { DESKTOP, openPage, owner, TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { draft } from "./browser-review.mts";

type Point = { readonly x: number; readonly y: number };
function packedPlugin(): string {
	const plugin = process.env.PETRUS_PLUGIN;
	assert.ok(plugin);
	return plugin;
}

const composer = "[data-coding-session] [data-message]";
export const pane = 'document.querySelector("[data-petrus-pane]")';
export const shadow = `${pane}?.shadowRoot`;
export const visible = "?.checkVisibility({visibilityProperty: true, opacityProperty: true})";

/** Give the browser a selector inside the pane's shadow root. */
export function element(selector: string): string {
	return `${shadow}?.querySelector(${JSON.stringify(selector)})`;
}

/** Send one message and wait for the scripted reply. */
export async function chat(browser: Browser, prompt: string, answer: string): Promise<void> {
	await browser.wait(`document.querySelector(${JSON.stringify(composer)})${visible}`);
	await browser.type(composer, prompt);
	await browser.click("[data-coding-session] [data-composer-send]");
	await browser.wait(`document.body.innerText.includes(${JSON.stringify(answer)})`);
}

/** Open the packed viewer beside chat. */
export async function openPane(browser: Browser): Promise<void> {
	await browser.click("[data-coding-add]");
	await browser.click('[data-coding-add-item="henriquebastos.petrus.net"]');
	await browser.wait(`${element(".viewer")}${visible} || ${element('[role="alert"]')}${visible}`);
	assert.equal(await browser.evaluate(`${element('[role="alert"]')}?.textContent ?? null`), null);
	assert.notEqual(await browser.evaluate(`getComputedStyle(${element(".petrus")}).getPropertyValue("--base")`), "");
	assert.equal(
		await browser.evaluate(
			`document.querySelector(${JSON.stringify(composer)}).closest('[data-pane-body]').getBoundingClientRect().right <= ${pane}.getBoundingClientRect().left`,
		),
		true,
	);
}

/** Find the visible click point inside the shadow root, beyond Browser.click's document selectors. */
export async function center(browser: Browser, target: string): Promise<Point> {
	await browser.wait(`${target}${visible}`);
	return browser.evaluate<Point>(`(() => {
		const control = ${target};
		control.scrollIntoView({block: 'center', behavior: 'instant'});
		const box = control.getBoundingClientRect();
		const x = box.x + box.width / 2, y = box.y + box.height / 2;
		const hit = ${shadow}.elementFromPoint(x, y);
		if (!control.contains(hit)) throw Error('Covered element: ' + control.outerHTML + ' under ' + hit?.className);
		return {x, y};
	})()`);
}

/** Click the viewer control with this label. */
export async function press(browser: Browser, selector: string, label: string): Promise<void> {
	const target = `Array.from(${shadow}.querySelectorAll(${JSON.stringify(selector)}))
		.find(node => (node.ariaLabel ?? node.firstChild.textContent) === ${JSON.stringify(label)})`;
	await click(browser, target);
}

/** Send mouse input at the center of a visible control. */
export async function click(browser: Browser, target: string): Promise<void> {
	const point = await center(browser, target);
	for (const type of ["mousePressed", "mouseReleased"]) {
		await browser.call("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
	}
}

/** Start a temporary Pi server with the packed plugin and the scripted provider. */
export function petrusPage(ownServer: string): Promise<OpenedPage> {
	return openPage(
		{
			plugins: [packedPlugin(), TEST_MODEL_PROVIDER],
			as: owner,
			viewport: DESKTOP,
			ownServer,
		},
		ctx,
	);
}

/** Start the packed guide and leave its human decision open. */
export async function openDraft(page: OpenedPage): Promise<void> {
	const guide = readFileSync(join(packedPlugin(), "README.md"), "utf8").split("```js\n")[1]?.split("```")[0];
	assert.ok(guide);
	const { browser } = page;
	const job = await draft(page.server, page.as, guide);
	await page.open(job.path);
	await chat(browser, "Start a draft review. Wait for me to approve it or request changes.", "Open Petrus to decide.");
	await openPane(browser);
	await press(browser, '[role="tab"]', "Pending");
	await browser.wait(`${shadow}?.querySelectorAll('.choice-form button:enabled').length===2`);
	// A person can resize the window after the automated steps.
	await browser.call("Emulation.clearDeviceMetricsOverride");
	await browser.evaluate(`${element(".choice-form")}.scrollIntoView({block:'nearest', behavior:'instant'});true`);
}
