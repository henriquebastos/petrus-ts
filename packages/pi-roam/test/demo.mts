import { setTimeout as pause } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { OpenedPage } from "@earendil-works/pi-roam/v1/testing";
import { openDraft, petrusPage } from "./browser-draft.mts";

function closedByPerson(error: unknown): void {
	if (!(error instanceof Error && error.message.includes("DevTools socket closed"))) throw error;
}

async function present(page: OpenedPage): Promise<void> {
	await openDraft(page);
	console.log("Choose approve or revise in Petrus. The chat uses scripted replies.");
	console.log("Close the demo tab or press Ctrl+C to stop. The demo stops after 30 minutes.");
	// The page socket closes with the tab. A browser-wide check would also count the blank startup window.
	for (;;) {
		await pause(1000, undefined, { ref: false });
		await page.browser.call("Page.getLayoutMetrics");
	}
}

const stop = Promise.withResolvers<NodeJS.Signals>();
process.once("SIGINT", stop.resolve);
process.once("SIGTERM", stop.resolve);
const page = await petrusPage("Interactive Petrus draft demo");
try {
	const limit = pause(30 * 60 * 1000, undefined, { ref: false });
	await Promise.race([present(page), stop.promise, limit]).catch(closedByPerson);
} finally {
	await page.close(ctx).catch(closedByPerson);
}
