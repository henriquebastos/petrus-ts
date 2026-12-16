import { writeFileSync } from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { PetrusHost } from "@petrus/host";
import { openPetrusHost } from "@petrus/host";
import { describe, expect, test } from "vitest";
import type { JsonRpcResponse, StopHookAlert } from "../src/index.ts";
import {
	createAntigravityAgentPort,
	createPetrusMcpServer,
	handleStopHook,
	inProcessCaller,
	readAntigravityEnvironment,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	fakeCommandRunner,
	fakeLanguageServer,
	idleTimer,
	makeTempDir,
	parseWith,
	requireDefined,
} from "./helpers.ts";

const reviewNet = `net review_gate

colour Commit = "c1" | "c2"

place (incoming): Commit
place (approved): Commit
place (rejected): Commit

(incoming) -x-> [review]
handler [review]
  variant ok: -x-> (approved)
  variant err: -x-> (rejected)

marking initial (incoming) <- "c1"
final (approved), (rejected)
`;

const manifest = `workflowId = "review-gate"
net = "./review.pnet"

[bindings.review]
driver = "agent"
[bindings.review.config]
prompt = "Review commit {{x}}"
`;

const toolResult = obj({ content: arr(obj({ type: str(), text: str() })), isError: bool() }, { open: true });
const deployAndStart = obj(
	{ deployed: obj({ versionId: str() }, { open: true }), started: obj({ instanceId: int() }, { open: true }) },
	{ open: true },
);
const delivery = obj({ accepted: bool(), status: str() });
const snapshot = obj({ instanceId: int(), pendingOps: arr(unknown()), state: unknown() }, { open: true });
const checkReport = obj({ passed: bool() }, { open: true });
const status = obj({ instances: arr(unknown()), inbox: obj({ pendingOps: arr(unknown()) }, { open: true }) });
const errorAnswer = obj({ error: obj({ code: int(), message: str() }), id: opt(unknown()) }, { open: true });

/** The JSON value that a successful `tools/call` returned in its text content. */
function valueOf(response: JsonRpcResponse | undefined): unknown {
	const result = parseWith(obj({ result: unknown() }, { open: true }), response).result;
	const parsed = parseWith(toolResult, result);
	expect(parsed.isError, parsed.content[0]?.text).toBe(false);
	return JSON.parse(parsed.content[0]?.text ?? "null");
}

async function openTestHost(fetch: ReturnType<typeof fakeLanguageServer>["fetch"]): Promise<PetrusHost> {
	const clock = createTestClock(5_000);
	const agentPort = createAntigravityAgentPort({
		environment: readAntigravityEnvironment({
			ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
			ANTIGRAVITY_CSRF_TOKEN: "csrf-token-abcd",
			ANTIGRAVITY_PROJECT_ID: "project-1",
		}),
		fetch,
		runCommand: fakeCommandRunner().run,
	});
	return openPetrusHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("op"), agentPort },
		BACKGROUND_CONTEXT,
	);
}

describe("Antigravity loop: MCP deploy, agent dispatch, Stop hook and petrus_settle", () => {
	test("dispatches a tagged conversation, holds its Stop once, alerts on the second, and settles exactly once", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "review.pnet"), reviewNet);
		writeFileSync(join(dir, "workflow.toml"), manifest);
		const server = fakeLanguageServer({ csrfToken: "csrf-token-abcd" });
		const host = await openTestHost(server.fetch);
		const caller = inProcessCaller(host);
		const mcp = createPetrusMcpServer({
			caller: () => Promise.resolve(caller),
			readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
			cwd: dir,
			version: "test",
		});
		const call = (name: string, args: object, id = 1): Promise<JsonRpcResponse | undefined> =>
			mcp.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
		const alerts: StopHookAlert[] = [];
		const hookOptions = {
			clock: { now: () => 99 },
			setTimer: idleTimer,
			recordAlert: (alert: StopHookAlert) => {
				alerts.push(alert);
				return Promise.resolve();
			},
		};
		try {
			expect(parseWith(checkReport, valueOf(await call("petrus_check", { netFile: "review.pnet" }))).passed).toBe(
				true,
			);
			const started = parseWith(
				deployAndStart,
				valueOf(await call("petrus_deploy", { manifestFile: "workflow.toml", start: true })),
			);
			await host.waitUntilQuiescent(BACKGROUND_CONTEXT);

			const conversation = requireDefined(server.conversations[0], "conversation");
			expect(server.conversations).toHaveLength(1);
			expect(conversation.tags[1]).toBe(`petrus:instance:${String(started.started.instanceId)}`);
			const op = requireDefined((await host.inbox()).pendingOps[0], "pendingOp");
			expect(op.conversationId).toBe(conversation.id);

			const stopInput = {
				conversationId: conversation.id,
				terminationReason: "NO_TOOL_CALL",
				continuationActive: false,
			};
			const first = await handleStopHook(stopInput, caller, hookOptions);
			expect(first).toStrictEqual({
				decision: "continue",
				reason: `Petrus operation is still pending:\n- operationId "${op.operationId}", instanceId "${String(started.started.instanceId)}", variants: err, ok\nCall petrus_settle with a valid variant for each before you stop.`,
			});
			expect(await handleStopHook({ ...stopInput, continuationActive: true }, caller, hookOptions)).toStrictEqual(
				{},
			);
			expect(alerts).toStrictEqual([
				{
					at: 99,
					conversationId: conversation.id,
					operationIds: [op.operationId],
					reason: "The agent stopped twice without calling petrus_settle.",
				},
			]);

			const settleArgs = {
				instanceId: started.started.instanceId,
				operationId: op.operationId,
				variant: "ok",
				summary: "looks good",
			};
			expect(parseWith(delivery, valueOf(await call("petrus_settle", settleArgs)))).toStrictEqual({
				accepted: true,
				status: "delivered",
			});
			await host.waitUntilQuiescent(BACKGROUND_CONTEXT);
			const again = parseWith(delivery, valueOf(await call("petrus_settle", settleArgs)));
			expect(again.accepted).toBe(false);
			expect(await handleStopHook(stopInput, caller, hookOptions)).toStrictEqual({});

			const shown = parseWith(
				snapshot,
				valueOf(await call("petrus_status", { instanceId: started.started.instanceId })),
			);
			expect(shown.pendingOps).toHaveLength(0);
			const overview = parseWith(status, valueOf(await call("petrus_status", {})));
			expect(overview.instances).toHaveLength(1);
			expect(server.conversations).toHaveLength(1);
		} finally {
			await host.close();
		}
	});

	test("answers tool failures as MCP errors the model can read, and protocol faults as JSON-RPC errors", async () => {
		const dir = makeTempDir();
		const host = await openTestHost(fakeLanguageServer().fetch);
		const mcp = createPetrusMcpServer({
			caller: () => Promise.resolve(inProcessCaller(host)),
			readFile: () => undefined,
			cwd: dir,
			version: "test",
		});
		try {
			const missing = await mcp.handle({
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: { name: "petrus_check", arguments: { netFile: "absent.pnet" } },
			});
			const invalid = await mcp.handle({
				jsonrpc: "2.0",
				id: 8,
				method: "tools/call",
				params: { name: "petrus_settle", arguments: { instanceId: 1 } },
			});
			const unknownTool = await mcp.handle({
				jsonrpc: "2.0",
				id: 9,
				method: "tools/call",
				params: { name: "nope" },
			});
			const unknownMethod = await mcp.handle({ jsonrpc: "2.0", id: 10, method: "resources/list" });
			const notRpc = await mcp.handle({ hello: "world" });

			const missingResult = parseWith(
				toolResult,
				parseWith(obj({ result: unknown() }, { open: true }), missing).result,
			);
			expect(missingResult.isError).toBe(true);
			expect(missingResult.content[0]?.text).toBe(`net file not found: ${join(dir, "absent.pnet")}`);
			const invalidResult = parseWith(
				toolResult,
				parseWith(obj({ result: unknown() }, { open: true }), invalid).result,
			);
			expect(invalidResult.content[0]?.text).toContain("invalid arguments for petrus_settle");
			expect(parseWith(errorAnswer, unknownTool).error).toStrictEqual({
				code: -32602,
				message: "unknown tool: nope",
			});
			expect(parseWith(errorAnswer, unknownMethod).error.code).toBe(-32601);
			expect(parseWith(errorAnswer, notRpc).error.code).toBe(-32600);
		} finally {
			await host.close();
		}
	});
});
