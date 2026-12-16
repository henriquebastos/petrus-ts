import { externalConversationId, operationId } from "@petrus/drivers";
import type { AgentDispatchRequest } from "@petrus/drivers";
import { asConversationId } from "@petrus/host";
import { transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import type { AntigravityEnvironment } from "../src/index.ts";
import {
	createAntigravityAgentPort,
	createConversationService,
	parseConversationId,
	readAntigravityEnvironment,
	withSettleInstructions,
} from "../src/index.ts";
import { fakeCommandRunner, fakeLanguageServer } from "./helpers.ts";

const signal = new AbortController().signal;
const csrfToken = "csrf-secret-token-1234";

const withServer: AntigravityEnvironment = readAntigravityEnvironment({
	ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
	ANTIGRAVITY_CSRF_TOKEN: csrfToken,
	ANTIGRAVITY_PROJECT_ID: "project-7",
});
const cliOnly: AntigravityEnvironment = readAntigravityEnvironment({ ANTIGRAVITY_PROJECT_ID: "project-7" });

function request(overrides: Partial<AgentDispatchRequest> = {}): AgentDispatchRequest {
	return {
		instanceId: asConversationId(3),
		operationId: operationId("op-42"),
		transition: transitionId("review"),
		binding: {},
		prompt: "Review commit abc123",
		allowedVariants: ["ok", "err"],
		...overrides,
	};
}

describe("AntigravityAgentPort over the language server", () => {
	test("creates a tagged conversation in the project with the model, title and settle instructions", async () => {
		const server = fakeLanguageServer({ csrfToken });
		const commands = fakeCommandRunner();
		const port = createAntigravityAgentPort({
			environment: withServer,
			fetch: server.fetch,
			runCommand: commands.run,
			model: "pro",
		});

		const handle = await port.spawn(request(), signal);

		expect(port.mode).toBe("language-server");
		expect(handle).toStrictEqual({ conversationId: externalConversationId("conv-1") });
		expect(commands.calls).toHaveLength(0);
		const created = server.conversations[0];
		expect(created).toBeDefined();
		if (created !== undefined) {
			expect(created.tags).toStrictEqual(["petrus:op:op-42", "petrus:instance:3"]);
			expect(created.projectId).toBe("project-7");
			expect(created.model).toBe("pro");
			expect(created.title).toBe("[petrus:op:op-42] review · instance 3");
			expect(created.prompt).toContain("Review commit abc123");
			expect(created.prompt).toContain('call the MCP tool `petrus_settle` once with instanceId "3"');
			expect(created.prompt).toContain('operationId "op-42" and a variant from: "ok", "err"');
		}
		const firstRequest = server.requests[0];
		expect(firstRequest).toMatchObject({
			url: "http://127.0.0.1:5387/product.v1.ConversationService/CreateConversation",
			headers: { "connect-protocol-version": "1" },
		});
	});

	test("finds the conversation of an operation by its tags after a crash before the dispatch checkpoint", async () => {
		const server = fakeLanguageServer({ csrfToken });
		const before = createAntigravityAgentPort({
			environment: withServer,
			fetch: server.fetch,
			runCommand: fakeCommandRunner().run,
		});
		await before.spawn(request(), signal);
		// A new process after the crash: the driver asks before it spawns, and spawns nothing new.
		const after = createAntigravityAgentPort({
			environment: withServer,
			fetch: server.fetch,
			runCommand: fakeCommandRunner().run,
		});

		const found = await after.findByOperationId(asConversationId(3), operationId("op-42"), signal);
		const other = await after.findByOperationId(asConversationId(4), operationId("op-42"), signal);

		expect(found).toStrictEqual({ conversationId: externalConversationId("conv-1") });
		expect(other).toBeUndefined();
		expect(server.conversations).toHaveLength(1);
	});

	test("starts a Custom Agent with agentapi --profile and finds it again by its title", async () => {
		const server = fakeLanguageServer({ csrfToken });
		const uuid = "8f14e45f-ceea-4e7a-9f6b-1c2d3e4f5a6b";
		const commands = fakeCommandRunner([{ stdout: JSON.stringify({ conversationId: uuid }) }]);
		const port = createAntigravityAgentPort({
			environment: { ...withServer, agentapiExecutable: "/Applications/Antigravity/language_server" },
			fetch: server.fetch,
			runCommand: commands.run,
			model: "pro",
			cwd: "/repo",
		});

		const handle = await port.spawn(request({ profile: "pr-reviewer" }), signal);
		server.addTitled(uuid, "[petrus:op:op-42] review · instance 3");
		server.addTitled("other", "[petrus:op:op-42] review · instance 9");
		const found = await port.findByOperationId(asConversationId(3), operationId("op-42"), signal);

		expect(handle.conversationId).toBe(uuid);
		expect(found).toStrictEqual({ conversationId: externalConversationId(uuid) });
		const firstCall = commands.calls[0];
		expect(firstCall).toBeDefined();
		if (firstCall !== undefined) {
			expect(firstCall.command).toBe("/Applications/Antigravity/language_server");
			expect(firstCall.cwd).toBe("/repo");
			expect(firstCall.args.slice(0, 6)).toStrictEqual([
				"agentapi",
				"new-conversation",
				"--profile=pr-reviewer",
				"--title=[petrus:op:op-42] review · instance 3",
				"--model=pro",
				"--",
			]);
			expect(firstCall.args[6]).toContain("petrus_settle");
		}
	});

	test("wakes a conversation with agentapi send-message --as-user", async () => {
		const commands = fakeCommandRunner();
		const port = createAntigravityAgentPort({
			environment: cliOnly,
			fetch: fakeLanguageServer().fetch,
			runCommand: commands.run,
		});

		const handle = await port.send({ ...request(), conversationId: externalConversationId("conv-9") }, signal);

		expect(handle).toStrictEqual({ conversationId: externalConversationId("conv-9") });
		expect(commands.calls[0]?.command).toBe("agentapi");
		expect(commands.calls[0]?.args.slice(0, 4)).toStrictEqual(["send-message", "--as-user", "--", "conv-9"]);
		expect(commands.calls[0]?.args[4]).toContain("Review commit abc123");
	});
});

describe("AntigravityAgentPort without the language server", () => {
	test("falls back to agentapi new-conversation and relies on petrus_settle idempotency", async () => {
		const server = fakeLanguageServer();
		const commands = fakeCommandRunner([{ stdout: "started 0c5e7f2a-1b2c-4d3e-8f9a-0b1c2d3e4f5a\n" }]);
		const port = createAntigravityAgentPort({ environment: cliOnly, fetch: server.fetch, runCommand: commands.run });

		const found = await port.findByOperationId(asConversationId(3), operationId("op-42"), signal);
		const handle = await port.spawn(request(), signal);

		expect(port.mode).toBe("agentapi");
		expect(found).toBeUndefined();
		expect(server.requests).toHaveLength(0);
		expect(handle.conversationId).toBe("0c5e7f2a-1b2c-4d3e-8f9a-0b1c2d3e4f5a");
		expect(commands.calls[0]?.args.slice(0, 3)).toStrictEqual([
			"new-conversation",
			"--title=[petrus:op:op-42] review · instance 3",
			"--",
		]);
	});
});

describe("secret-safe failures", () => {
	test("never repeats the CSRF token from a failed answer, a network error or agentapi stderr", async () => {
		const leaking = createConversationService({
			address: "127.0.0.1:1",
			csrfToken,
			fetch: () => Promise.resolve({ status: 500, text: () => Promise.resolve(`bad token ${csrfToken}`) }),
		});
		const unreachable = createConversationService({
			address: "127.0.0.1:1",
			csrfToken,
			fetch: () => Promise.reject(new Error(`connect refused with ${csrfToken}`)),
		});
		const commands = fakeCommandRunner([{ exitCode: 3, stderr: `denied ${csrfToken}` }]);
		const port = createAntigravityAgentPort({
			environment: withServer,
			fetch: fakeLanguageServer().fetch,
			runCommand: commands.run,
		});

		const failures = await Promise.all([
			leaking
				.create({ title: "t", prompt: "p", tags: [], projectId: undefined, model: undefined }, signal)
				.catch(String),
			unreachable.list({ projectId: undefined, pageSize: 1 }, signal).catch(String),
			port.spawn(request({ profile: "ci-fixer" }), signal).catch(String),
		]);

		expect(failures[0]).toBe("Error: ConversationService/CreateConversation answered HTTP 500: bad token [redacted]");
		expect(failures[1]).toBe(
			"Error: ConversationService/ListConversations is unreachable: connect refused with [redacted]",
		);
		expect(failures[2]).toBe("Error: agentapi new-conversation failed (exit 3): denied [redacted]");
		for (const failure of failures) {
			expect(failure).not.toContain(csrfToken);
		}
	});

	test("rejects answers without a conversation id or with no JSON", async () => {
		const noId = createConversationService({
			address: "h",
			csrfToken,
			fetch: () => Promise.resolve({ status: 200, text: () => Promise.resolve("{}") }),
		});
		const notJson = createConversationService({
			address: "h",
			csrfToken,
			fetch: () => Promise.resolve({ status: 200, text: () => Promise.resolve("<html>") }),
		});
		const badList = createConversationService({
			address: "h",
			csrfToken,
			fetch: () => Promise.resolve({ status: 200, text: () => Promise.resolve('{"conversations":[{}]}') }),
		});
		const create = { title: "t", prompt: "p", tags: [], projectId: undefined, model: undefined };

		await expect(noId.create(create, signal)).rejects.toThrow("answered without conversation.id");
		await expect(notJson.list({ projectId: "p", pageSize: 1 }, signal)).rejects.toThrow("answered with no JSON");
		await expect(badList.list({ projectId: undefined, pageSize: 1 }, signal)).rejects.toThrow("unexpected shape");
	});
});

describe("agentapi output", () => {
	test.each([
		[JSON.stringify({ conversationId: "a-1" }), "a-1"],
		[JSON.stringify({ conversation_id: "b-2" }), "b-2"],
		[JSON.stringify({ conversation: { id: "c-3" } }), "c-3"],
		[JSON.stringify({ id: "d-4" }), "d-4"],
		["Created 11111111-2222-4333-8444-555555555555", "11111111-2222-4333-8444-555555555555"],
	])("reads the conversation id from %s", (stdout, id) => {
		expect(parseConversationId(stdout)).toBe(id);
	});

	test("fails when agentapi prints no conversation id", () => {
		expect(() => parseConversationId("ok")).toThrow("printed no conversation id");
		expect(() => parseConversationId('{"other": 1}')).toThrow("printed no conversation id");
	});

	test("settle instructions name every allowed variant and forbid stopping early", () => {
		const prompt = withSettleInstructions(request({ allowedVariants: ["publish", "hold"] }), "petrus_settle");

		expect(prompt).toContain('a variant from: "publish", "hold"');
		expect(prompt).toContain("Do not end your turn before `petrus_settle` accepts the result.");
	});
});
