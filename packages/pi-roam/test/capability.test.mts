// A real session distinguishes a model call from a tool call. Only the model responses are scripted.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { after, test } from "node:test";
import type { KindName } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { CodemodeKind } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import type { TestHarness, ToolResultText } from "@earendil-works/pi-roam/v1/testing";
import {
	builtInPlugin,
	ids,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CodingToolsKind } from "@earendil-works/pi-roam/v1/tools";
import type { FauxResponseStep, JsonObject } from "@earendil-works/pi-roam/v1/worker";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { inspect } from "./control/probe/native.ts";
import { MidCall } from "./control/probe/policy.ts";

const control = resolve(import.meta.dirname, "control/probe");
const server = await testServer({ plugins: [control, TEST_MODEL_PROVIDER] }, context);
after(() => server.close(context));

async function withSession(check: (session: TestHarness) => Promise<void>): Promise<void> {
	const device = await server.host.root(
		async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value,
		context,
	);
	const session = await testHarness(
		server,
		{
			plugins: [control, builtInPlugin("tools"), builtInPlugin("environments"), builtInPlugin("subagents")],
			settings: "agent thing",
			location: { machine: ids.thing(device, Machine), folder: ids.folder(server.home) },
		},
		context,
	);
	try {
		await check(session);
	} finally {
		await session.close(context);
	}
	assert.deepEqual(session.errors, []);
	assert.deepEqual(server.errors, []);
}

async function ask(session: TestHarness, tool: string, args: JsonObject, child = false): Promise<ToolResultText> {
	const requests: string[] = [];
	const step: FauxResponseStep = (_, options) => {
		assert.ok(options?.sessionId);
		requests.push(options.sessionId);
		if (requests.length === 1) return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
		return fauxAssistantMessage(options.sessionId === requests[0] ? "done" : "child answer");
	};
	session.respond([step, step, step]);
	const prior = session.results().length;
	assert.equal((await session.ask(`Call ${tool}`, context)).status, "done");
	await (await session.harness(context)).durable.waitForIdle(context);
	assert.deepEqual(
		requests.map((id) => (id === requests[0] ? "main" : "child")),
		child ? ["main", "child", "main"] : ["main", "main"],
	);
	const results = session.results();
	assert.equal(results.length, prior + 1);
	const result = results.at(-1);
	assert.ok(result);
	assert.equal(result.tool, tool);
	return result;
}

function unavailable(tool: string): string {
	return JSON.stringify({
		isError: true,
		diagnostics: [{ severity: "error", code: "tool_unavailable", message: `Tool ${tool} is not available` }],
	});
}

async function override(session: TestHarness, kind: KindName, input: JsonObject): Promise<void> {
	const store = await thingsStore(server.host, context);
	const thing = await store.make(
		{
			kind,
			input,
			workspace: session.workspace,
			name: "Override",
			by: { kind: "plugin", plugin: ids.plugin("local.control") },
		},
		context,
	);
	await session.held(thing, (held) => held.ref.state.value.kind === "live", context);
}

void test("Only the model can call built-in Code Mode, even when a script calls the plugin", () =>
	withSession(async (session) => {
		const nested = await ask(session, "control__invoke", { target: "codemode" });
		assert.equal(nested.isError, false);
		assert.equal(nested.text, unavailable("codemode"));
		const root = await (await session.harness(context)).durable.root(context);
		const agent = await root.agent(context);
		assert.deepEqual(agent.tools.find((tool) => tool.name === "codemode")?.callers, ["model"]);
		assert.equal(
			agent.callable.some((tool) => tool.name === "codemode"),
			false,
		);
		const direct = await ask(session, "codemode", { code: "return await tools.control__echo({})" });
		assert.equal(direct.isError, false);
		assert.match(direct.text, /Output:\necho from tools$/);
		const indirect = await ask(session, "codemode", {
			code: 'return await tools.control__invoke({target: "codemode"})',
		});
		assert.equal(indirect.isError, false);
		assert.equal(indirect.text.split("Output:\n")[1], unavailable("codemode"));
	}));

void test("Nested Bash calls obey hooks and stop writing in the session folder when Bash is disabled", () =>
	withSession(async (session) => {
		const marker = resolve(server.home, "marker");
		const allowed = await ask(session, "control__invoke", { target: "bash" });
		assert.equal(
			allowed.text,
			JSON.stringify({
				isError: false,
				diagnostics: [],
				value: { output: "written", truncated: false, exitCode: 0 },
			}),
		);
		assert.equal(readFileSync(marker, "utf8"), "written");
		rmSync(marker);
		const blocked = await ask(session, "control__invoke", { target: "blocked" });
		assert.equal(
			blocked.text,
			JSON.stringify({
				isError: true,
				diagnostics: [{ severity: "error", code: "blocked", message: "Tool call blocked: denied by control" }],
			}),
		);
		assert.equal(existsSync(marker), false);
		await override(session, CodingToolsKind.name, { disabled: ["bash"] });
		const disabled = await ask(session, "control__invoke", { target: "bash" });
		assert.equal(disabled.text, unavailable("bash"));
		const script = await ask(session, "codemode", {
			code: 'return await tools.bash({command: "printf written > marker"})',
		});
		assert.equal(script.isError, true);
		assert.match(script.text, /tools\.bash does not exist/);
		assert.equal(existsSync(marker), false);
	}));

void test("Disabling subagents prevents a nested spawn from making a child request", () =>
	withSession(async (session) => {
		const allowed = await ask(session, "control__invoke", { target: "spawn" }, true);
		assert.equal(allowed.text, JSON.stringify({ isError: false, diagnostics: [], value: { text: "child answer" } }));
		await override(session, SubagentToolsKind.name, { enabled: false });
		const disabled = await ask(session, "control__invoke", { target: "spawn" });
		assert.equal(disabled.text, unavailable("pi__subagents__tools__spawn"));
	}));

void test("Disabling Code Mode also denies the model a script call", () =>
	withSession(async (session) => {
		const args = { code: "return await tools.control__echo({})" };
		assert.equal((await ask(session, "codemode", args)).isError, false);
		await override(session, CodemodeKind.name, { enabled: false });
		const disabled = await ask(session, "codemode", args);
		assert.equal(disabled.isError, true);
		assert.match(disabled.text, /Tool codemode is not available/);
	}));

async function unattended(session: TestHarness, action: "sandbox" | "previous"): Promise<unknown> {
	const opened = await session.harness(context);
	await opened.ready(context);
	const { durable } = opened;
	const root = await durable.root(context);
	const agent = await root.agent(context);
	assert.ok(agent.callable.some((tool) => tool.name === "bash"));
	assert.ok(agent.callable.some((tool) => tool.name === "control__echo"));
	let requests = 0;
	session.respond([
		() => {
			requests++;
			return fauxAssistantMessage("stop");
		},
	]);
	const run = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
	const id = await run.commit(
		(tx) => tx.createTask(inspect, action, { ownership: { kind: "conversation" } }),
		context,
	);
	durable.resume();
	const task = await durable.waitForTask(id, context);
	await durable.waitForIdle(context);
	assert.equal(requests, 0);
	assert.equal(task.state.outcome.status, "completed");
	return task.state.outcome.result;
}

void test("A standalone sandbox gets only its injected tool and makes no model request", () =>
	withSession(async (session) => {
		assert.deepEqual(await unattended(session, "sandbox"), {
			tools: ["identity"],
			value: "injected",
			bash: false,
			echo: false,
		});
		const { durable } = await session.harness(context);
		assert.deepEqual((await durable.usage(context)).models, {});
	}));

void test("A Durable task cannot reuse executeTool after the initiating turn ends", () =>
	withSession(async (session) => {
		const live = await ask(session, "control__capture", {});
		assert.equal(live.text, JSON.stringify("echo from tools"));
		const afterTurn = await unattended(session, "previous");
		assert.ok(typeof afterTurn === "string");
		assert.match(afterTurn, /^Tool call .+ has settled$/);
	}));

void test("Disabling Code Mode mid-call changes the conversation agent but not the invocation snapshot, while Bash stays callable", () =>
	withSession(async (session) => {
		const pause = (await session.host.registry(MidCall, context)).value;
		const response = ask(session, "control__policy", {});
		try {
			assert.equal(await Promise.race([pause.started, response]), undefined);
			await override(session, CodemodeKind.name, { enabled: false });
		} finally {
			pause.resume();
		}
		const result = await response;
		assert.equal(result.isError, false, result.text);
		assert.equal(
			result.text,
			JSON.stringify({
				before: { codemode: true, bash: true },
				invocation: { codemode: true, bash: true },
				conversation: { codemode: false, bash: true },
			}),
		);
	}));
