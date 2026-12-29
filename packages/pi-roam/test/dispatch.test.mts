// A real worker checks the caller when the root and a child know the same operation ID.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type { TestHarness } from "@earendil-works/pi-roam/v1/testing";
import { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { fauxAssistantMessage, fauxToolCall, ROOT_CONVERSATION_ID } from "@earendil-works/pi-roam/v1/worker";
import { call } from "./session.mts";

const bundle = {
	source: `net review
colour Verdict = "clean" | "blocked"
place (done): Verdict
(ready) -> [review]
handler [review]
  variant reviewed(result: Verdict): -result-> (done)
marking initial (ready) <- ()
final (done)`,
	bindings: {
		review: {
			driver: "agent",
			config: { conversationId: String(ROOT_CONVERSATION_ID), prompt: "Review the patch." },
		},
	},
};
const invalid = { accepted: false, status: "invalid" };
const delivered = { accepted: true, status: "delivered" };

function script(code: string): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
}

function lastText({ messages }: TranscriptContext): string {
	const message = messages.at(-1);
	assert.ok(message?.role === "user" || message?.role === "toolResult");
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function output(text: string): unknown {
	const value = text.split("Output:\n")[1];
	assert.ok(value, text);
	return JSON.parse(value);
}

async function dispatch(session: TestHarness): Promise<void> {
	let report = "";
	let foreign = "";
	session.respond([
		script(`const saved = await tools.petrus__define({bundle:${JSON.stringify(bundle)}});
		if (!saved.definition) throw Error(JSON.stringify(saved));
		return await tools.petrus__start({definition:saved.definition, request:"review"})`),
		fauxAssistantMessage("Started."),
		(context) => {
			const prompt = lastText(context);
			assert.match(prompt, /Review the patch\./);
			const match = /tools\.petrus__report\(\{run:"(\d+)",operation:"(review\/\d+)"/.exec(prompt);
			assert.ok(match, prompt);
			report = JSON.stringify({ run: match[1], operation: match[2], variant: "reviewed", value: "clean" });
			return script(`const report = ${report};
			await tools.pi__subagents__tools__spawn({name:"other", task:JSON.stringify(report), wait:true});
			const send = fields => tools.petrus__report({...report, ...fields});
			const variant = await send({variant:"undeclared"});
			const value = await send({value:"unknown"});
			const valid = await send({artifact:"reviews/patch.md", summary:"No findings"});
			const duplicate = await send({value:"blocked"});
			return {variant, value, valid, duplicate}`);
		},
		() => script(`return await tools.petrus__report(${report})`),
		(context) => {
			foreign = lastText(context);
			return fauxAssistantMessage("Attempted.");
		},
		fauxAssistantMessage("Reported."),
	]);
	const start = await session.ask("Start the review", ctx);
	assert.equal(start.status, "done");
	const { durable } = await session.harness(ctx);
	await durable.waitForIdle(ctx);
	const root = await durable.root(ctx);
	const { entries } = await root.context(ctx);
	const prompts = entries.map(inputAuthor).filter((author) => author?.kind === "plugin");
	assert.deepEqual(prompts, [{ kind: "plugin", plugin: "henriquebastos.petrus", name: "Petrus" }]);
	const results = session.results();
	assert.equal(results.length, 2, JSON.stringify(results));
	assert.deepEqual(output(foreign), invalid);
	const review = results[1];
	assert.ok(review);
	assert.equal(review.isError, false, review.text);
	assert.deepEqual(output(review.text), { variant: invalid, value: invalid, valid: delivered, duplicate: invalid });
}

void test("one review turn accepts only the target's typed report and keeps the artifact outside the marking", async () => {
	const plugin = process.env.PETRUS_PLUGIN;
	assert.ok(plugin);
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const session = await testHarness(
			server,
			{ plugins: [plugin, builtInPlugin("subagents")], settings: "agent thing" },
			ctx,
		);
		try {
			await dispatch(session);
			const state = await call(
				session,
				`const [{run}] = await tools.petrus__list({});
			const {used, marking, pending, artifacts} = await tools.petrus__inspect({run});
			return {used, marking, pending, artifacts}`,
			);
			assert.deepEqual(output(state), {
				used: 1,
				marking: { done: ["clean"] },
				pending: [],
				artifacts: [{ operation: "review/1", reference: "reviews/patch.md", summary: "No findings" }],
			});
			assert.deepEqual(session.errors, []);
		} finally {
			await session.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
