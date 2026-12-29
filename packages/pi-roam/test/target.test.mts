// Both agents report the same result while the subagent's prompt is open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { conversationId, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type { TestHarness } from "@earendil-works/pi-roam/v1/testing";
import { builtInPlugin, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import type { AssistantMessage, FauxResponseStep, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { call } from "./session.mts";

const source = `net inspection
colour Findings = 0 | 1
place (findings): Findings
(patch) -> [inspect]
handler [inspect]
  variant counted(total: Findings): -total-> (findings)
marking initial (patch) <- ()
final (findings)`;

function script(code: string): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });
}

async function prepare(session: TestHarness, context: "fresh" | "fork"): Promise<ConversationKey> {
	// Pi forks from before the current turn. On the first turn it would create a fresh conversation.
	session.respond([fauxAssistantMessage("Noted")]);
	assert.equal((await session.ask("Inspect the patch for regressions", ctx)).status, "done");
	session.respond([
		script(
			`return await tools.pi__subagents__tools__spawn({name:"inspector", task:"Confirm availability", context:"${context}", wait:true})`,
		),
		fauxAssistantMessage("Available"),
		fauxAssistantMessage("Ready"),
	]);
	assert.equal((await session.ask("Prepare the inspector", ctx)).status, "done");
	const result = session.results().at(-1);
	assert.ok(result);
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /Available/);
	const { objects } = await session.harness(ctx);
	assert.ok(objects);
	const { rows } = await until(objects.agent.subagents, (state) => state.rows.length > 0, ctx);
	const target = rows.find((row) => row.name === "inspector");
	assert.ok(target);
	assert.equal(target.forked, context === "fork");
	return target.conversation;
}

function start(): AssistantMessage {
	return script(`const {agents} = await tools.pi__subagents__tools__list({});
	const {conversation} = agents.find(agent => agent.name === "inspector");
	const config = {conversationId:conversation, prompt:"Count the findings."};
	const bundle = {source:${JSON.stringify(source)}, bindings:{inspect:{driver:"agent",config}}};
	const saved = await tools.petrus__define({bundle});
	if (!saved.definition) throw Error(JSON.stringify(saved));
	return await tools.petrus__start({definition:saved.definition, request:"inspect"})`);
}

function report({ messages }: TranscriptContext): { readonly requestId: string; readonly code: string } {
	const input = messages.at(-1);
	assert.ok(input?.role === "user");
	const text =
		typeof input.content === "string"
			? input.content
			: input.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	assert.match(text, /Count the findings\./);
	const ids = /run:"(\d+)",operation:"(inspect\/\d+)"/.exec(text);
	assert.ok(ids, text);
	const result = { run: ids[1], operation: ids[2], variant: "counted", value: 1 };
	assert.ok(result.run && result.operation);
	return {
		requestId: `henriquebastos.petrus:${result.run}:${result.operation}`,
		code: `return await tools.petrus__report(${JSON.stringify(result)})`,
	};
}

async function inspect(session: TestHarness, target: ConversationKey): Promise<void> {
	const { durable } = await session.harness(ctx);
	const placed = Promise.withResolvers<TranscriptContext>();
	const reply = Promise.withResolvers<AssistantMessage>();
	// Either the root sees the start result first or the inspector gets its prompt first.
	const next: FauxResponseStep = (context) => {
		if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("Started");
		placed.resolve(context);
		return reply.promise;
	};
	session.respond([start(), next, next]);
	try {
		assert.equal((await session.ask("Run the inspection", ctx)).status, "done");
		const result = session.results().at(-1);
		assert.ok(result);
		assert.equal(result.isError, false, result.text);
		const prompt = await Promise.race([placed.promise, durable.waitForIdle(ctx)]);
		assert.ok(prompt, result.text);
		const { requestId, code } = report(prompt);
		const placedPrompt = await durable.commit((tx) => tx.submissionByRequest(conversationId(target), requestId), ctx);
		assert.equal(placedPrompt?.status, "placed");
		const submission = await durable.submission(placedPrompt.id, ctx);
		assert.ok(submission);
		const denied = await call(session, code);
		assert.match(denied, /\{"accepted":false,"status":"invalid"\}$/);
		session.respond([fauxAssistantMessage("Reported")]);
		reply.resolve(script(code));
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done", JSON.stringify(settled));
		await durable.waitForIdle(ctx);
	} finally {
		reply.resolve(fauxAssistantMessage("Stopped"));
	}
}

async function checkTranscript(session: TestHarness, target: ConversationKey): Promise<void> {
	const { durable } = await session.harness(ctx);
	const inspector = await durable.conversation(conversationId(target), ctx);
	assert.ok(inspector);
	const { entries, messages } = await inspector.context(ctx);
	const prompts = entries.map(inputAuthor).filter((author) => author?.kind === "plugin");
	assert.deepEqual(prompts, [{ kind: "plugin", plugin: "henriquebastos.petrus", name: "Petrus" }]);
	const result = messages.findLast((message) => message.role === "toolResult");
	assert.ok(result);
	const output = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	assert.equal(result.isError, false, output);
	assert.match(output, /\{"accepted":true,"status":"delivered"\}$/);
}

async function checkTarget(context: "fresh" | "fork"): Promise<void> {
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
			const target = await prepare(session, context);
			await inspect(session, target);
			await checkTranscript(session, target);
			const state = await call(
				session,
				`const [{run}] = await tools.petrus__list({});
			const {used, marking, pending} = await tools.petrus__inspect({run});
			return [used, marking, pending]`,
			);
			assert.match(state, /\[1,\{"findings":\[1\]\},\[\]\]$/);
			assert.deepEqual(session.errors, []);
		} finally {
			await session.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
}

void test("the pinned subagent reports a typed result that the root cannot report on its behalf", () =>
	checkTarget("fresh"));
void test("a forked subagent can report its own result but the root cannot", () => checkTarget("fork"));
