import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXECUTION_VERSION } from "../worker/execution-version.ts";
import { call } from "./session.mts";
import { petrus } from "../plugin.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { hotSwapProbe, testHarness, testServer, TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const plugin = process.env.PETRUS_PLUGIN;
assert.ok(plugin);

void test("the packed worker reports its execution capabilities without starting a net", async () => {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			h.respond([
				() =>
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: "return await tools.petrus__capabilities({})" })],
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("done"),
			]);
			const opened = await h.harness(ctx);
			const id = await opened.submit(
				undefined,
				{
					text: "List capabilities",
					author: { kind: "plugin", plugin: petrus.name, name: "test" },
					requestId: "capabilities",
				},
				ctx,
			);
			const submission = await opened.durable.submission(id, ctx);
			assert.ok(submission);
			const result = await submission.wait(ctx);
			assert.equal(result.status, "done");
			const answer = h.results().at(-1);
			assert.ok(answer);
			assert.equal(answer.isError, false, answer.text);
			assert.match(answer.text, /"autonomous":false/);
			assert.ok(answer.text.includes(`"executionVersion":${String(EXECUTION_VERSION)}`));
			assert.match(answer.text, /"drivers":\["agent","delay","human","repository","script"\]/);
			assert.deepEqual(h.errors, []);
		} finally {
			await h.close(ctx);
		}
		assert.deepEqual(server.errors, []);
	} finally {
		await server.close(ctx);
	}
});

void test("releases retired packed facets on a real page, server and worker", async () => {
	const report = await hotSwapProbe({ lane: "idle", plugins: [plugin], applies: 2 }, ctx);
	assert.deepEqual([...report.retained, ...report.applyFailures], [], report.text);
});

void test("the packed guide starts a draft and waits for a person", async () => {
	const code = readFileSync(join(plugin, "README.md"), "utf8").split("```js\n")[1]?.split("```")[0];
	assert.ok(code);
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			assert.match(await call(h, code), /"repeated":false/);
			const result = await call(
				h,
				`const [{run}]=await tools.petrus__list({});const {pending,used}=await tools.petrus__inspect({run});return [pending[0].operationId,used]`,
			);
			assert.match(result, /\["review\/1",1\]/);
			assert.deepEqual(h.errors, []);
		} finally {
			await h.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
