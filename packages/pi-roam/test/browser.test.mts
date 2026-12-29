// Only a full page can drive the chat and the packed side pane across a session worker restart.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { Browser, OpenedPage } from "@earendil-works/pi-roam/v1/testing";
import { ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import {
	center,
	chat,
	click,
	element,
	openDraft,
	openPane,
	pane,
	petrusPage,
	press,
	shadow,
	visible,
} from "./browser-draft.mts";
import { review } from "./browser-review.mts";

type Review = Awaited<ReturnType<typeof review>>;
const starts = ".summary strong + span";
const release = ".choice-form .action-primary";

function text(browser: Browser, selector: string): Promise<string> {
	return browser.evaluate(`${element(selector)}.textContent`);
}

async function capture(browser: Browser, name: string): Promise<void> {
	const dir = process.env.PI_ROAM_SHOTS;
	if (dir) await browser.screenshot(join(dir, `review-${name}.png`));
}

async function closePane(browser: Browser): Promise<void> {
	await browser.click('[data-pane-close="side:henriquebastos.petrus.net"]');
	await browser.wait(`!${pane}`);
}

async function grant(browser: Browser, base: string): Promise<void> {
	await browser.wait(`${element(".scripts button")}${visible}`);
	assert.equal(await text(browser, starts), "1 / 3 starts");
	assert.equal(await browser.evaluate(`${element('.step-section[role="group"]')}.ariaLabel`), "Firing inspect/1");
	assert.equal(await text(browser, ".scripts code"), ROOT_CONVERSATION);
	const binding = '.scripts [aria-label="Operation inspect/1"] code.binding';
	await center(browser, element(binding));
	assert.equal(await text(browser, binding), JSON.stringify({ base }));
	assert.match(await text(browser, ".scripts pre"), /git rev-parse HEAD/);
	await capture(browser, "grant");
	await press(browser, ".scripts button", "Grant");
	await browser.wait(`${element(".scripts strong")}?.textContent === 'inspect · granted'`);
}

async function decision(browser: Browser, head: string): Promise<void> {
	await press(browser, '[role="tab"]', "Pending");
	await browser.wait(`${element(release)}${visible}`);
	assert.equal(await text(browser, starts), "2 / 3 starts");
	assert.equal(await browser.evaluate(`${element('.step-section[role="group"]')}.ariaLabel`), "Firing approve/2");
	assert.equal(await text(browser, '[aria-label="Frame binding"] summary'), JSON.stringify({ revision: head }));
	assert.equal(await text(browser, ".pending-header .focus-name"), "approve");
	assert.equal(await text(browser, ".pending-prompt"), "Release this revision?");
}

async function history(browser: Browser): Promise<void> {
	await press(browser, ".step-button:enabled", "Previous frame");
	await browser.wait(`${element('.chip[data-kind="behind"]')}${visible}`);
	assert.equal(await text(browser, ".chip"), "BEHIND 1");
	assert.equal(await browser.evaluate(`${element(".action-button")} === null`), true);
	await press(browser, ".go-live", "Go live");
	await browser.wait(`${element(release)}${visible}`);
}

async function restart(page: OpenedPage, { session, path, head }: Review): Promise<void> {
	const runtime = (await page.server.host.registry(ServerRuntime, ctx)).value;
	const before = runtime.currentWorker(session);
	assert.ok(before);
	const runner = await runtime.runner(ctx);
	assert.ok(runner);
	await closePane(page.browser);
	await page.browser.leave();
	await runner.stop(session);
	await page.open(path);
	await openPane(page.browser);
	await decision(page.browser, head);
	assert.ok(runtime.currentWorker(session));
	assert.notEqual(runtime.currentWorker(session), before);
}

async function finished(browser: Browser, expected: object, budget: string): Promise<void> {
	await press(browser, '[role="tab"]', "Node");
	await press(browser, ".provenance summary", "About this recording");
	const marking = '[aria-labelledby="committed-marking"] pre';
	await center(browser, element(marking));
	assert.equal(await browser.evaluate(`${element("#committed-in-flight")} === null`), true);
	assert.equal(await text(browser, marking), JSON.stringify(expected, null, 2));
	assert.equal(await text(browser, starts), budget);
}

async function run(page: OpenedPage): Promise<void> {
	const { browser } = page;
	const job = await review(page.server, page.as);
	const count = join(job.folder, "count");
	await page.open(job.path);
	await chat(browser, "Define the review net and play. Start the inspection.", "Open Petrus to grant access.");
	assert.deepEqual(page.server.errors, []);
	await openPane(browser);
	await grant(browser, job.base);
	assert.equal(existsSync(count), false);
	await chat(browser, "Run the granted inspection.", "Check the decision in Petrus.");
	await decision(browser, job.head);
	await history(browser);
	await restart(page, job);
	await capture(browser, "pending");
	await press(browser, release, "release: Release");
	await browser.wait(`${element('.step-kind[data-kind="complete"]')}${visible}`);
	assert.equal(await text(browser, ".tab-panel"), "No pending operations.");
	await finished(browser, { done: [job.head] }, "2 / 3 starts");
	await closePane(browser);
	await openPane(browser);
	await finished(browser, { done: [job.head] }, "2 / 3 starts");
	await capture(browser, "done");
	assert.equal(readFileSync(count, "utf8"), "inspected\n");
	await browser.leave();
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(page.server.errors, []);
}

async function openPetrus(t: TestContext): Promise<OpenedPage> {
	const page = await petrusPage(t.name);
	t.after(async () => {
		try {
			if (!t.passed) {
				console.error(
					page.server.errors,
					page.browser.console,
					await page.browser.evaluate(`[document.body.innerText, ${shadow}?.textContent]`),
				);
				await capture(page.browser, "error");
			}
		} finally {
			await page.close(ctx);
		}
	});
	return page;
}
void test("chat inspects Git HEAD once and the pane releases one revision after a worker restart", async (t) => {
	await run(await openPetrus(t));
});

async function labels(browser: Browser): Promise<void> {
	const outside = await browser.evaluate(`(()=>{
 const root=${shadow};const bounds=root.querySelector('.react-flow').getBoundingClientRect();
 return Array.from(root.querySelectorAll('.node-name')).filter(name=>{
 const box=name.getBoundingClientRect();return box.top<bounds.top || box.bottom>bounds.bottom || box.left<bounds.left || box.right>bounds.right;
 }).map(name=>name.textContent);
 })()`);
	assert.deepEqual(outside, [], "Fit the full text of every place and transition in the embedded canvas");
}

void test("the demo shows both draft choices and records one approval", async (t) => {
	const page = await openPetrus(t);
	const { browser } = page;
	await openDraft(page);
	await browser.wait(`${element(release)}${visible}`);
	assert.match(await browser.evaluate<string>("document.body.innerText"), /Petrus draft demo/);
	assert.equal(await text(browser, ".pending-prompt"), "Approve this draft?");
	assert.deepEqual(
		await browser.evaluate(`Array.from(${shadow}.querySelectorAll('.choice-form button:enabled')).filter(button => {
			const box = button.getBoundingClientRect();
			return button.contains(${shadow}.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
		}).map(button => button.textContent)`),
		["approve", "revise"],
	);
	await press(browser, release, "approve");
	await browser.wait(`${element('.step-kind[data-kind="complete"]')}${visible}`);
	await finished(browser, { approved: [null] }, "1 / 1 starts");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(page.server.errors, []);
});

void test("the draft keeps all four names visible after reopening and fitting the graph", async (t) => {
	const page = await openPetrus(t);
	const { browser } = page;
	await openDraft(page);
	await press(browser, release, "revise");
	await browser.wait(`${element('.step-kind[data-kind="complete"]')}${visible}`);
	await closePane(browser);
	await openPane(browser);
	await browser.wait(
		`${shadow}?.querySelectorAll('.node-name').length===4 && ${element(".react-flow__controls-fitview")}${visible}`,
	);
	await browser.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
	await capture(browser, "guide");
	await labels(browser);
	await click(browser, element(".react-flow__controls-fitview"));
	await browser.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
	await labels(browser);
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(page.server.errors, []);
});
