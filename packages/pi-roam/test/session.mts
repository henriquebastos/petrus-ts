import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { TestHarness } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

/** Ask the scripted model for one Code Mode call. */
export async function call(h: TestHarness, code: string): Promise<string> {
	h.respond([
		() => fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage("done"),
	]);
	assert.equal((await h.ask("Use Petrus", ctx)).status, "done");
	const answer = h.results().at(-1);
	assert.ok(answer);
	assert.equal(answer.isError, false, answer.text);
	return answer.text;
}
