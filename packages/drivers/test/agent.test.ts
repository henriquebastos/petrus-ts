import type {
	ConversationId,
	DocumentAddress,
	DocumentPoint,
	DocumentRecord,
	RunningTask,
	Storage,
	TaskId,
	TaskRuntime,
} from "@earendil-works/pi-durable";
import { MemoryStorage, ReadOnlySession, SessionFailed, StorageRequestError } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Place, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { HandlerTransition } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type {
	AgentDispatchHandle,
	AgentDispatchRequest,
	AgentPort,
	AgentResult,
	AgentSendRequest,
	OperationId,
	PendingOpConversationUpdate,
	ScriptedAgentRecord,
	ScriptedAgentStore,
} from "../src/index.ts";
import {
	AgentSettled,
	agentDriver,
	attachDriverValidators,
	bindLoweredNet,
	createDefaultDriverRegistry,
	DEFAULT_AGENT_TIMEOUT_MS,
	deliverAgentResult,
	deliverHumanDecision,
	externalConversationId,
	findPendingOpByConversation,
	findPendingOpsByConversation,
	listPendingOps,
	operationId,
	PendingOpsDoc,
	scriptedAgentPort,
	updatePendingOpConversation,
} from "../src/index.ts";
import {
	context,
	createClock,
	createDisk,
	createRuntimeDisk,
	inProcess,
	wrapDocReadFaults,
	wrapTaskReadFaults,
} from "./disk.ts";

const reviewPnet = `
net agent_review

colour Item = "pr-1" | "pr-2"

place (ready): Item
place (approved): Item
place (changes): Item
place (timed_out): Item
place (cancelled): Item

(ready) -x-> [review]
handler [review]
  variant ok: -x-> (approved)
  variant changes: -x-> (changes)
  variant timeout: -x-> (timed_out)
  variant aborted: -x-> (cancelled)
`;

function loweredReview(): LoweredNet {
	const parsed = readNet(reviewPnet);
	if (!parsed.ok) {
		throw new Error(parsed.error.map((diag) => diag.message).join("; "));
	}
	return parsed.value;
}

async function verifyCrashDeduplicationAtCommit(lowered: LoweredNet, commitIndex: number): Promise<boolean> {
	const freshPort = scriptedAgentPort();
	const freshClock = createClock(500);
	const freshBound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Review {{x}}", timeoutMs: 60_000 } } },
		createDefaultDriverRegistry(),
		{ clock: freshClock, agentPort: freshPort },
	);
	const { disk: freshDisk, runtime: freshRuntime } = createRuntimeDisk(
		(nonce) =>
			createRuntime({
				name: "agent-crash-sweep",
				nonce: `sweep-${String(commitIndex)}-${nonce}`,
				net: freshBound.net,
				executions: freshBound.executions,
				policy: definitionOrder,
				clock: freshClock,
				startLimit: 10,
			}),
		freshClock,
	);
	const first = await inProcess(freshDisk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
		const convId = (await harness.root(context)).id;
		await freshRuntime()
			.instance(harness, convId)
			.enqueue({ requestId: "r-crash", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
	});
	if (first !== "crashed" || freshPort.dispatches.length !== 1) {
		return false;
	}
	await verifyReopenAndSettle(freshDisk, freshRuntime, freshPort);
	return true;
}

async function verifyReopenAndSettle(
	disk: ReturnType<typeof createDisk>,
	runtime: () => ReturnType<typeof createRuntime>,
	port: ReturnType<typeof scriptedAgentPort>,
): Promise<void> {
	const second = await disk.open();
	const convId = (await second.harness.root(context)).id;
	await second.runReady();
	expect(port.dispatches).toHaveLength(1);
	expect(port.lookups.length).toBeGreaterThanOrEqual(2);
	const pending = await listPendingOps(second.harness, convId, context);
	expect(pending).toHaveLength(1);
	const opId = pending[0]?.operationId;
	if (opId === undefined) {
		throw new Error("expected pending op");
	}
	await second.harness.close(context);

	const third = await disk.open();
	onTestFinished(() => third.harness.close(context));
	expect(await listPendingOps(third.harness, convId, context)).toHaveLength(1);
	const delivery = await deliverAgentResult(third.harness, convId, opId, { variant: "ok" }, context);
	expect(delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await third.runReady();
	expect(await listPendingOps(third.harness, convId, context)).toStrictEqual([]);
	expect((await runtime().instance(third.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
}

describe("agent driver", () => {
	test("dispatches outside tx, indexes PendingOpsDoc while sleeping, settles cleanly, and leaves zero ghost ops", async () => {
		const lowered = loweredReview();
		const clock = createClock(1_000);
		const port = scriptedAgentPort({
			steps: [{ transition: transitionId("review"), result: { variant: "ok", summary: "looks good" } }],
		});
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Review {{x}}", profile: "pr-reviewer" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-basic",
			nonce: "a1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue({ requestId: "r1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();

		const pending = await listPendingOps(harness, convId, context);
		expect(pending).toHaveLength(1);
		const op = pending[0];
		if (op === undefined) {
			throw new Error("expected active pending op");
		}
		const expectedConvId = externalConversationId(`scripted-conv-${String(convId)}-${op.operationId}`);
		expect(port.dispatches).toHaveLength(1);
		expect(port.dispatches[0]).toMatchObject({
			prompt: "Review pr-1",
			profile: "pr-reviewer",
			kind: "spawn",
			conversationId: expectedConvId,
		});
		expect(op).toMatchObject({
			kind: "agent",
			transition: transitionId("review"),
			instanceId: convId,
			prompt: "Review pr-1",
			profile: "pr-reviewer",
			conversationId: expectedConvId,
			allowedVariants: ["aborted", "changes", "ok", "timeout"],
			createdAt: 1_000,
			deadlineAt: 1_000 + DEFAULT_AGENT_TIMEOUT_MS,
		});
		expect(await findPendingOpByConversation(harness, convId, expectedConvId, context)).toStrictEqual(op);
		expect(port.responseFor(convId, op.operationId)).toStrictEqual({ variant: "ok", summary: "looks good" });

		// Invalid deliveries (including wrong value for UNIT variant, cross-net same-ID transition, explicit undefined, and non-plain objects) do not consume the signal slot (1a, 2c).
		const wrongNetNumberColour: ColourSet = { name: "Num", contains: (token) => typeof token === "number" };
		const foreignSameIdTransition: HandlerTransition = {
			id: transitionId("review"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: { ok: { value: wrongNetNumberColour, outputs: [] } },
		};
		expect(
			await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: 42 }, context, {
				transition: foreignSameIdTransition,
			}),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "wrong" }, context),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverAgentResult(
				harness,
				convId,
				op.operationId,
				Object.defineProperty({ variant: "ok" }, "value", { value: undefined, enumerable: true }),
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverAgentResult(
				harness,
				convId,
				op.operationId,
				Object.defineProperty({ variant: "ok" }, "summary", { value: undefined, enumerable: true }),
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverAgentResult(
				harness,
				convId,
				op.operationId,
				Object.defineProperty({ variant: "ok" }, "value", { value: new Map(), enumerable: true }),
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverAgentResult(harness, convId, op.operationId, { variant: "bogus", value: null }, context),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "invalid",
		});
		expect(
			await deliverAgentResult(harness, convId, operationId("review/999"), { variant: "ok" }, context),
		).toStrictEqual({
			accepted: false,
			status: "not_found",
		});

		const settled = await port.settlePending(harness, convId, context);
		expect(settled).toStrictEqual([
			{ operationId: op.operationId, delivery: { accepted: true, status: "delivered" } },
		]);

		// Duplicate before wake returns duplicate.
		expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "duplicate",
		});

		await runReady();

		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect(await findPendingOpByConversation(harness, convId, expectedConvId, context)).toBeUndefined();
		const doc = await harness.snapshot(PendingOpsDoc, convId, context);
		expect(doc?.settled[op.operationId]).toBe(1_000);
		expect(doc?.settledMeta?.[op.operationId]).toStrictEqual({
			settledAt: 1_000,
			variant: "ok",
			summary: "looks good",
		});
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("approved")]: ["pr-1"] });

		// Late delivery after settlement returns closed (not not_found).
		expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "closed",
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("uses port.send when config.conversationId is specified and supports function scripted steps", async () => {
		const lowered = loweredReview();
		const clock = createClock(50);
		const port = scriptedAgentPort({
			steps: [(req) => (req.binding.x === "pr-2" ? { variant: "changes", value: null } : undefined)],
		});
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Follow up {{x}}", conversationId: "existing-conv" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-send",
			nonce: "a2",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue({ requestId: "r-send", tokens: { [placeId("ready")]: ["pr-2"] } }, context);
		await runReady();

		expect(port.dispatches).toHaveLength(1);
		expect(port.dispatches[0]?.kind).toBe("send");
		expect(port.dispatches[0]?.conversationId).toBe("existing-conv");

		await port.settlePending(harness, convId, context);
		await runReady();
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("changes")]: ["pr-2"] });
	});

	test("deduplicates spawn via findByOperationId after a crash between child dispatch and post-dispatch commit, and survives sleep reopen", async () => {
		const lowered = loweredReview();
		let crashedAfterSpawn = false;
		for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
			if (await verifyCrashDeduplicationAtCommit(lowered, commitIndex)) {
				crashedAfterSpawn = true;
				break;
			}
		}
		expect(crashedAfterSpawn).toBe(true);
	});

	test("handles abort-vs-settle race safely and clears PendingOpsDoc on abort", async () => {
		const lowered = loweredReview();
		const clock = createClock(100);
		const port = scriptedAgentPort();
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Review {{x}}", abortVariant: "aborted" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-abort",
			nonce: "a4",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue({ requestId: "r-abort", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();

		const pending = await listPendingOps(harness, convId, context);
		const opId = pending[0]?.operationId;
		if (opId === undefined) {
			throw new Error("expected pending op");
		}
		expect(opId).not.toBe("");

		// Abort is marked (abort handler hasn't finished yet) — immediate signal delivery must return closed!
		expect(await instance.abort(opId, context)).toBe("marked");
		expect(await deliverAgentResult(harness, convId, opId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "closed",
		});

		await runReady();
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("cancelled")]: ["pr-1"] });
		expect(await deliverAgentResult(harness, convId, opId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "closed",
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("settles to timeout variant on deadline expiry and fails cleanly when no timeout variant is declared", async () => {
		const lowered = loweredReview();
		const clock = createClock(2_000);
		const port = scriptedAgentPort();
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Review {{x}}", timeoutMs: 5_000 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-timeout",
			nonce: "a5",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue({ requestId: "r-timeout", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
		const opId = (await listPendingOps(harness, convId, context))[0]?.operationId;
		if (opId === undefined) {
			throw new Error("expected pending op");
		}

		// Advance past deadline before delivering signal: delivery sees expired deadline and returns closed.
		clock.moveTo(7_000);
		expect(await deliverAgentResult(harness, convId, opId, { variant: "ok" }, context)).toStrictEqual({
			accepted: false,
			status: "closed",
		});

		await runReady();
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("timed_out")]: ["pr-1"] });

		// Also verify agent without timeout variant fails cleanly and clears PendingOpsDoc.
		const noTimeoutNet = readNet(`
net no_to
colour Item = "a"
place (in_p): Item
place (out_p): Item
(in_p) -x-> [work]
handler [work]
  variant ok: -x-> (out_p)
`);
		if (!noTimeoutNet.ok) {
			throw new Error("invalid net");
		}
		const clock2 = createClock(0);
		const bound2 = bindLoweredNet(
			noTimeoutNet.value,
			{ work: { driver: "agent", config: { prompt: "Work {{x}}", timeoutMs: 1_000 } } },
			createDefaultDriverRegistry(),
			{ clock: clock2, agentPort: scriptedAgentPort() },
		);
		const rt2 = createRuntime({
			name: "agent-no-to",
			nonce: "a6",
			net: bound2.net,
			executions: bound2.executions,
			policy: definitionOrder,
			clock: clock2,
			startLimit: 10,
		});
		const disk2 = createDisk([rt2.extension], clock2);
		const proc2 = await disk2.open();
		onTestFinished(() => proc2.harness.close(context));
		const conv2 = (await proc2.harness.root(context)).id;
		await rt2
			.instance(proc2.harness, conv2)
			.enqueue({ requestId: "r2", tokens: { [placeId("in_p")]: ["a"] } }, context);
		await proc2.settle();
		expect(await listPendingOps(proc2.harness, conv2, context)).toStrictEqual([]);
	});

	test("rejects agent transition with zero variants, undeclared variants, and supports explicit timeoutVariant and operationId matching", async () => {
		const emptyTransition: HandlerTransition = {
			id: transitionId("empty"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: {},
		};
		const stubPort: AgentPort = {
			findByOperationId: (): Promise<AgentDispatchHandle | undefined> => Promise.resolve(undefined),
			spawn: (): Promise<AgentDispatchHandle> => Promise.resolve({ conversationId: externalConversationId("c1") }),
			send: (): Promise<AgentDispatchHandle> => Promise.resolve({ conversationId: externalConversationId("c1") }),
		};
		expect(() =>
			agentDriver.bind(
				emptyTransition,
				{ prompt: "hi" },
				{ namespace: "ns", clock: createClock(), agentPort: stubPort },
			),
		).toThrow("agent driver requires at least one declared variant");

		const lowered = loweredReview();
		const reviewHandler = lowered.handlers[0];
		if (reviewHandler === undefined) {
			throw new Error("expected review handler");
		}
		expect(() =>
			agentDriver.bind(
				reviewHandler,
				{ prompt: "hi", timeoutVariant: "missing" },
				{ namespace: "ns", clock: createClock(), agentPort: stubPort },
			),
		).toThrow('timeout variant "missing" is not declared');
		expect(() =>
			agentDriver.bind(
				reviewHandler,
				{ prompt: "hi", abortVariant: "ok", abortValue: "not-null" },
				{ namespace: "ns", clock: createClock(), agentPort: stubPort },
			),
		).toThrow('abort value is not in variant "ok" colour set');

		// Explicit timeoutVariant routes timeout to "changes", and operationId-matched step works alongside concurrent ops.
		const clock = createClock(10);
		const port = scriptedAgentPort({
			steps: [{ operationId: operationId("review/1"), result: { variant: "ok", value: null } }],
		});
		const bound = bindLoweredNet(
			lowered,
			{
				review: {
					driver: "agent",
					config: { prompt: "Review {{x}}", timeoutMs: 1_000, timeoutVariant: "changes" },
				},
			},
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-explicit-to",
			nonce: "a7",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady, settle } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;

		// Delivery before any PendingOpsDoc exists returns not_found.
		expect(
			await deliverAgentResult(harness, convId, operationId("review/0"), { variant: "ok" }, context),
		).toStrictEqual({
			accepted: false,
			status: "not_found",
		});

		const instance = runtime.instance(harness, convId);
		await instance.enqueue({ requestId: "pair", tokens: { [placeId("ready")]: ["pr-1", "pr-2"] } }, context);
		await runReady();

		const pending = await listPendingOps(harness, convId, context);
		expect(pending).toHaveLength(2);
		expect(pending.map((op) => op.operationId)).toStrictEqual(["review/1", "review/2"]);

		// Non-JSON value in deliverAgentResult returns invalid.
		expect(
			await deliverAgentResult(
				harness,
				convId,
				operationId("review/1"),
				{ variant: "ok", value: Number.NaN },
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });

		// Step matches only review/1; review/2 times out to explicit timeoutVariant "changes".
		const settled = await port.settlePending(harness, convId, context);
		expect(settled.map((item) => item.operationId)).toStrictEqual(["review/1"]);
		await settle();
		expect((await instance.state(context)).marking).toStrictEqual({
			[placeId("approved")]: ["pr-1"],
			[placeId("changes")]: ["pr-2"],
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("scopes lookup-first dedup and scripted results by (instanceId, operationId) across two net instances (1b)", async () => {
		const lowered = loweredReview();
		const clock = createClock(100);
		const port = scriptedAgentPort({
			steps: [(req) => ({ variant: req.binding.x === "pr-1" ? "ok" : "changes" })],
		});
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Review {{x}}" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-multi-instance",
			nonce: "a-multi",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));

		const convA = (await harness.root(context)).id;
		const convB = (await harness.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
		await runtime
			.instance(harness, convA)
			.enqueue({ requestId: "a", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runtime
			.instance(harness, convB)
			.enqueue({ requestId: "b", tokens: { [placeId("ready")]: ["pr-2"] } }, context);
		await runReady();

		// Both conversations share operationId "review/1" without colliding or cross-delivering!
		expect(port.dispatches).toHaveLength(2);
		expect(port.dispatches.map((item) => item.operationId)).toStrictEqual(["review/1", "review/1"]);
		expect(new Set(port.dispatches.map((item) => item.conversationId)).size).toBe(2);
		expect(port.responseFor(convA, operationId("review/1"))).toStrictEqual({ variant: "ok" });
		expect(port.responseFor(convB, operationId("review/1"))).toStrictEqual({ variant: "changes" });

		await port.settlePending(harness, convA, context);
		await port.settlePending(harness, convB, context);
		await runReady();

		expect((await runtime.instance(harness, convA).state(context)).marking).toStrictEqual({
			[placeId("approved")]: ["pr-1"],
		});
		expect((await runtime.instance(harness, convB).state(context)).marking).toStrictEqual({
			[placeId("changes")]: ["pr-2"],
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("handles fast agent settling synchronously inside port.spawn without hanging (1c)", async () => {
		const lowered = loweredReview();
		const clock = createClock(100);
		const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
			harness: undefined,
		};
		let deliveryInsideSpawn: Awaited<ReturnType<typeof deliverAgentResult>> | undefined;
		const fastPort: AgentPort = {
			findByOperationId: () => Promise.resolve(undefined),
			spawn: async (request) => {
				if (holder.harness === undefined) {
					throw new Error("harness not ready");
				}
				deliveryInsideSpawn = await deliverAgentResult(
					holder.harness,
					request.instanceId,
					operationId(request.operationId),
					{ variant: "ok" },
					context,
				);
				return { conversationId: externalConversationId("fast-conv-1") };
			},
			send: (request) => Promise.resolve({ conversationId: request.conversationId }),
		};
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Fast {{x}}", timeoutMs: 60_000 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: fastPort },
		);
		const runtime = createRuntime({
			name: "agent-fast",
			nonce: "a-fast",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		holder.harness = harness;
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;

		await runtime
			.instance(harness, convId)
			.enqueue({ requestId: "fast-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();

		expect(deliveryInsideSpawn).toStrictEqual({ accepted: true, status: "delivered" });
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
			[placeId("approved")]: ["pr-1"],
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("clears PendingOpsDoc on raw invalid signal (1a), detects shared-conversation ambiguity (2c), and skips spawn after expiry (2b)", async () => {
		const lowered = loweredReview();
		const clock = createClock(100);
		const port = scriptedAgentPort();
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Shared {{x}}", conversationId: "existing" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const runtime = createRuntime({
			name: "agent-shared-and-raw",
			nonce: "a-raw",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		// Two concurrent ops sharing external conversationId "existing" (2c).
		await instance.enqueue({ requestId: "both", tokens: { [placeId("ready")]: ["pr-1", "pr-2"] } }, context);
		await runReady();
		const shared = await findPendingOpsByConversation(harness, convId, externalConversationId("existing"), context);
		expect(shared).toHaveLength(2);
		expect(
			await findPendingOpByConversation(harness, convId, externalConversationId("existing"), context),
		).toBeUndefined();

		// Raw invalid value delivered directly via harness.signal fails cleanly and clears PendingOpsDoc (1a).
		const firstOp = shared[0];
		if (firstOp === undefined) {
			throw new Error("expected first shared op");
		}
		expect(
			await harness.signal(
				firstOp.taskId,
				AgentSettled,
				firstOp.operationId,
				{ variant: "ok", value: "wrong" },
				context,
			),
		).toBe("delivered");
		await runReady();
		expect(
			await findPendingOpsByConversation(harness, convId, externalConversationId("existing"), context),
		).toHaveLength(1);
		expect(
			(await findPendingOpByConversation(harness, convId, externalConversationId("existing"), context))?.operationId,
		).toBe(shared[1]?.operationId);

		// 2b: Clock expires during findByOperationId before spawn — spawn is never called and PendingOpsDoc clears!
		const expClock = createClock(0);
		let spawnCalled = false;
		const slowLookupPort: AgentPort = {
			findByOperationId: () => {
				expClock.moveTo(5_000);
				return Promise.resolve(undefined);
			},
			spawn: () => {
				spawnCalled = true;
				return Promise.resolve({ conversationId: externalConversationId("never") });
			},
			send: () => Promise.resolve({ conversationId: externalConversationId("never") }),
		};
		const expBound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Exp {{x}}", timeoutMs: 1_000 } } },
			createDefaultDriverRegistry(),
			{ clock: expClock, agentPort: slowLookupPort },
		);
		const expRuntime = createRuntime({
			name: "agent-exp-dispatch",
			nonce: "a-exp",
			net: expBound.net,
			executions: expBound.executions,
			policy: definitionOrder,
			clock: expClock,
			startLimit: 10,
		});
		const expDisk = createDisk([expRuntime.extension], expClock);
		const expProc = await expDisk.open();
		onTestFinished(() => expProc.harness.close(context));
		const expConv = (await expProc.harness.root(context)).id;
		await expRuntime
			.instance(expProc.harness, expConv)
			.enqueue({ requestId: "e1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await expProc.runReady();
		expect(spawnCalled).toBe(false);
		expect(await listPendingOps(expProc.harness, expConv, context)).toStrictEqual([]);
		expect((await expRuntime.instance(expProc.harness, expConv).state(context)).marking).toStrictEqual({
			[placeId("timed_out")]: ["pr-1"],
		});

		// 2b (timer abort during hanging spawn): rejecting on timeout signal settles to timeout variant without faulting!
		await verifyHangingSpawnTimeout(lowered);
	});

	test("clears PendingOpsDoc on findByOperationId/spawn/send rejections (2a) and enforces hard deadline on uncooperative ports (2e)", async () => {
		const lowered = loweredReview();
		await verifyDispatchRejection(lowered, "lookup");
		await verifyDispatchRejection(lowered, "spawn");
		await verifyDispatchRejection(lowered, "send");
		await verifyUncooperativePortDeadline(lowered);
	});

	test("preserves delivered signals across dispatch expiry/reopen (2b) and exposes configured conversationId during concurrent send (2c, 3d)", async () => {
		const lowered = loweredReview();
		await verifySignalWinsOverDispatchTimeout(lowered);
		await verifySignalWinsAfterPostDeliveryCrashReopen(lowered);
		await verifyConcurrentSendAmbiguityAndConditionalUpdate(lowered);
	});

	test("enforces atomic delivery arbitration (2a), immediate sleeping deadline on reopen (2b), persisted config across reopen (2c), and faulted-task reconciliation (2e)", async () => {
		const lowered = loweredReview();
		await verifyAtomicDeliveryBeatsDispatchFailure(lowered);
		await verifyImmediateSleepingDeadlineAcrossCrashReopen(lowered);
		await verifyPersistedAgentConfigAcrossReopen(lowered);
		await verifyFaultedTaskReconciliation(lowered);
	});

	test("blocks delivery on coordinator abort, skips re-dispatch on pre-deadline recovery, enforces multi-runtime fail-closed validation, requires dispatch evidence, aborts during delayed snapshot, and keeps scripted IDs unique across restart", async () => {
		const lowered = loweredReview();
		await verifyCoordinatorAbortClosesAgentDelivery(lowered);
		await verifyPreDeadlineRecoveryDoesNotRepeatDispatch(lowered);
		await verifyMultiRuntimeAndFailClosedAgentValidation();
		await verifyScriptedSettlePendingRequiresDispatchEvidence(lowered);
		await verifyScriptedStoreSetMustResolveBeforeSettlement(lowered);
		await verifyDelayedNextIdAbortAcrossRestartDoesNotPublishSecondDispatch(lowered);
		await verifyDispatchFailureBeatsRawAgentSettledOnAbort(lowered);
		await verifyScriptedSettlePendingSupportsTypedTransitions();
		await verifyConcurrentAgentAbortDeliverRace(lowered);
		await verifyDelayedSnapshotAbortDoesNotStallUntilDeadline(lowered);
		await verifyScriptedStoreWithoutNextIdProducesUniqueIdsAcrossRestart(lowered);
		await verifyProtoBindingKeySurvivesRestart();
		await verifyForeignEnumVsNumericTransitionRejected();
		await verifySameIdSameColourNameDifferentPredicateAgentRejected();
		await verifyReversedRegistrationOrderAcrossProcesses();
		await verifyAgentDispatchEarlyTimerDoesNotAbortPrematurely(lowered);
		await verifySameNamespaceCollidingAgentAndRejectedBindGuard();
		await verifyAtomicMultiHandlerBindRollback();
		await verifyAttachedHarnessesIsolatedAcrossColdRestart();
		await verifyRawAgentSignalInsideSpawnSurvivesSpawnRejection(lowered);
		await verifyPersistedAgentAbortVariantAcrossReopen(lowered);
		await verifyUpdateConversationRefusesDispatchFailed(lowered);
		await verifyAgentCapExhaustionCancelsBeforeDeadline(lowered);
		await verifyAgentDispatchAllowsCompletionBeforeDeadline(lowered, [400, 0], 1_000, 800);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [400, 400], "400x2", 1_000, 0);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [400, 100, 400], "400-100-400", 1_000, 0);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [2, 10, 0, 100], "2-10-0-100", 1_000, 0);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [1, 2, 5, 100], "1-2-5-100", 1_000, 0);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [1, 32, 0], "1-32-0", 1_000, 900);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(
			lowered,
			[2, 4, 8, 16, 32, 64, 128, 256],
			"exp8",
			1_000,
			1_000,
		);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(
			lowered,
			[1, 2, 3, 4, 5, 6, 7, 200],
			"lin7spike200",
			1_000,
			1_000,
		);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [1, 2, 5, 0], "long120s", 120_000, 119_000);
		await verifyAgentDispatchDriftNeverOvershootsDeadline(lowered, [1, 350, 0], "long350", 120_000, 119_000);
		await verifyOverlappingRawSignalCommitBeatsDispatchFailure(lowered);
		await verifyInstanceAbortDuringLookupSkipsSpawn(lowered);
		await verifyRawAgentSignalDuringLookupSkipsSpawn(lowered);
		await verifySessionLineHeldPastDeadlineSkipsDispatch(lowered, "spawn");
		await verifySessionLineHeldPastDeadlineSkipsDispatch(lowered, "send");
		await verifyMicrotaskDeadlineInterleavingSkipsPort(lowered, "lookup");
		await verifyMicrotaskDeadlineInterleavingSkipsPort(lowered, "spawn");
		await verifyMicrotaskDeadlineInterleavingSkipsPort(lowered, "send");
		await verifyThirtyDayAgentTimeoutSurvives32BitTimerClamping(lowered);
		await verifyColdRestartScriptedSendPreservesConversationId(lowered);
		await verifyColdRestartScriptedSpawnOmitsConversationId(lowered);
		await verifyStorageErrorsDuringRecoveryDoNotPoisonDispatch(lowered);
		await verifyPortDurableInfraErrorsNotConvertedToDispatchFailed(lowered);
		await verifyPersistentStorageRequestErrorStopsAfterBoundedBackoff(lowered);
		await verifyAgentDeliveryRejectsNonEnumerableAccessorAndSymbolProps(lowered);
		await verifyAgentThrowingColourPredicateFaultsTask();
		await verifyAgentTimeoutTransientStorageRequestErrorRecovery(lowered);
	});
});

async function verifyDispatchRejection(lowered: LoweredNet, mode: "lookup" | "spawn" | "send"): Promise<void> {
	const clock = createClock(0);
	const failingPort: AgentPort = {
		findByOperationId: () =>
			mode === "lookup" ? Promise.reject(new Error("lookup boom")) : Promise.resolve(undefined),
		spawn: () =>
			mode === "spawn"
				? Promise.reject(new Error("spawn boom"))
				: Promise.resolve({ conversationId: externalConversationId("c1") }),
		send: () =>
			mode === "send"
				? Promise.reject(new Error("send boom"))
				: Promise.resolve({ conversationId: externalConversationId("c1") }),
	};
	const config = mode === "send" ? { prompt: "Go {{x}}", conversationId: "existing" } : { prompt: "Go {{x}}" };
	const bound = bindLoweredNet(lowered, { review: { driver: "agent", config } }, createDefaultDriverRegistry(), {
		clock,
		agentPort: failingPort,
	});
	const runtime = createRuntime({
		name: `agent-rej-${mode}`,
		nonce: `rej-${mode}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: `r-${mode}`, tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	const doc = await harness.snapshot(PendingOpsDoc, convId, context);
	expect(doc?.settled["review/1"]).toBeTypeOf("number");
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyUncooperativePortDeadline(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const uncooperativePort: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		// Ignores AbortSignal and never resolves.
		spawn: () => new Promise<AgentDispatchHandle>(() => undefined),
		send: () => new Promise<AgentDispatchHandle>(() => undefined),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Hang {{x}}", timeoutMs: 2_000 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: uncooperativePort },
	);
	const runtime = createRuntime({
		name: "agent-uncoop",
		nonce: "a-uncoop",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "u1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const running = runReady();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	clock.moveTo(2_000);
	await running;
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySignalWinsOverDispatchTimeout(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (req) => {
			if (holder.harness === undefined) {
				throw new Error("missing harness");
			}
			const delivery = await deliverAgentResult(
				holder.harness,
				req.instanceId,
				operationId(req.operationId),
				{ variant: "ok" },
				context,
			);
			expect(delivery).toStrictEqual({ accepted: true, status: "delivered" });
			// Advance clock past deadline before returning from spawn.
			clock.moveTo(5_000);
			return { conversationId: externalConversationId("slow-after-deliver") };
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Race {{x}}", timeoutMs: 2_000 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-sig-wins",
		nonce: "a-sig-wins",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "sw1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySignalWinsAfterPostDeliveryCrashReopen(lowered: LoweredNet): Promise<void> {
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	const state = { deliveredCount: 0 };
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (req) => {
			if (holder.harness !== undefined && state.deliveredCount === 0) {
				const res = await deliverAgentResult(
					holder.harness,
					req.instanceId,
					operationId(req.operationId),
					{ variant: "ok" },
					context,
				);
				if (res.accepted) {
					state.deliveredCount += 1;
				}
			}
			return { conversationId: externalConversationId("c-crash-deliver") };
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	for (let commitIndex = 1; commitIndex <= 12; commitIndex += 1) {
		state.deliveredCount = 0;
		const freshClock = createClock(0);
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "CrashDel {{x}}", timeoutMs: 2_000 } } },
			createDefaultDriverRegistry(),
			{ clock: freshClock, agentPort: port },
		);
		const { disk: freshDisk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "agent-crash-del",
					nonce: `a-cd-${String(commitIndex)}-${nonce}`,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock: freshClock,
					startLimit: 10,
				}),
			freshClock,
		);
		const crashed = await inProcess(freshDisk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
			holder.harness = harness;
			const convId = (await harness.root(context)).id;
			await runtime()
				.instance(harness, convId)
				.enqueue({ requestId: "cd1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
			await runReady();
		});
		const deliveredNow = (): boolean => state.deliveredCount > 0;
		if (crashed === "crashed" && deliveredNow()) {
			// Advance past deadline BEFORE reopening with a fresh runtime + unique nonce!
			freshClock.moveTo(10_000);
			const reopened = await freshDisk.open();
			holder.harness = reopened.harness;
			onTestFinished(() => reopened.harness.close(context));
			const convId = (await reopened.harness.root(context)).id;
			await reopened.runReady();
			expect(await listPendingOps(reopened.harness, convId, context)).toStrictEqual([]);
			expect((await runtime().instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
				[placeId("approved")]: ["pr-1"],
			});
			return;
		}
	}
	throw new Error("expected crash after post-spawn delivery");
}

async function verifyConcurrentSendAmbiguityAndConditionalUpdate(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	let sawAmbiguityInsideSecondSend = false;
	let sendCalls = 0;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: () => Promise.resolve({ conversationId: externalConversationId("unused") }),
		send: async (req) => {
			sendCalls += 1;
			if (sendCalls === 2 && holder.harness !== undefined) {
				const unique = await findPendingOpByConversation(
					holder.harness,
					req.instanceId,
					externalConversationId("shared-conv"),
					context,
				);
				const all = await findPendingOpsByConversation(
					holder.harness,
					req.instanceId,
					externalConversationId("shared-conv"),
					context,
				);
				sawAmbiguityInsideSecondSend = unique === undefined && all.length === 2;
			}
			return { conversationId: req.conversationId };
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Send {{x}}", conversationId: "shared-conv" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-send-ambig",
		nonce: "a-sa",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "sa1", tokens: { [placeId("ready")]: ["pr-1", "pr-2"] } }, context);
	await runReady();
	expect(sawAmbiguityInsideSecondSend).toBe(true);

	// 3d: updatePendingOpConversation refuses to reinsert an already-settled op.
	await deliverAgentResult(harness, convId, operationId("review/1"), { variant: "ok" }, context);
	await runReady();
	const updatedSettled = await harness.commit(
		(tx) =>
			updatePendingOpConversation(tx, convId, {
				operationId: operationId("review/1"),
				agentConversationId: externalConversationId("zombie-conv"),
			}),
		context,
	);
	// Compile-time guard: swapping OperationId and ExternalConversationId must fail typechecking across update, delivery, and lookup APIs.
	const assertBrandGuard = (): readonly unknown[] => [
		{
			// @ts-expect-error -- ExternalConversationId is not assignable to OperationId
			operationId: externalConversationId("zombie-conv"),
			// @ts-expect-error -- OperationId is not assignable to ExternalConversationId
			agentConversationId: operationId("review/1"),
		} satisfies PendingOpConversationUpdate,
		() =>
			deliverAgentResult(
				harness,
				convId,
				// @ts-expect-error -- ExternalConversationId is not assignable to OperationId
				externalConversationId("zombie-conv"),
				{ variant: "ok" },
				context,
			),
		() =>
			deliverHumanDecision(
				harness,
				convId,
				// @ts-expect-error -- ExternalConversationId is not assignable to OperationId
				externalConversationId("zombie-conv"),
				{ variant: "ok" },
				context,
			),
		() =>
			findPendingOpByConversation(
				harness,
				convId,
				// @ts-expect-error -- OperationId is not assignable to ExternalConversationId
				operationId("review/1"),
				context,
			),
		{
			instanceId: convId,
			// @ts-expect-error -- ExternalConversationId is not assignable to OperationId
			operationId: externalConversationId("zombie-conv"),
			// @ts-expect-error -- OperationId is not assignable to ExternalConversationId
			conversationId: operationId("review/1"),
			transition: transitionId("review"),
			binding: {},
			prompt: "swap",
			allowedVariants: ["ok"],
		} satisfies AgentSendRequest,
		{
			instanceId: convId,
			// @ts-expect-error -- ExternalConversationId is not assignable to OperationId
			operationId: externalConversationId("zombie-conv"),
			// @ts-expect-error -- OperationId is not assignable to ExternalConversationId
			conversationId: operationId("review/1"),
			transition: transitionId("review"),
			binding: {},
			prompt: "swap",
			allowedVariants: ["ok"],
			kind: "send",
		} satisfies ScriptedAgentRecord,
	];
	expect(typeof assertBrandGuard).toBe("function");
	expect(updatedSettled).toBe(false);
	expect((await listPendingOps(harness, convId, context)).map((op) => op.operationId)).toStrictEqual(["review/2"]);
}

async function verifyHangingSpawnTimeout(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const hangingPort: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (_req, signal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new Error(String(signal.reason)));
				});
			}),
		send: () => Promise.resolve({ conversationId: externalConversationId("unused") }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Hang {{x}}", timeoutMs: 2_000 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: hangingPort },
	);
	const runtime = createRuntime({
		name: "agent-hang-to",
		nonce: "a-hang",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "h1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const running = runReady();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	clock.moveTo(2_000);
	await running;
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAtomicDeliveryBeatsDispatchFailure(lowered: LoweredNet): Promise<void> {
	// Case 1: Delivery accepted before spawn rejects -> net MUST settle to approved, never failed.
	const clock1 = createClock(0);
	const holder1: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	let deliveredBeforeReject: Awaited<ReturnType<typeof deliverAgentResult>> | undefined;
	const port1: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (req) => {
			if (holder1.harness === undefined) {
				throw new Error("missing harness");
			}
			deliveredBeforeReject = await deliverAgentResult(
				holder1.harness,
				req.instanceId,
				operationId(req.operationId),
				{ variant: "ok" },
				context,
			);
			throw new Error("post-delivery transport failure");
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Race {{x}}", timeoutMs: 5_000 } } },
		createDefaultDriverRegistry(),
		{ clock: clock1, agentPort: port1 },
	);
	const rt1 = createRuntime({
		name: "agent-del-vs-fail-1",
		nonce: "adf-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock: clock1,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock1);
	const proc1 = await disk1.open();
	holder1.harness = proc1.harness;
	onTestFinished(() => proc1.harness.close(context));
	const conv1 = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, conv1)
		.enqueue({ requestId: "r1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	expect(deliveredBeforeReject).toStrictEqual({ accepted: true, status: "delivered" });
	expect(await listPendingOps(proc1.harness, conv1, context)).toStrictEqual([]);
	expect((await rt1.instance(proc1.harness, conv1).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk1.reports()).toStrictEqual([]);

	// Case 2: Rejecting spawn wakes parent via AgentDispatchFailed + dispatchFailed: true;
	// crashing before parent terminates and reopening past deadline before resume() MUST return closed and settle failed!
	await verifyDeliveryBlockedAfterDispatchFailureCrashReopen(lowered);

	// Case 3 (1a): Rejecting spawn AFTER deadlineAt -> tx.signal(AgentDispatchFailed) returns "closed",
	// so dispatchFailed is NOT set and parent routes cleanly to timeoutVariant!
	await verifyLateRejectionAfterDeadlineStillRoutesToTimeoutVariant(lowered);
}

async function verifyLateRejectionAfterDeadlineStillRoutesToTimeoutVariant(lowered: LoweredNet): Promise<void> {
	const baseClock = createClock(0);
	let clockSkewMs = 0;
	const skewedClock = {
		...baseClock,
		now: () => baseClock.now() + clockSkewMs,
	};
	const lateRejectPort: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: () => {
			// Advance now() past deadlineAt WITHOUT firing the deadline timer so dispatch takes the
			// commitDispatchFailure path and tx.signal(AgentDispatchFailed) returns "closed".
			clockSkewMs = 5_000;
			return Promise.reject(new Error("late network error after deadline"));
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "LateFail {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock: skewedClock, agentPort: lateRejectPort },
	);
	const runtime = createRuntime({
		name: "agent-late-reject-to",
		nonce: "alrt-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: skewedClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], skewedClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "lr1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	baseClock.moveTo(5_000);
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyDeliveryBlockedAfterDispatchFailureCrashReopen(lowered: LoweredNet): Promise<void> {
	for (let commitIndex = 1; commitIndex <= 15; commitIndex += 1) {
		const clock = createClock(0);
		const failingPort: AgentPort = {
			findByOperationId: () => Promise.resolve(undefined),
			spawn: () => Promise.reject(new Error("dispatch rejected")),
			send: (req) => Promise.resolve({ conversationId: req.conversationId }),
		};
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "FailWake {{x}}", timeoutMs: 100 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: failingPort },
		);
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "agent-fail-wake-reopen",
					nonce: `afwr-${String(commitIndex)}-${nonce}`,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const outcome = await inProcess(disk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
			const convId = (await harness.root(context)).id;
			await runtime()
				.instance(harness, convId)
				.enqueue({ requestId: "fw1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
			await runReady();
		});
		if (outcome !== "crashed") {
			continue;
		}
		// Advance past 100ms deadline BEFORE reopening and BEFORE calling resume/runReady!
		clock.moveTo(200);
		const reportsBeforeReopen = disk.reports().length;
		const reopened = await disk.open();
		const convId = (await reopened.harness.root(context)).id;
		const matched = await tryAssertDispatchFailedWakeBlocked(reopened, runtime(), convId);
		if (matched) {
			onTestFinished(() => reopened.harness.close(context));
			expect(disk.reports()).toHaveLength(reportsBeforeReopen);
			return;
		}
		await reopened.harness.close(context);
	}
	throw new Error("expected crash after AgentDispatchFailed woke parent before parent settled");
}

async function tryAssertDispatchFailedWakeBlocked(
	reopened: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>,
	runtime: ReturnType<typeof createRuntime>,
	convId: Parameters<typeof listPendingOps>[1],
): Promise<boolean> {
	const op = (await listPendingOps(reopened.harness, convId, context))[0];
	if (op?.dispatchFailed !== true) {
		return false;
	}
	const taskBefore = await reopened.harness.getTask(op.taskId, context);
	if (taskBefore?.state.status !== "pending") {
		return false;
	}
	// Delivery before resume() MUST return closed even though parent left "sleeping" and clock is 200ms > 100ms!
	expect(await deliverAgentResult(reopened.harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual(
		{ accepted: false, status: "closed" },
	);
	// 2d & 3c: Even a late raw harness.signal(AgentSettled) bypassing deliverAgentResult cannot override an already-woken AgentDispatchFailed!
	const rawResult = await reopened.harness.signal(
		op.taskId,
		AgentSettled,
		op.operationId,
		{ variant: "ok", value: null },
		context,
	);
	expect(rawResult).toBe("delivered");
	await reopened.runReady();
	expect(await listPendingOps(reopened.harness, convId, context)).toStrictEqual([]);
	expect(await reopened.harness.getTask(op.taskId, context)).toMatchObject({
		state: { status: "terminal", outcome: { status: "failed" } },
	});
	expect(
		(await runtime.instance(reopened.harness, convId).state(context)).marking[placeId("approved")],
	).toBeUndefined();
	return true;
}

async function verifyImmediateSleepingDeadlineAcrossCrashReopen(lowered: LoweredNet): Promise<void> {
	let spawnCallsAfterReopen = 0;
	let inReopenedProcess = false;
	for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
		spawnCallsAfterReopen = 0;
		inReopenedProcess = false;
		const clock = createClock(0);
		const port: AgentPort = {
			findByOperationId: () => Promise.resolve(undefined),
			spawn: () => {
				if (inReopenedProcess) {
					spawnCallsAfterReopen += 1;
				}
				return new Promise<AgentDispatchHandle>(() => undefined);
			},
			send: () => Promise.resolve({ conversationId: externalConversationId("unused") }),
		};
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Deadline {{x}}", timeoutMs: 100 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "agent-deadline-reopen",
					nonce: `adr-${String(commitIndex)}-${nonce}`,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const outcome = await inProcess(disk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
			const convId = (await harness.root(context)).id;
			await runtime()
				.instance(harness, convId)
				.enqueue({ requestId: "dl1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
			await runReady();
		});
		if (outcome !== "crashed") {
			continue;
		}
		// Advance past deadline BEFORE reopening and BEFORE calling resume/runReady!
		clock.moveTo(200);
		inReopenedProcess = true;
		const reopened = await disk.open();
		const convId = (await reopened.harness.root(context)).id;
		const pendingBefore = await listPendingOps(reopened.harness, convId, context);
		if (pendingBefore.length === 1) {
			onTestFinished(() => reopened.harness.close(context));
			// Parent is ALREADY sleeping with until=100 <= 200 -> delivery before resume MUST return closed!
			expect(
				await deliverAgentResult(reopened.harness, convId, operationId("review/1"), { variant: "ok" }, context),
			).toStrictEqual({ accepted: false, status: "closed" });
			await reopened.runReady();
			expect(spawnCallsAfterReopen).toBe(0);
			expect(await listPendingOps(reopened.harness, convId, context)).toStrictEqual([]);
			expect((await runtime().instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
				[placeId("timed_out")]: ["pr-1"],
			});
			return;
		}
		await reopened.harness.close(context);
	}
	throw new Error("expected crash after prepare with active sleeping pending op");
}

async function verifyPersistedAgentConfigAcrossReopen(lowered: LoweredNet): Promise<void> {
	for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
		const clock = createClock(0);
		const firstPort = scriptedAgentPort();
		const firstBound = bindLoweredNet(
			lowered,
			{
				review: {
					driver: "agent",
					config: {
						prompt: "Orig {{x}}",
						conversationId: "orig-conv",
						profile: "orig-profile",
						timeoutMs: 1_000,
						timeoutVariant: "changes",
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock, agentPort: firstPort },
		);
		const firstRuntime = createRuntime({
			name: "agent-reopen-cfg",
			nonce: `arc-${String(commitIndex)}`,
			net: firstBound.net,
			executions: firstBound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const sharedStorage = new MemoryStorage();
		const firstDisk = createDisk([firstRuntime.extension], clock, sharedStorage);
		const crashed = await inProcess(firstDisk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
			const convId = (await harness.root(context)).id;
			await firstRuntime
				.instance(harness, convId)
				.enqueue({ requestId: "cfg1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
			await runReady();
		});
		if (crashed !== "crashed" || firstPort.dispatches.length !== 0) {
			continue;
		}
		const secondPort = scriptedAgentPort();
		const secondBound = bindLoweredNet(
			lowered,
			{
				review: {
					driver: "agent",
					config: {
						prompt: "New {{x}}",
						conversationId: "new-conv",
						profile: "new-profile",
						timeoutMs: 1_000,
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock, agentPort: secondPort },
		);
		const secondRuntime = createRuntime({
			name: "agent-reopen-cfg",
			nonce: `arc-reopen-${String(commitIndex)}`,
			net: secondBound.net,
			executions: secondBound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const secondDisk = createDisk([secondRuntime.extension], clock, sharedStorage);
		const reopened = await secondDisk.open();
		const convId = (await reopened.harness.root(context)).id;
		const pending = await listPendingOps(reopened.harness, convId, context);
		if (pending.length === 1) {
			onTestFinished(() => reopened.harness.close(context));
			await reopened.runReady();
			expect(secondPort.dispatches).toHaveLength(1);
			expect(secondPort.dispatches[0]).toMatchObject({
				kind: "send",
				conversationId: "orig-conv",
				profile: "orig-profile",
			});
			clock.moveTo(1_000);
			await reopened.runReady();
			expect(await listPendingOps(reopened.harness, convId, context)).toStrictEqual([]);
			expect((await secondRuntime.instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
				[placeId("changes")]: ["pr-1"],
			});
			expect(secondDisk.reports()).toStrictEqual([]);
			return;
		}
		await reopened.harness.close(context);
	}
	throw new Error("expected crash after prepare before dispatch");
}

async function verifyFaultedTaskReconciliation(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Fault {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: scriptedAgentPort() },
	);
	const { disk, runtime } = createRuntimeDisk(
		(nonce) =>
			createRuntime({
				name: "agent-fault-reconcile",
				nonce: `afr-${nonce}`,
				net: bound.net,
				executions: bound.executions,
				policy: definitionOrder,
				clock,
				startLimit: 10,
			}),
		clock,
	);
	const { convId, op } = await parkAgentOpForFault(disk, runtime);
	// Advance past deadline, then cut off the task 6 times (wake at commit 1, then 5 restarts at commit 2)
	// so Pi Durable hits restartLimit=5 and ends the task faulted without running settlePendingOp.
	clock.moveTo(2_000);
	await exhaustTaskRestarts(disk);
	await assertFaultedGhostReconciled(disk, convId, op.taskId, op.operationId);
}

async function parkAgentOpForFault(
	disk: ReturnType<typeof createDisk>,
	runtime: () => ReturnType<typeof createRuntime>,
): Promise<{
	readonly convId: Parameters<typeof listPendingOps>[1];
	readonly op: NonNullable<Awaited<ReturnType<typeof listPendingOps>>[number]>;
}> {
	const proc1 = await disk.open();
	const convId = (await proc1.harness.root(context)).id;
	await runtime()
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "f1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	await proc1.harness.close(context);
	if (op === undefined) {
		throw new Error("expected active op");
	}
	return { convId, op };
}

async function exhaustTaskRestarts(disk: ReturnType<typeof createDisk>): Promise<void> {
	for (let attempt = 0; attempt < 6; attempt += 1) {
		const res = await inProcess(disk, { crashAtCommit: attempt === 0 ? 1 : 2 }, async ({ runReady }) => {
			await runReady();
		});
		expect(res).toBe("crashed");
	}
}

async function assertFaultedGhostReconciled(
	disk: ReturnType<typeof createDisk>,
	convId: Parameters<typeof listPendingOps>[1],
	taskId: NonNullable<Awaited<ReturnType<typeof listPendingOps>>[number]>["taskId"],
	opId: OperationId,
): Promise<void> {
	const finalProc = await disk.open();
	onTestFinished(() => finalProc.harness.close(context));
	await finalProc.runReady();
	expect(await finalProc.harness.getTask(taskId, context)).toMatchObject({
		state: { status: "terminal", outcome: { status: "faulted" } },
	});
	// Raw PendingOpsDoc still has the ghost entry, yet listPendingOps filters it out!
	const rawBefore = await finalProc.harness.snapshot(PendingOpsDoc, convId, context);
	expect(Object.hasOwn(rawBefore?.ops ?? {}, opId)).toBe(true);
	expect(await listPendingOps(finalProc.harness, convId, context)).toStrictEqual([]);

	// deliverAgentResult returns closed AND reconciles the ghost entry out of PendingOpsDoc!
	expect(await deliverAgentResult(finalProc.harness, convId, opId, { variant: "ok" }, context)).toStrictEqual({
		accepted: false,
		status: "closed",
	});
	const rawAfter = await finalProc.harness.snapshot(PendingOpsDoc, convId, context);
	expect(rawAfter?.ops).toStrictEqual({});
	expect(rawAfter?.settled[opId]).toBeTypeOf("number");
}

async function verifyCoordinatorAbortClosesAgentDelivery(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Coord {{x}}", abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: scriptedAgentPort() },
	);
	const runtime = createRuntime({
		name: "agent-coord-abort",
		nonce: "aca-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "ca1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected active agent op");
	}
	const workerTask = await harness.getTask(op.taskId, context);
	if (workerTask?.owner === undefined) {
		throw new Error("expected coordinator owner task");
	}
	// Mark coordinator for abort BEFORE abort propagates to the worker child!
	expect(await harness.abortTask(workerTask.owner, context)).toBe("marked");
	expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: false,
		status: "closed",
	});
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPreDeadlineRecoveryDoesNotRepeatDispatch(lowered: LoweredNet): Promise<void> {
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	for (let commitIndex = 1; commitIndex <= 12; commitIndex += 1) {
		const runState = { spawnCount: 0, delivered: false };
		const port: AgentPort = {
			// Intentionally forgets external handles to prove PendingOpsDoc prevents duplicate dispatch before deadline!
			findByOperationId: () => Promise.resolve(undefined),
			spawn: async (req) => {
				runState.spawnCount += 1;
				if (holder.harness !== undefined && !runState.delivered) {
					const res = await deliverAgentResult(
						holder.harness,
						req.instanceId,
						operationId(req.operationId),
						{ variant: "ok" },
						context,
					);
					runState.delivered = res.accepted;
				}
				return { conversationId: externalConversationId(`pre-dl-${String(runState.spawnCount)}`) };
			},
			send: (req) => Promise.resolve({ conversationId: req.conversationId }),
		};
		const clock = createClock(0);
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "PreDl {{x}}", timeoutMs: 2_000 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "agent-predl-nodup",
					nonce: `apn-${String(commitIndex)}-${nonce}`,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const crashed = await inProcess(disk, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
			holder.harness = harness;
			const convId = (await harness.root(context)).id;
			await runtime()
				.instance(harness, convId)
				.enqueue({ requestId: "pd1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
			await runReady();
		});
		if (crashed === "crashed" && runState.delivered) {
			// Reopen BEFORE deadline (clock is still 0 < 2_000) with fresh runtime + unique nonce!
			const reopened = await disk.open();
			holder.harness = reopened.harness;
			onTestFinished(() => reopened.harness.close(context));
			const convId = (await reopened.harness.root(context)).id;
			await reopened.runReady();
			expect(runState.spawnCount).toBe(1);
			expect(await listPendingOps(reopened.harness, convId, context)).toStrictEqual([]);
			expect((await runtime().instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
				[placeId("approved")]: ["pr-1"],
			});
			return;
		}
	}
	throw new Error("expected crash after pre-deadline delivery");
}

async function verifyMultiRuntimeAndFailClosedAgentValidation(): Promise<void> {
	const numColour: ColourSet = { name: "Score", contains: (token) => typeof token === "number" };
	const enumColour: ColourSet = { name: "Priority", contains: (token) => token === "high" || token === "low" };
	const inPlace: Place = { id: placeId("in_s"), colourSet: { name: "Item", contains: (t) => t === "x" } };
	const outNum: Place = { id: placeId("out_s"), colourSet: numColour };
	const outEnum: Place = { id: placeId("out_e"), colourSet: enumColour };
	const makeTransition = (colour: ColourSet, out: Place): HandlerTransition => ({
		id: transitionId("score_agent"),
		variables: { x: inPlace.colourSet },
		guard: () => true,
		inputs: [{ place: inPlace, variables: ["x"] }],
		variants: { score: { value: colour, outputs: [{ place: out, expression: (_b, v) => [v] }] } },
	});
	const t1 = makeTransition(numColour, outNum);
	const t2 = makeTransition(enumColour, outEnum);
	const clock = createClock(0);
	const bindOne = (
		t: HandlerTransition,
		out: Place,
		nonce: string,
	): { readonly rt: ReturnType<typeof createRuntime>; readonly disk: ReturnType<typeof createDisk> } => {
		const exec = agentDriver.bind(
			t,
			{ prompt: "Score {{x}}" },
			{ namespace: "shared-agent-ns", clock, agentPort: scriptedAgentPort() },
		);
		const rt = createRuntime({
			name: `agent-iso-${nonce}`,
			nonce,
			net: { places: [inPlace, out], transitions: [] },
			executions: [exec],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		return { rt, disk: createDisk([rt.extension], clock) };
	};
	const first = bindOne(t1, outNum, "ai-1");
	const second = bindOne(t2, outEnum, "ai-2");
	const p1 = await first.disk.open();
	const p2 = await second.disk.open();
	onTestFinished(() => p1.harness.close(context));
	onTestFinished(() => p2.harness.close(context));
	const c1 = (await p1.harness.root(context)).id;
	const c2 = (await p2.harness.root(context)).id;
	await first.rt.instance(p1.harness, c1).enqueue({ requestId: "s1", tokens: { [inPlace.id]: ["x"] } }, context);
	await second.rt.instance(p2.harness, c2).enqueue({ requestId: "s2", tokens: { [inPlace.id]: ["x"] } }, context);
	await p1.runReady();
	await p2.runReady();
	const op1 = (await listPendingOps(p1.harness, c1, context))[0];
	const op2 = (await listPendingOps(p2.harness, c2, context))[0];
	if (op1 === undefined || op2 === undefined) {
		throw new Error("expected pending score ops");
	}
	expect(op1.variantSchemas).toBeUndefined();
	// Without options.transition, non-UNIT variants fail closed and leave the signal slot open!
	expect(
		await deliverAgentResult(p1.harness, c1, op1.operationId, { variant: "score", value: 42 }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(
			p2.harness,
			c2,
			op2.operationId,
			{ variant: "score", value: "invalid-priority" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// With options.transition, each runtime validates strictly against its own ColourSet without collision.
	expect(
		await deliverAgentResult(p1.harness, c1, op1.operationId, { variant: "score", value: "high" }, context, {
			transition: t1,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(p1.harness, c1, op1.operationId, { variant: "score", value: 42 }, context, {
			transition: t1,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await p1.runReady();
	expect((await first.rt.instance(p1.harness, c1).state(context)).marking).toStrictEqual({ [outNum.id]: [42] });

	expect(
		await deliverAgentResult(p2.harness, c2, op2.operationId, { variant: "score", value: 42 }, context, {
			transition: t2,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(p2.harness, c2, op2.operationId, { variant: "score", value: "high" }, context, {
			transition: t2,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await p2.runReady();
	expect((await second.rt.instance(p2.harness, c2).state(context)).marking).toStrictEqual({ [outEnum.id]: ["high"] });
	expect(first.disk.reports()).toStrictEqual([]);
	expect(second.disk.reports()).toStrictEqual([]);
}

async function verifyScriptedSettlePendingRequiresDispatchEvidence(lowered: LoweredNet): Promise<void> {
	for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
		if (await tryVerifyPreDispatchAtCommit(lowered, commitIndex)) {
			return;
		}
	}
	throw new Error("expected crash between prepare and dispatch");
}

async function tryVerifyPreDispatchAtCommit(lowered: LoweredNet, commitIndex: number): Promise<boolean> {
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const firstPort = scriptedAgentPort({
		steps: [{ transition: transitionId("review"), result: { variant: "ok" } }],
	});
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "PreDispatch {{x}}", conversationId: "pre-conv" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: firstPort },
	);
	const rt1 = createRuntime({
		name: "agent-pre-dispatch",
		nonce: `apd1-${String(commitIndex)}`,
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const crashed = await inProcess(disk1, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
		const convId = (await harness.root(context)).id;
		await rt1
			.instance(harness, convId)
			.enqueue({ requestId: "pd-ev-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
	});
	if (crashed !== "crashed" || firstPort.dispatches.length > 0) {
		return false;
	}
	return verifyColdPreDispatchSettle(lowered, commitIndex, clock, sharedStorage);
}

async function verifyColdPreDispatchSettle(
	lowered: LoweredNet,
	commitIndex: number,
	clock: ReturnType<typeof createClock>,
	sharedStorage: MemoryStorage,
): Promise<boolean> {
	const coldPort = scriptedAgentPort({
		steps: [{ transition: transitionId("review"), result: { variant: "ok" } }],
	});
	const bound2 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "PreDispatch {{x}}", conversationId: "pre-conv" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: coldPort },
	);
	const rt2 = createRuntime({
		name: "agent-pre-dispatch",
		nonce: `apd2-${String(commitIndex)}`,
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const reopened = await disk2.open();
	const convId = (await reopened.harness.root(context)).id;
	const pending = await listPendingOps(reopened.harness, convId, context);
	const firstPending = pending[0];
	if (pending.length !== 1 || firstPending === undefined || firstPending.dispatched === true) {
		await reopened.harness.close(context);
		return false;
	}
	onTestFinished(() => reopened.harness.close(context));
	// Even though config.conversationId is pre-populated in PendingOpsDoc, dispatch has NOT run yet!
	expect(firstPending.conversationId).toBe("pre-conv");
	expect(await coldPort.settlePending(reopened.harness, convId, context)).toStrictEqual([]);
	expect(coldPort.dispatches).toHaveLength(0);
	// Once runReady() runs dispatch, settlePending() settles cleanly.
	await reopened.runReady();
	expect(coldPort.dispatches).toHaveLength(1);
	const settled = await coldPort.settlePending(reopened.harness, convId, context);
	expect(settled).toHaveLength(1);
	expect(settled[0]?.delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await reopened.runReady();
	expect((await rt2.instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk2.reports()).toStrictEqual([]);
	return true;
}

function delayedPendingOpsStorage(
	backing: MemoryStorage,
	onSnapshotEntered: () => void,
	waitForRelease: Promise<void>,
): Storage {
	let intercepted = false;
	const findDocument = async (
		address: DocumentAddress,
		at: DocumentPoint,
		callContext: Context,
	): Promise<DocumentRecord | undefined> => {
		if (!intercepted && address.kind === PendingOpsDoc.definition.kind) {
			intercepted = true;
			onSnapshotEntered();
			await waitForRelease;
		}
		return backing.findDocument(address, at, callContext);
	};
	return new Proxy(backing, {
		get: (target, key): unknown => {
			if (key === "findDocument") {
				return findDocument;
			}
			const member: unknown = Reflect.get(target, key, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
}

async function verifyDelayedSnapshotAbortDoesNotStallUntilDeadline(lowered: LoweredNet): Promise<void> {
	await verifyAbortDuringPendingDispatchSnapshotDirectly(lowered);
	for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
		if (await tryVerifyDelayedSnapshotAtCommit(lowered, commitIndex)) {
			return;
		}
	}
	throw new Error("expected crash between prepare and delayed snapshot");
}

async function verifyAbortDuringPendingDispatchSnapshotDirectly(lowered: LoweredNet): Promise<void> {
	const handler = lowered.handlers[0];
	if (handler === undefined) {
		throw new Error("expected review handler");
	}
	const portCalls = { lookups: 0, spawns: 0 };
	const hangingPort: AgentPort = {
		findByOperationId: (_id, _op, signal) => {
			portCalls.lookups += 1;
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		},
		spawn: (_req, signal) => {
			portCalls.spawns += 1;
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const exec = agentDriver.bind(
		handler,
		{ prompt: "DirectSnap {{x}}", timeoutMs: 60_000 },
		{ namespace: "direct-snap", clock: createClock(0), agentPort: hangingPort },
	);
	const dispatchTask = exec.extension.tasks?.[1];
	if (dispatchTask === undefined) {
		throw new Error("expected agent-dispatch child task");
	}
	const abortController = new AbortController();
	let timerArmed = false;
	let timerDisarmed = false;
	let commitCalls = 0;
	const idSource = new MemoryStorage();
	const convId: ConversationId = await idSource.mintId<ConversationId>();
	const taskId: TaskId<null> = await idSource.mintId<TaskId<null>>();
	const parentTaskId: TaskId = await idSource.mintId<TaskId>();
	let releasePendingSnapshot = (): void => undefined;
	const pendingSnapshotGate = new Promise<void>((resolve) => {
		releasePendingSnapshot = resolve;
	});
	const fakeRuntime: Pick<
		TaskRuntime<unknown, { readonly phase: "run" }, unknown, object>,
		"taskId" | "conversationId" | "signal" | "snapshot" | "setTimer" | "commit"
	> = {
		taskId,
		conversationId: convId,
		signal: abortController.signal,
		snapshot: async () => {
			// Abort fires while the async snapshot read is STILL in flight (unsettled until after runPhase returns!).
			abortController.abort("aborted");
			await pendingSnapshotGate;
			return {
				ops: {
					"review/1": {
						operationId: "review/1",
						taskId: parentTaskId,
						instanceId: convId,
						transition: handler.id,
						kind: "agent",
						allowedVariants: ["ok"],
						createdAt: 0,
					},
				},
				settled: {},
			};
		},
		setTimer: () => {
			timerArmed = true;
			return () => {
				timerDisarmed = true;
			};
		},
		commit: () => {
			commitCalls += 1;
			return Promise.resolve();
		},
	};
	const fakeRunning: Pick<RunningTask<unknown, { readonly phase: "run" }, unknown>, "input" | "state"> = {
		input: {
			parentTaskId,
			operationId: "review/1",
			transition: handler.id,
			binding: { x: "pr-1" },
			prompt: "DirectSnap pr-1",
			allowedVariants: ["ok"],
			deadlineAt: 60_000,
		},
		state: { status: "running", checkpoint: { phase: "run" } },
	};
	// Must return immediately while snapshot is still pending, without firing the 60s timer or invoking port/commit.
	const runPhase = extractRunPhase(dispatchTask.definition.phases);
	try {
		await runPhase(fakeRunning, fakeRuntime, context);
	} finally {
		releasePendingSnapshot();
	}
	expect(timerArmed).toBe(true);
	expect(timerDisarmed).toBe(true);
	expect(portCalls).toStrictEqual({ lookups: 0, spawns: 0 });
	expect(commitCalls).toBe(0);
}

type DispatchRunPhase = (running: unknown, runtime: unknown, callContext: Context) => Promise<void>;

function isDispatchRunPhase(value: unknown): value is DispatchRunPhase {
	return typeof value === "function";
}

function extractRunPhase(phases: Readonly<Record<string, unknown>>): DispatchRunPhase {
	const phase = phases.run;
	if (!isDispatchRunPhase(phase)) {
		throw new Error("expected run phase on dispatch task");
	}
	return phase;
}

async function tryVerifyDelayedSnapshotAtCommit(lowered: LoweredNet, commitIndex: number): Promise<boolean> {
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const portCalls = { lookups: 0, spawns: 0 };
	const hangingPort: AgentPort = {
		findByOperationId: (_id, _op, signal) => {
			portCalls.lookups += 1;
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		},
		spawn: (_req, signal) => {
			portCalls.spawns += 1;
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					reject(new Error("aborted"));
				});
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{
			review: {
				driver: "agent",
				config: { prompt: "DelayedSnap {{x}}", timeoutMs: 60_000, abortVariant: "aborted" },
			},
		},
		createDefaultDriverRegistry(),
		{ clock, agentPort: hangingPort },
	);
	const rt1 = createRuntime({
		name: "agent-delayed-snap",
		nonce: `ads1-${String(commitIndex)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const crashed = await inProcess(disk1, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
		const convId = (await harness.root(context)).id;
		await rt1
			.instance(harness, convId)
			.enqueue({ requestId: "ds-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
	});
	if (crashed !== "crashed" || portCalls.lookups > 0) {
		return false;
	}
	const probe = await createDisk([rt1.extension], clock, sharedStorage).open();
	const convId = (await probe.harness.root(context)).id;
	const pending = await listPendingOps(probe.harness, convId, context);
	await probe.harness.close(context);
	const firstPending = pending[0];
	if (pending.length !== 1 || firstPending === undefined) {
		return false;
	}
	await runDelayedSnapshotAbortCheck(
		bound,
		commitIndex,
		clock,
		sharedStorage,
		convId,
		firstPending.operationId,
		portCalls,
	);
	return true;
}

async function runDelayedSnapshotAbortCheck(
	bound: ReturnType<typeof bindLoweredNet>,
	commitIndex: number,
	clock: ReturnType<typeof createClock>,
	sharedStorage: MemoryStorage,
	convId: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"]["root"]>>["id"],
	opId: string,
	portCalls: { readonly lookups: number; readonly spawns: number },
): Promise<void> {
	let notifySnapshot = (): void => undefined;
	const snapshotEntered = new Promise<void>((resolve) => {
		notifySnapshot = resolve;
	});
	let releaseSnapshot = (): void => undefined;
	const waitForRelease = new Promise<void>((resolve) => {
		releaseSnapshot = resolve;
	});
	const delayedBacking = delayedPendingOpsStorage(sharedStorage, notifySnapshot, waitForRelease);
	const rt2 = createRuntime({
		name: "agent-delayed-snap",
		nonce: `ads2-${String(commitIndex)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, delayedBacking);
	const reopened = await disk2.open();
	onTestFinished(() => {
		releaseSnapshot();
		return reopened.harness.close(context);
	});
	const drainPromise = reopened.runReady();
	await snapshotEntered;
	const abortPromise = rt2.instance(reopened.harness, convId).abort(opId, context);
	releaseSnapshot();
	expect(await abortPromise).toBe("marked");
	await drainPromise;
	expect(clock.now()).toBe(0);
	expect(portCalls.spawns).toBe(0);
	expect((await rt2.instance(reopened.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("cancelled")]: ["pr-1"],
	});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyScriptedStoreSetMustResolveBeforeSettlement(lowered: LoweredNet): Promise<void> {
	let notifySetEntered = (): void => undefined;
	const setEntered = new Promise<void>((resolve) => {
		notifySetEntered = resolve;
	});
	let rejectSet = (_error: Error): void => undefined;
	const setGate = new Promise<void>((_resolve, reject) => {
		rejectSet = reject;
	});
	const dirtyHandles = new Map<string, AgentDispatchHandle>();
	const failingStore: ScriptedAgentStore = {
		get: (key) => dirtyHandles.get(key),
		set: async (key, handle) => {
			// Expose uncommitted handle via get() while set() is in-flight to verify pendingWrites blocks dirty reads!
			dirtyHandles.set(key, handle);
			notifySetEntered();
			try {
				await setGate;
				return handle;
			} catch (error: unknown) {
				dirtyHandles.delete(key);
				throw error;
			}
		},
	};
	const port = scriptedAgentPort({
		store: failingStore,
		steps: [{ transition: transitionId("review"), result: { variant: "ok" } }],
	});
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "StoreFail {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const rt = createRuntime({
		name: "agent-store-fail",
		nonce: "asf-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([rt.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await rt.instance(harness, convId).enqueue({ requestId: "sf-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = runReady();
	await setEntered;
	// While store.set() is still pending, settlePending() must NOT settle the op!
	expect(await port.settlePending(harness, convId, context)).toStrictEqual([]);
	expect(port.dispatches).toHaveLength(0);
	// Reject store.set(); handle must never be published in memory, and settlePending() stays empty.
	rejectSet(new Error("store write failed"));
	await draining;
	expect(port.dispatches).toHaveLength(0);
	expect(await port.settlePending(harness, convId, context)).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);

	await verifyEpochProtectsStoreGetWhenWriteStartsMidRead();
	await verifySuspendedCanceledWriteDoesNotOverwriteRetryWinner(lowered);
}

async function verifyEpochProtectsStoreGetWhenWriteStartsMidRead(): Promise<void> {
	// 2 & 8a: Shared per-store write tracker blocks cross-port uncommitted reads AND epoch catches reads returning AFTER rollback!
	const dirty = new Map<string, AgentDispatchHandle>();
	let notifyGetEntered = (): void => undefined;
	const getEntered = new Promise<void>((resolve) => {
		notifyGetEntered = resolve;
	});
	let releaseGetAfterRollback = (): void => undefined;
	const getAfterRollbackGate = new Promise<void>((resolve) => {
		releaseGetAfterRollback = resolve;
	});
	let rejectSet = (_err: Error): void => undefined;
	const setGate = new Promise<void>((_resolve, reject) => {
		rejectSet = reject;
	});
	let notifyWriteStarted = (): void => undefined;
	const writeStarted = new Promise<void>((resolve) => {
		notifyWriteStarted = resolve;
	});
	let captureStaleOnNextGet = true;
	let staleCaptured: AgentDispatchHandle | undefined;
	const store: ScriptedAgentStore = {
		get: async (key) => {
			if (captureStaleOnNextGet) {
				captureStaleOnNextGet = false;
				notifyGetEntered();
				await getAfterRollbackGate;
				// Return the stale handle captured during the write AFTER pendingWrites is already empty again!
				return staleCaptured;
			}
			return dirty.get(key);
		},
		set: async (key, handle) => {
			dirty.set(key, handle);
			staleCaptured = handle;
			notifyWriteStarted();
			try {
				await setGate;
				return handle;
			} catch (error: unknown) {
				dirty.delete(key);
				throw error;
			}
		},
	};
	const port1 = scriptedAgentPort({ store });
	const port2 = scriptedAgentPort({
		store,
		steps: [{ transition: transitionId("review"), result: { variant: "ok" } }],
	});
	const idSource = new MemoryStorage();
	const convId = await idSource.mintId<ConversationId>();
	// 1. Port 2 starts findByOperationId BEFORE port 1's write begins; pauses inside store.get().
	const epochLookup = port2.findByOperationId(convId, operationId("review/1"), new AbortController().signal);
	await getEntered;
	// 2. Port 1 starts spawn and explicitly enters store.set() where the dirty handle is visible in `dirty`.
	const spawnPromise = port1.spawn(
		{
			instanceId: convId,
			operationId: operationId("review/1"),
			transition: transitionId("review"),
			binding: { x: "pr-1" },
			prompt: "MidRead",
			allowedVariants: ["ok"],
		},
		new AbortController().signal,
	);
	spawnPromise.catch(() => undefined);
	await writeStarted;
	// 3. Cross-port read while port 1's write is STILL in-flight (and dirty.has(key) is true!) must see undefined via shared WeakMap pendingWrites!
	expect(await port2.findByOperationId(convId, operationId("review/1"), new AbortController().signal)).toBeUndefined();
	// 4. Reject port 1's write so pendingWrites is EMPTY again, THEN let port 2's earlier store.get() return the stale handle!
	//    ONLY the epoch check catches this (removing the epoch comparison would return staleCaptured and fail!).
	rejectSet(new Error("aborted write"));
	await expect(spawnPromise).rejects.toThrow("aborted write");
	releaseGetAfterRollback();
	expect(await epochLookup).toBeUndefined();
}

async function verifySuspendedCanceledWriteDoesNotOverwriteRetryWinner(lowered: LoweredNet): Promise<void> {
	// 1b: Atomic insert-if-absent store prevents a suspended canceled store.set("scripted-conv-1") from overwriting retry's "scripted-conv-2".
	const committed = new Map<string, AgentDispatchHandle>();
	let nextIdCounter = 0;
	let firstWriteStarted = false;
	let notifyFirstWrite = (): void => undefined;
	const firstWriteEntered = new Promise<void>((resolve) => {
		notifyFirstWrite = resolve;
	});
	let releaseFirstWrite = (): void => undefined;
	const firstWriteGate = new Promise<void>((resolve) => {
		releaseFirstWrite = resolve;
	});
	const atomicStore: ScriptedAgentStore = {
		get: (key) => committed.get(key),
		set: async (key, handle) => {
			if (!firstWriteStarted) {
				firstWriteStarted = true;
				notifyFirstWrite();
				await firstWriteGate;
			}
			const existing = committed.get(key);
			if (existing !== undefined) {
				return existing;
			}
			committed.set(key, handle);
			return handle;
		},
		nextId: () => {
			nextIdCounter += 1;
			return nextIdCounter;
		},
	};
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const port1 = scriptedAgentPort({ store: atomicStore });
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "AtomicSet {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port1 },
	);
	const rt1 = createRuntime({
		name: "agent-atomic-set",
		nonce: "aas-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const proc1 = await createDisk([rt1.extension], clock, sharedStorage).open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "as-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const run1 = proc1.runReady();
	await firstWriteEntered;
	// Close proc1 while store.set("scripted-conv-1") is suspended.
	await proc1.harness.close(context);
	await run1.catch(() => undefined);

	// Reopen in proc2 with port2; retry allocates id #2 and atomically inserts "scripted-conv-2".
	const port2 = scriptedAgentPort({ store: atomicStore });
	const bound2 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "AtomicSet {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port2 },
	);
	const rt2 = createRuntime({
		name: "agent-atomic-set",
		nonce: "aas-2",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.runReady();

	// Release suspended canceled store.set("scripted-conv-1") AFTER retry persisted "scripted-conv-2"!
	releaseFirstWrite();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	const op = (await listPendingOps(proc2.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op after retry");
	}
	expect(op.conversationId).toBe("scripted-conv-2");
	await assertWinnerPreservedAcrossThirdPort(atomicStore, convId, op.operationId);
	expect(port1.dispatches).toHaveLength(0);
	expect(disk2.reports()).toStrictEqual([]);
}

async function assertWinnerPreservedAcrossThirdPort(
	atomicStore: ScriptedAgentStore,
	convId: ConversationId,
	opId: OperationId,
): Promise<void> {
	// Verify with a 3rd fresh port reading directly from atomicStore that "scripted-conv-2" was NEVER overwritten!
	const port3 = scriptedAgentPort({ store: atomicStore });
	expect(await port3.findByOperationId(convId, opId, new AbortController().signal)).toStrictEqual({
		conversationId: "scripted-conv-2",
	});
	// 8b: A losing atomic insert must adopt the winning handle returned by store.set() (not its own candidate id)!
	const losingSpawn = await port3.spawn(
		{
			instanceId: convId,
			operationId: opId,
			transition: transitionId("review"),
			binding: { x: "pr-1" },
			prompt: "LosingRetry",
			allowedVariants: ["ok"],
		},
		new AbortController().signal,
	);
	expect(losingSpawn).toStrictEqual({ conversationId: "scripted-conv-2" });
	expect(port3.dispatches[0]?.conversationId).toBe("scripted-conv-2");
}

async function verifyDelayedNextIdAbortAcrossRestartDoesNotPublishSecondDispatch(lowered: LoweredNet): Promise<void> {
	const persisted = new Map<string, AgentDispatchHandle>();
	let nextIdCounter = 0;
	let notifyFirstNextId = (): void => undefined;
	const firstNextIdEntered = new Promise<void>((resolve) => {
		notifyFirstNextId = resolve;
	});
	let releaseFirstNextId = (): void => undefined;
	const firstNextIdGate = new Promise<void>((resolve) => {
		releaseFirstNextId = resolve;
	});
	const sharedStore: ScriptedAgentStore = {
		get: (key) => persisted.get(key),
		set: (key, handle) => {
			const existing = persisted.get(key);
			if (existing !== undefined) {
				return existing;
			}
			persisted.set(key, handle);
			return handle;
		},
		nextId: async () => {
			nextIdCounter += 1;
			const allocated = nextIdCounter;
			if (allocated === 1) {
				notifyFirstNextId();
				await firstNextIdGate;
			}
			return allocated;
		},
	};
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const port1 = scriptedAgentPort({ store: sharedStore });
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "DelayedNextId {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port1 },
	);
	const rt1 = createRuntime({
		name: "agent-delayed-nextid",
		nonce: "adn-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const proc1 = await disk1.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "dn-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const run1 = proc1.runReady();
	await firstNextIdEntered;
	// Close proc1 while nextId() #1 is still suspended — aborting dispatch #1's AbortSignal!
	await proc1.harness.close(context);
	await run1.catch(() => undefined);

	// Reopen in proc2 with port2; retry allocates id #2 and persists scripted-conv-2.
	const port2 = scriptedAgentPort({ store: sharedStore });
	const bound2 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "DelayedNextId {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port2 },
	);
	const rt2 = createRuntime({
		name: "agent-delayed-nextid",
		nonce: "adn-2",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.runReady();
	// Now release suspended nextId() #1; cancelled spawn #1 must NOT overwrite store or publish a second dispatch!
	releaseFirstNextId();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	expect(port1.dispatches).toHaveLength(0);
	expect(port2.dispatches).toHaveLength(1);
	const op = (await listPendingOps(proc2.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op");
	}
	expect(op.conversationId).toBe("scripted-conv-2");
	expect(await port2.findByOperationId(convId, op.operationId, new AbortController().signal)).toStrictEqual({
		conversationId: "scripted-conv-2",
	});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyDispatchFailureBeatsRawAgentSettledOnAbort(lowered: LoweredNet): Promise<void> {
	for (let commitIndex = 1; commitIndex <= 12; commitIndex += 1) {
		if (await tryVerifyDispatchFailureAbortAtCommit(lowered, commitIndex)) {
			return;
		}
	}
	throw new Error("expected crash after dispatchFailed before parent settled");
}

async function tryVerifyDispatchFailureAbortAtCommit(lowered: LoweredNet, commitIndex: number): Promise<boolean> {
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const failingPort: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: () => Promise.reject(new Error("spawn exploded")),
		send: () => Promise.reject(new Error("send exploded")),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "FailAbort {{x}}", abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: failingPort },
	);
	const rt1 = createRuntime({
		name: "agent-fail-abort",
		nonce: `afa1-${String(commitIndex)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const crashed = await inProcess(disk1, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
		const convId = (await harness.root(context)).id;
		await rt1
			.instance(harness, convId)
			.enqueue({ requestId: "fa-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
	});
	if (crashed !== "crashed") {
		return false;
	}
	const rt2 = createRuntime({
		name: "agent-fail-abort",
		nonce: `afa2-${String(commitIndex)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const paused = await disk2.open();
	const convId = (await paused.harness.root(context)).id;
	const pending = await listPendingOps(paused.harness, convId, context);
	const op = pending[0];
	if (pending.length !== 1 || op?.dispatchFailed !== true) {
		await paused.harness.close(context);
		return false;
	}
	onTestFinished(() => paused.harness.close(context));
	// Inject a raw AgentSettled signal AND mark abort on paused harness; prioritizedFallback must still fail the op!
	await paused.harness.signal(op.taskId, AgentSettled, op.operationId, { variant: "ok", value: null }, context);
	expect(await rt2.instance(paused.harness, convId).abort(op.operationId, context)).toBe("marked");
	await paused.runReady();
	expect(await listPendingOps(paused.harness, convId, context)).toStrictEqual([]);
	expect(await paused.harness.getTask(op.taskId, context)).toMatchObject({
		state: { status: "terminal", outcome: { status: "failed" } },
	});
	expect((await rt2.instance(paused.harness, convId).state(context)).marking[placeId("approved")]).toBeUndefined();
	expect(disk2.reports()).toStrictEqual([]);
	return true;
}

async function verifyScriptedSettlePendingSupportsTypedTransitions(): Promise<void> {
	const numColour: ColourSet = { name: "Score", contains: (token) => typeof token === "number" };
	const inPlace: Place = {
		id: placeId("in_sc"),
		colourSet: { name: "Item", contains: (t) => t === "a" || t === "b" },
	};
	const outPlace: Place = { id: placeId("out_sc"), colourSet: numColour };
	const transition: HandlerTransition = {
		id: transitionId("score_typed"),
		variables: { x: inPlace.colourSet },
		guard: () => true,
		inputs: [{ place: inPlace, variables: ["x"] }],
		variants: {
			score: { value: numColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] },
		},
	};
	const clock = createClock(0);
	const port = scriptedAgentPort({
		steps: [{ transition: transition.id, result: { variant: "score", value: 42 } }],
		transitions: { [transition.id]: transition },
	});
	const exec = agentDriver.bind(
		transition,
		{ prompt: "Score {{x}}" },
		{ namespace: "typed-scripted", clock, agentPort: port },
	);
	const rt = createRuntime({
		name: "typed-scripted",
		nonce: "ts-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([rt.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	// 1. Constructor-level transitions option settles numeric 42 cleanly.
	await rt.instance(harness, convId).enqueue({ requestId: "t1", tokens: { [inPlace.id]: ["a"] } }, context);
	await runReady();
	const s1 = await port.settlePending(harness, convId, context);
	expect(s1).toHaveLength(1);
	expect(s1[0]?.delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	// 2. Per-call transitions override settles numeric 42 cleanly even when port had no default transitions.
	const portNoDefaults = scriptedAgentPort({
		steps: [{ transition: transition.id, result: { variant: "score", value: 99 } }],
	});
	await rt.instance(harness, convId).enqueue({ requestId: "t2", tokens: { [inPlace.id]: ["b"] } }, context);
	await runReady();
	const s2 = await portNoDefaults.settlePending(harness, convId, context, {
		transitions: { [transition.id]: transition },
	});
	expect(s2).toHaveLength(1);
	expect(s2[0]?.delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await rt.instance(harness, convId).state(context)).marking).toStrictEqual({ [outPlace.id]: [42, 99] });
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyConcurrentAgentAbortDeliverRace(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const port = scriptedAgentPort();
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Race {{x}}", abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const { disk, runtime: rt } = createRuntimeDisk(
		(nonce) =>
			createRuntime({
				name: "agent-concurrent-race",
				nonce: `acr-${nonce}`,
				net: bound.net,
				executions: bound.executions,
				policy: definitionOrder,
				clock,
				startLimit: 10,
			}),
		clock,
	);
	const proc1 = await disk.open();
	onTestFinished(() => proc1.harness.close(context));
	const convId = (await proc1.harness.root(context)).id;
	const instance = rt().instance(proc1.harness, convId);
	await instance.enqueue({ requestId: "r1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op1 = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op1 === undefined) {
		throw new Error("expected pending agent op1");
	}
	const [delivery1, abort1] = await Promise.all([
		deliverAgentResult(proc1.harness, convId, op1.operationId, { variant: "ok", summary: "kept" }, context),
		instance.abort(op1.operationId, context),
	]);
	await proc1.runReady();
	expect(["marked", "terminal"]).toContain(abort1);
	const state1 = await instance.state(context);
	if (delivery1.accepted) {
		expect(state1.marking).toStrictEqual({ [placeId("approved")]: ["pr-1"] });
	} else {
		expect(delivery1).toStrictEqual({ accepted: false, status: "closed" });
		expect(state1.marking).toStrictEqual({ [placeId("cancelled")]: ["pr-1"] });
	}
	await verifyPausedAgentDeliverThenAbort(rt, disk, proc1, convId);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPausedAgentDeliverThenAbort(
	rt: () => ReturnType<typeof createRuntime>,
	disk: ReturnType<typeof createDisk>,
	proc1: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>,
	convId: ConversationId,
): Promise<void> {
	// Deterministic deliver-first then abort-before-settle on a paused reopened Harness must keep the acknowledged delivery!
	await rt()
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "r2", tokens: { [placeId("ready")]: ["pr-2"] } }, context);
	await proc1.runReady();
	const op2 = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op2 === undefined) {
		throw new Error("expected pending agent op2");
	}
	await proc1.harness.close(context);
	const paused = await disk.open();
	onTestFinished(() => paused.harness.close(context));
	const pausedHost = {
		commit: paused.harness.commit.bind(paused.harness),
		snapshot: paused.harness.snapshot.bind(paused.harness),
		getTask: paused.harness.getTask.bind(paused.harness),
		resume: () => undefined,
	};
	const delivered = await deliverAgentResult(
		pausedHost,
		convId,
		op2.operationId,
		{ variant: "ok", summary: "delivered-before-abort" },
		context,
	);
	expect(delivered).toStrictEqual({ accepted: true, status: "delivered" });
	expect(await rt().instance(paused.harness, convId).abort(op2.operationId, context)).toBe("marked");
	await paused.runReady();
	expect((await rt().instance(paused.harness, convId).state(context)).marking[placeId("approved")]).toContain("pr-2");
	const doc2 = await paused.harness.snapshot(PendingOpsDoc, convId, context);
	expect(doc2?.settledMeta?.[op2.operationId]).toStrictEqual({
		settledAt: 0,
		variant: "ok",
		summary: "delivered-before-abort",
	});
}

async function verifyScriptedStoreWithoutNextIdProducesUniqueIdsAcrossRestart(lowered: LoweredNet): Promise<void> {
	const persisted = new Map<string, AgentDispatchHandle>();
	const storeWithoutNextId: ScriptedAgentStore = {
		get: (key) => persisted.get(key),
		set: (key, handle) => {
			const existing = persisted.get(key);
			if (existing !== undefined) {
				return existing;
			}
			persisted.set(key, handle);
			return handle;
		},
	};
	const runTwoAcrossRestart = async (store: ScriptedAgentStore | undefined, label: string): Promise<void> => {
		const clock = createClock(0);
		const sharedStorage = new MemoryStorage();
		const runOne = async (nonce: string, reqId: string, item: "pr-1" | "pr-2"): Promise<string> => {
			const port = scriptedAgentPort({
				...(store !== undefined ? { store } : {}),
				steps: [{ transition: transitionId("review"), result: { variant: "ok" } }],
			});
			const bound = bindLoweredNet(
				lowered,
				{ review: { driver: "agent", config: { prompt: "Restart {{x}}" } } },
				createDefaultDriverRegistry(),
				{ clock, agentPort: port },
			);
			const rt = createRuntime({
				name: `agent-uniq-${label}`,
				nonce,
				net: bound.net,
				executions: bound.executions,
				policy: definitionOrder,
				clock,
				startLimit: 10,
			});
			const disk = createDisk([rt.extension], clock, sharedStorage);
			const proc = await disk.open();
			try {
				const convId = (await proc.harness.root(context)).id;
				await rt
					.instance(proc.harness, convId)
					.enqueue({ requestId: reqId, tokens: { [placeId("ready")]: [item] } }, context);
				await proc.runReady();
				await port.settlePending(proc.harness, convId, context);
				await proc.runReady();
				expect(disk.reports()).toStrictEqual([]);
				const dispatched = port.dispatches[0];
				if (dispatched === undefined) {
					throw new Error("expected scripted dispatch");
				}
				return dispatched.conversationId;
			} finally {
				await proc.harness.close(context);
			}
		};
		const firstConvId = await runOne(`${label}-1`, "u1", "pr-1");
		const secondConvId = await runOne(`${label}-2`, "u2", "pr-2");
		expect(firstConvId).not.toBe(secondConvId);
	};
	await runTwoAcrossRestart(storeWithoutNextId, "store");
	await runTwoAcrossRestart(undefined, "default");
}

async function verifyProtoBindingKeySurvivesRestart(): Promise<void> {
	// Own "__proto__" key in transition binding must survive PendingOpsDoc cloning and cold restart.
	const textColour: ColourSet = { name: "Text", contains: (value) => typeof value === "string" };
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const inPlace: Place = { id: placeId("in"), colourSet: textColour };
	const okPlace: Place = { id: placeId("ok_out"), colourSet: textColour };
	const failPlace: Place = { id: placeId("fail_out"), colourSet: textColour };
	const protoTokens = (b: Readonly<Record<string, unknown>>): readonly string[] => {
		const value = Object.hasOwn(b, "__proto__") ? b.__proto__ : undefined;
		return typeof value === "string" ? [value] : [];
	};
	const protoTransition: HandlerTransition = {
		id: transitionId("proto_review"),
		inputs: [{ place: inPlace, variables: ["__proto__"] }],
		variables: Object.fromEntries([["__proto__", textColour]]),
		guard: () => true,
		variants: {
			ok: {
				value: unitColour,
				outputs: [{ place: okPlace, expression: protoTokens }],
			},
			fail: {
				value: unitColour,
				outputs: [{ place: failPlace, expression: protoTokens }],
			},
		},
	};
	const clock = createClock(0);
	const backing = new MemoryStorage();
	const persisted = new Map<string, AgentDispatchHandle>();
	const store: ScriptedAgentStore = {
		get: (key) => persisted.get(key),
		set: (key, handle) => {
			persisted.set(key, handle);
			return handle;
		},
	};
	const makePort = (): ReturnType<typeof scriptedAgentPort> =>
		scriptedAgentPort({
			store,
			steps: [
				(req) =>
					Object.hasOwn(req.binding, "__proto__") && req.binding.__proto__ === "approve-proto"
						? { variant: "ok" }
						: { variant: "fail" },
			],
		});
	let activePort = makePort();
	const { disk, runtime: rt } = createRuntimeDisk(
		(nonce) => {
			activePort = makePort();
			const exec = agentDriver.bind(
				protoTransition,
				{ prompt: "Check proto binding" },
				{ namespace: "proto-test", clock, agentPort: activePort },
			);
			return createRuntime({
				name: "proto-test",
				nonce,
				net: { places: [inPlace, okPlace, failPlace], transitions: [] },
				executions: [exec],
				policy: definitionOrder,
				clock,
				startLimit: 10,
			});
		},
		clock,
		backing,
	);
	const proc1 = await disk.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt()
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "p1", tokens: { [inPlace.id]: ["approve-proto"] } }, context);
	await proc1.runReady();
	await proc1.harness.close(context);

	// Cold restart: fresh port + fresh runtime reconstructs request.binding from PendingOpsDoc.
	const proc2 = await disk.open();
	onTestFinished(() => proc2.harness.close(context));
	const settled = await activePort.settlePending(proc2.harness, convId, context);
	expect(settled).toStrictEqual([
		{ operationId: "proto_review/1", delivery: { accepted: true, status: "delivered" } },
	]);
	await proc2.runReady();
	expect((await rt().instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[okPlace.id]: ["approve-proto"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyForeignEnumVsNumericTransitionRejected(): Promise<void> {
	// Persisted variantColourNames guards options.transition against a foreign same-ID transition with Enum vs Int.
	const intColour: ColourSet = {
		name: "Int",
		contains: (value) => typeof value === "number" && Number.isInteger(value),
	};
	const enumColour: ColourSet = {
		name: "Priority",
		contains: (value) => value === "high" || value === "low",
	};
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const inPlace: Place = { id: placeId("in"), colourSet: unitColour };
	const outPlace: Place = { id: placeId("out"), colourSet: intColour };
	const numericTransition: HandlerTransition = {
		id: transitionId("score_item"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: {
			ok: { value: intColour, outputs: [{ place: outPlace, expression: (_b, value) => [value] }] },
		},
	};
	const foreignEnumTransition: HandlerTransition = {
		id: transitionId("score_item"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: {
			ok: { value: enumColour, outputs: [{ place: outPlace, expression: (_b, value) => [value] }] },
		},
	};
	const clock = createClock(0);
	const port = scriptedAgentPort();
	const exec = agentDriver.bind(
		numericTransition,
		{ prompt: "Score item" },
		{ namespace: "score-ns", clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "score-ns",
		nonce: "sn-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime.instance(harness, convId).enqueue({ requestId: "s1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending numeric op");
	}
	expect(op.variantColourNames).toStrictEqual({ ok: "Int" });
	// Foreign same-ID transition with Enum("high"|"low") must be rejected as "invalid", leaving slot open!
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "high" }, context, {
			transition: foreignEnumTransition,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// Real Int transition still succeeds afterwards!
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: 7 }, context, {
			transition: numericTransition,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({ [outPlace.id]: [7] });
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySameIdSameColourNameDifferentPredicateAgentRejected(): Promise<void> {
	// Per-binding WeakRef registry catches a foreign transition with identical ID AND identical colour-set name but different predicate!
	const abGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" || value === "B" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const inPlace: Place = { id: placeId("in"), colourSet: unitColour };
	const outPlace: Place = { id: placeId("out"), colourSet: abGrade };
	const actualTransition: HandlerTransition = {
		id: transitionId("grade_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: abGrade, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const foreignTransition: HandlerTransition = {
		id: transitionId("grade_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: zGrade, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const exec = agentDriver.bind(
		actualTransition,
		{ prompt: "Grade agent" },
		{ namespace: "grade-a", clock, agentPort: scriptedAgentPort() },
	);
	const runtime = createRuntime({
		name: "grade-a",
		nonce: "ga-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	attachDriverValidators(harness, [exec]);
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime.instance(harness, convId).enqueue({ requestId: "g1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending grade_agent op");
	}
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "Z" }, context, {
			transition: foreignTransition,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// Signal slot stays open for a valid delivery against the actual bound predicate.
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "A" }, context, {
			transition: actualTransition,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({ [outPlace.id]: ["A"] });
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyReversedRegistrationOrderAcrossProcesses(): Promise<void> {
	// 2a: Reversing workflow registration order across restart must resolve the exact workflow by task.kind, never a colliding b-1 counter!
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const makeWorkflow = (
		ns: string,
		acceptedToken: string,
		clock: ReturnType<typeof createClock>,
	): {
		readonly transition: HandlerTransition;
		readonly inPlace: Place;
		readonly outPlace: Place;
		readonly exec: ReturnType<typeof agentDriver.bind>;
	} => {
		const gradeColour: ColourSet = { name: "Grade", contains: (value) => value === acceptedToken };
		const inPlace: Place = { id: placeId("in"), colourSet: unitColour };
		const outPlace: Place = { id: placeId("out"), colourSet: gradeColour };
		const transition: HandlerTransition = {
			id: transitionId("grade_rev"),
			inputs: [{ place: inPlace, variables: ["x"] }],
			variables: { x: unitColour },
			guard: () => true,
			variants: { ok: { value: gradeColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
		};
		const exec = agentDriver.bind(
			transition,
			{ prompt: `Grade ${ns}` },
			{ namespace: ns, clock, agentPort: scriptedAgentPort() },
		);
		return { transition, inPlace, outPlace, exec };
	};
	const clock = createClock(0);
	const backing = new MemoryStorage();

	// Process 1: bind workflow A first, then workflow B. Enqueue into workflow A.
	const wfA1 = makeWorkflow("wf-rev-a", "A", clock);
	const wfB1 = makeWorkflow("wf-rev-b", "Z", clock);
	const rtA1 = createRuntime({
		name: "wf-rev-a",
		nonce: "p1-a",
		net: { places: [wfA1.inPlace, wfA1.outPlace], transitions: [] },
		executions: [wfA1.exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rtB1 = createRuntime({
		name: "wf-rev-b",
		nonce: "p1-b",
		net: { places: [wfB1.inPlace, wfB1.outPlace], transitions: [] },
		executions: [wfB1.exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const proc1 = await createDisk([rtA1.extension, rtB1.extension], clock, backing).open();
	const convId = (await proc1.harness.root(context)).id;
	await rtA1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "rev-1", tokens: { [wfA1.inPlace.id]: [null] } }, context);
	await proc1.runReady();
	const opBefore = (await listPendingOps(proc1.harness, convId, context))[0];
	if (opBefore === undefined) {
		throw new Error("expected pending wf-rev-a op");
	}
	await proc1.harness.close(context);

	// Process 2 (simulated restart): register workflow B FIRST, then workflow A SECOND (reversed order!).
	const wfB2 = makeWorkflow("wf-rev-b", "Z", clock);
	const wfA2 = makeWorkflow("wf-rev-a", "A", clock);
	const rtB2 = createRuntime({
		name: "wf-rev-b",
		nonce: "p2-b",
		net: { places: [wfB2.inPlace, wfB2.outPlace], transitions: [] },
		executions: [wfB2.exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rtA2 = createRuntime({
		name: "wf-rev-a",
		nonce: "p2-a",
		net: { places: [wfA2.inPlace, wfA2.outPlace], transitions: [] },
		executions: [wfA2.exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rtB2.extension, rtA2.extension], clock, backing);
	const proc2 = await disk2.open();
	attachDriverValidators(proc2.harness, [wfB2.exec, wfA2.exec]);
	onTestFinished(() => proc2.harness.close(context));
	// Delivering workflow B's value ("Z") against workflow A's op MUST be rejected even in reversed registration order!
	expect(
		await deliverAgentResult(proc2.harness, convId, opBefore.operationId, { variant: "ok", value: "Z" }, context, {
			transition: wfB2.transition,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// Delivering workflow A's value ("A") MUST succeed and settle cleanly!
	expect(
		await deliverAgentResult(proc2.harness, convId, opBefore.operationId, { variant: "ok", value: "A" }, context, {
			transition: wfA2.transition,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc2.runReady();
	expect((await rtA2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[wfA2.outPlace.id]: ["A"],
	});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyAgentDispatchEarlyTimerDoesNotAbortPrematurely(lowered: LoweredNet): Promise<void> {
	// 3d: An early-firing timer (999.5ms for 1_000ms deadline) must re-arm for 0.5ms rather than aborting dispatch prematurely!
	const baseClock = createClock(0);
	let earlyFiresRemaining = 1;
	const earlyClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background && delayMs >= 1_000 && earlyFiresRemaining > 0) {
				earlyFiresRemaining -= 1;
				return baseClock.setTimer(callback, delayMs - 0.5, options);
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let notifySpawnEntered = (): void => undefined;
	const spawnEntered = new Promise<void>((resolve) => {
		notifySpawnEntered = resolve;
	});
	let finishSpawn = (): void => undefined;
	const spawnGate = new Promise<void>((resolve) => {
		finishSpawn = resolve;
	});
	let abortedAtEarlyFire = false;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (_req, signal) => {
			notifySpawnEntered();
			await spawnGate;
			abortedAtEarlyFire = signal.aborted;
			return { conversationId: externalConversationId("early-ok") };
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "EarlyTimer {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock: earlyClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-early-timer",
		nonce: "aet-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: earlyClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], earlyClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "et-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = proc.runReady();
	await spawnEntered;
	// Move to 999.5ms: early timer fires, MUST re-arm for 0.5ms and NOT abort spawn!
	baseClock.moveTo(999.5);
	finishSpawn();
	await draining;
	expect(abortedAtEarlyFire).toBe(false);
	const op = (await listPendingOps(proc.harness, convId, context))[0];
	expect(op?.conversationId).toBe("early-ok");
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySameNamespaceCollidingAgentAndRejectedBindGuard(): Promise<void> {
	// 2a + 2b: Same-namespace/same-ID/same-colour-name agent collisions fail closed via .every() without nonce,
	// explicit env.nonce disambiguates, AND a rejected bind() with the same env.nonce must NOT clobber the valid binding!
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const aGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const inPlace: Place = { id: placeId("in_ac"), colourSet: unitColour };
	const outA: Place = { id: placeId("out_aca"), colourSet: aGrade };
	const outZ: Place = { id: placeId("out_acz"), colourSet: zGrade };
	const tA: HandlerTransition = {
		id: transitionId("collide_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: aGrade, outputs: [{ place: outA, expression: (_b, v) => [v] }] } },
	};
	const tZ: HandlerTransition = {
		id: transitionId("collide_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: zGrade, outputs: [{ place: outZ, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const execA = agentDriver.bind(
		tA,
		{ prompt: "Collide A" },
		{ namespace: "shared-col-a", clock, agentPort: scriptedAgentPort() },
	);
	const execZ = agentDriver.bind(
		tZ,
		{ prompt: "Collide Z" },
		{ namespace: "shared-col-a", clock, agentPort: scriptedAgentPort() },
	);
	expect(execZ.extension.name).toBeDefined();
	const rt = createRuntime({
		name: "shared-col-a",
		nonce: "sca-1",
		net: { places: [inPlace, outA], transitions: [] },
		executions: [execA],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([rt.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await rt.instance(harness, convId).enqueue({ requestId: "ac-1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected colliding agent op");
	}
	// 1a: Unattached delivery without options.transition fails closed on non-null values and deep values.
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "Z" }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// 2e: 10,000-level nested value MUST return invalid instead of throwing RangeError!
	let deepValue: Token = "leaf";
	for (let depth = 0; depth < 10_000; depth += 1) {
		deepValue = [deepValue];
	}
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: deepValue }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// 1a: Unused preview binding (`execZ`) MUST NOT block deterministic delivery with `{ transition: tA }` without GC!
	expect(
		await deliverAgentResult(harness, convId, op.operationId, { variant: "ok", value: "A" }, context, {
			transition: tA,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await rt.instance(harness, convId).state(context)).marking).toStrictEqual({ [outA.id]: ["A"] });

	// Rejected bind() and attached validator isolation:
	const execValid = agentDriver.bind(
		tA,
		{ prompt: "Valid A" },
		{ namespace: "shared-col-ag-only", clock, agentPort: scriptedAgentPort() },
	);
	expect(() =>
		agentDriver.bind(
			tZ,
			{ prompt: "Invalid Z", timeoutVariant: "missing" },
			{ namespace: "shared-col-ag-only", clock, agentPort: scriptedAgentPort() },
		),
	).toThrow('timeout variant "missing" is not declared');
	const rtGuard = createRuntime({
		name: "shared-col-ag",
		nonce: "scag-1",
		net: { places: [inPlace, outA], transitions: [] },
		executions: [execValid],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const diskG = createDisk([rtGuard.extension], clock);
	const procG = await diskG.open();
	attachDriverValidators(procG.harness, [execValid]);
	onTestFinished(() => procG.harness.close(context));
	const convG = (await procG.harness.root(context)).id;
	await rtGuard
		.instance(procG.harness, convG)
		.enqueue({ requestId: "ag-1", tokens: { [inPlace.id]: [null] } }, context);
	await procG.runReady();
	const opG = (await listPendingOps(procG.harness, convG, context))[0];
	if (opG === undefined) {
		throw new Error("expected guarded agent op");
	}
	expect(
		await deliverAgentResult(procG.harness, convG, opG.operationId, { variant: "ok", value: "Z" }, context, {
			transition: tZ,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(procG.harness, convG, opG.operationId, { variant: "ok", value: "A" }, context, {
			transition: tA,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await procG.runReady();
	expect((await rtGuard.instance(procG.harness, convG).state(context)).marking).toStrictEqual({ [outA.id]: ["A"] });
	expect(diskG.reports()).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAttachedHarnessesIsolatedAcrossColdRestart(): Promise<void> {
	// 2a: Two independent stores sharing IDENTICAL namespace, transition ID, taskId, and operationId across a cold restart!
	// With attachDriverValidators(host, executions), each Harness validates strictly against its own HandlerTransition.
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const aGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const inPlace: Place = { id: placeId("in_iso"), colourSet: unitColour };
	const outA: Place = { id: placeId("out_isoa"), colourSet: aGrade };
	const outZ: Place = { id: placeId("out_isoz"), colourSet: zGrade };
	const makeTransition = (grade: ColourSet, out: Place): HandlerTransition => ({
		id: transitionId("iso_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: grade, outputs: [{ place: out, expression: (_b, v) => [v] }] } },
	});
	const tA1 = makeTransition(aGrade, outA);
	const tA2 = makeTransition(aGrade, outA);
	const tZ = makeTransition(zGrade, outZ);
	const clock = createClock(0);
	const store1 = new MemoryStorage();
	const store2 = new MemoryStorage();

	// Process 1: Store 1 parks op1 under namespace "iso-ns", transition "iso_agent".
	const execA1 = agentDriver.bind(
		tA1,
		{ prompt: "Store 1 P1" },
		{ namespace: "iso-ns", clock, agentPort: scriptedAgentPort() },
	);
	const rt1 = createRuntime({
		name: "iso-rt",
		nonce: "iso-same",
		net: { places: [inPlace, outA], transitions: [] },
		executions: [execA1],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, store1);
	const proc1 = await disk1.open();
	const conv1 = (await proc1.harness.root(context)).id;
	await rt1.instance(proc1.harness, conv1).enqueue({ requestId: "iso-1", tokens: { [inPlace.id]: [null] } }, context);
	await proc1.runReady();
	const op1 = (await listPendingOps(proc1.harness, conv1, context))[0];
	if (op1 === undefined) {
		throw new Error("expected Store 1 parked op");
	}
	await proc1.harness.close(context);

	// Process 2 (cold restart via fresh module instance!):
	// Reopen Store 1 (accepting "A") AND open independent Store 2 (accepting "Z") with IDENTICAL namespace/taskId/opId!
	vi.resetModules();
	const fresh = await import("../src/index.ts");
	const execA2 = fresh.agentDriver.bind(
		tA2,
		{ prompt: "Store 1 P2" },
		{ namespace: "iso-ns", clock, agentPort: fresh.scriptedAgentPort() },
	);
	const execZ = fresh.agentDriver.bind(
		tZ,
		{ prompt: "Store 2 P2" },
		{ namespace: "iso-ns", clock, agentPort: fresh.scriptedAgentPort() },
	);
	const rtA2 = createRuntime({
		name: "iso-rt",
		nonce: "iso-same",
		net: { places: [inPlace, outA], transitions: [] },
		executions: [execA2],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rtZ2 = createRuntime({
		name: "iso-rt",
		nonce: "iso-same",
		net: { places: [inPlace, outZ], transitions: [] },
		executions: [execZ],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const diskA2 = createDisk([rtA2.extension], clock, store1);
	const diskZ2 = createDisk([rtZ2.extension], clock, store2);
	const procA2 = await diskA2.open();
	const procZ2 = await diskZ2.open();
	onTestFinished(() => procA2.harness.close(context));
	onTestFinished(() => procZ2.harness.close(context));
	const conv2 = (await procZ2.harness.root(context)).id;
	await rtZ2
		.instance(procZ2.harness, conv2)
		.enqueue({ requestId: "iso-1", tokens: { [inPlace.id]: [null] } }, context);
	await procZ2.runReady();
	const op2 = (await fresh.listPendingOps(procZ2.harness, conv2, context))[0];
	if (op2 === undefined) {
		throw new Error("expected Store 2 parked op");
	}
	expect(op2.operationId).toBe(op1.operationId);

	// Before attaching, unattached delivery without options.transition fails closed on non-null values (no :busy burn!).
	expect(
		await fresh.deliverAgentResult(
			procA2.harness,
			conv1,
			fresh.operationId(op1.operationId),
			{ variant: "ok", value: "Z" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await fresh.deliverAgentResult(
			procA2.harness,
			conv1,
			fresh.operationId(op1.operationId),
			{ variant: "ok", value: "A" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });

	// Attach per-Harness validators: Store 1 accepts "A" and rejects "Z"; Store 2 accepts "Z" and rejects "A"!
	fresh.attachDriverValidators(procA2.harness, [execA2]);
	fresh.attachDriverValidators(procZ2.harness, [execZ]);
	expect(
		await fresh.deliverAgentResult(
			procA2.harness,
			conv1,
			fresh.operationId(op1.operationId),
			{ variant: "ok", value: "Z" },
			context,
			{ transition: tZ },
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await fresh.deliverAgentResult(
			procA2.harness,
			conv1,
			fresh.operationId(op1.operationId),
			{ variant: "ok", value: "A" },
			context,
		),
	).toStrictEqual({ accepted: true, status: "delivered" });
	expect(
		await fresh.deliverAgentResult(
			procZ2.harness,
			conv2,
			fresh.operationId(op2.operationId),
			{ variant: "ok", value: "A" },
			context,
			{ transition: tA2 },
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await fresh.deliverAgentResult(
			procZ2.harness,
			conv2,
			fresh.operationId(op2.operationId),
			{ variant: "ok", value: "Z" },
			context,
		),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await procA2.runReady();
	await procZ2.runReady();
	expect((await rtA2.instance(procA2.harness, conv1).state(context)).marking).toStrictEqual({ [outA.id]: ["A"] });
	expect((await rtZ2.instance(procZ2.harness, conv2).state(context)).marking).toStrictEqual({ [outZ.id]: ["Z"] });
	expect(disk1.reports()).toStrictEqual([]);
	expect(diskA2.reports()).toStrictEqual([]);
	expect(diskZ2.reports()).toStrictEqual([]);
}

async function verifyRawAgentSignalInsideSpawnSurvivesSpawnRejection(lowered: LoweredNet): Promise<void> {
	// 2b: Delivering raw harness.signal(AgentSettled) inside spawn before spawn throws MUST preserve the acknowledged
	// AgentSettled signal instead of letting commitDispatchFailure override it with dispatchFailed!
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (req) => {
			if (holder.harness === undefined) {
				throw new Error("missing harness");
			}
			const op = (await listPendingOps(holder.harness, req.instanceId, context))[0];
			if (op === undefined) {
				throw new Error("expected pending op during spawn");
			}
			expect(
				await holder.harness.signal(
					op.taskId,
					AgentSettled,
					op.operationId,
					{ variant: "ok", value: null },
					context,
				),
			).toBe("delivered");
			throw new Error("post-signal spawn failure");
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "RawSignalThenFail {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-raw-sig-fail",
		nonce: "arsf-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "rsf-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPersistedAgentAbortVariantAcrossReopen(lowered: LoweredNet): Promise<void> {
	// 2a: Removing abortVariant on reopen must NOT drop the snapshotted abortVariant on an in-flight agent op!
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const boundWithAbort = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Review {{x}}", abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: scriptedAgentPort() },
	);
	const rt1 = createRuntime({
		name: "agent-reopen-abort",
		nonce: "ara-1",
		net: boundWithAbort.net,
		executions: boundWithAbort.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const proc1 = await disk1.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "aa-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op before reopen");
	}
	await proc1.harness.close(context);

	// Reopen with abortVariant removed!
	const boundNoAbort = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Review {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: scriptedAgentPort() },
	);
	const rt2 = createRuntime({
		name: "agent-reopen-abort",
		nonce: "ara-2",
		net: boundNoAbort.net,
		executions: boundNoAbort.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.harness.abortTask(op.taskId, context);
	await proc2.runReady();
	expect(await listPendingOps(proc2.harness, convId, context)).toStrictEqual([]);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("cancelled")]: ["pr-1"],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyUpdateConversationRefusesDispatchFailed(lowered: LoweredNet): Promise<void> {
	// 3a: updatePendingOpConversation MUST return false without mutating when dispatchFailed === true!
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Inv {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: scriptedAgentPort() },
	);
	const runtime = createRuntime({
		name: "agent-inv-df",
		nonce: "adf-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "df-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op");
	}
	const updated = await harness.commit(async (tx) => {
		const draft = await tx.doc(PendingOpsDoc, convId);
		const entry = draft.ops[op.operationId];
		if (entry !== undefined) {
			Reflect.deleteProperty(entry, "dispatched");
			entry.dispatchFailed = true;
		}
		return updatePendingOpConversation(tx, convId, {
			operationId: op.operationId,
			agentConversationId: externalConversationId("late-conv"),
		});
	}, context);
	expect(updated).toBe(false);
	const after = (await harness.snapshot(PendingOpsDoc, convId, context))?.ops[op.operationId];
	expect(after?.dispatchFailed).toBe(true);
	expect(after?.dispatched).toBeUndefined();
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAgentCapExhaustionCancelsBeforeDeadline(lowered: LoweredNet): Promise<void> {
	// 1a2: 1ms drift per timer registration exhausts 32 retries, arms 1 compensated timer, executes spawn,
	// does NOT cancel prematurely at 32ms, and cancels at <= 1_000ms cleanly!
	const baseClock = createClock(0);
	let registrations = 0;
	let spawnCalls = 0;
	let abortedAt: number | undefined;
	let notifySpawnEntered = (): void => undefined;
	const spawnEntered = new Promise<void>((resolve) => {
		notifySpawnEntered = resolve;
	});
	const driftClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				registrations += 1;
				baseClock.moveTo(baseClock.now() + 1);
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (_req, signal) => {
			spawnCalls += 1;
			notifySpawnEntered();
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					abortedAt = baseClock.now();
					reject(new Error(String(signal.reason)));
				});
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Cap32 {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock: driftClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-cap-32",
		nonce: "ac32-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: driftClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], driftClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "ac32-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = proc.runReady();
	await spawnEntered;
	expect(registrations).toBe(33);
	expect(spawnCalls).toBe(1);
	baseClock.moveTo(200);
	expect(abortedAt).toBeUndefined();
	baseClock.moveTo(1_000);
	await draining;
	expect(abortedAt).toBeDefined();
	expect(abortedAt).toBeGreaterThanOrEqual(200);
	expect(abortedAt).toBeLessThanOrEqual(1_000);
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
	await verifyAgentCompensatedTimerRejectsSurprise100msSpike(lowered);
}

async function verifyAgentCompensatedTimerRejectsSurprise100msSpike(lowered: LoweredNet): Promise<void> {
	// 1a: 32 x 1ms drifts + a surprise 100ms drift on the 33rd (compensated) registration must NOT overshoot 1_000ms!
	const baseClock = createClock(0);
	let registrations = 0;
	let spawnCalls = 0;
	const driftClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				registrations += 1;
				baseClock.moveTo(baseClock.now() + (registrations === 33 ? 100 : 1));
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: () => {
			spawnCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId("unreachable") });
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Spike33 {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock: driftClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-spike-33",
		nonce: "as33-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: driftClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], driftClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "as33-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc.runReady();
	expect(registrations).toBe(33);
	expect(spawnCalls).toBe(0);
	expect(baseClock.now()).toBeLessThanOrEqual(1_000);
	baseClock.moveTo(1_000);
	await proc.runReady();
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAgentDispatchAllowsCompletionBeforeDeadline(
	lowered: LoweredNet,
	drifts: readonly number[],
	timeoutMs: number,
	completeAtMs: number,
): Promise<void> {
	// 1a: [400, 0] drift on a 1_000ms agent timeout must land at 1_000ms so an 800ms spawn completes without aborting!
	const baseClock = createClock(0);
	let step = 0;
	const driftClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				const drift = drifts[step] ?? 0;
				step += 1;
				if (drift > 0) {
					baseClock.moveTo(baseClock.now() + drift);
				}
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let finishSpawn = (): void => undefined;
	let notifySpawnEntered = (): void => undefined;
	const spawnEntered = new Promise<void>((resolve) => {
		notifySpawnEntered = resolve;
	});
	let aborted = false;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (_req, signal) => {
			notifySpawnEntered();
			return new Promise((resolve, reject) => {
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error(String(signal.reason)));
				});
				finishSpawn = () => {
					resolve({ conversationId: externalConversationId("ext-800") });
				};
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "CompleteAt800 {{x}}", timeoutMs } } },
		createDefaultDriverRegistry(),
		{ clock: driftClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-drift-complete-800",
		nonce: "adc800-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: driftClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], driftClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "adc-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = proc.runReady();
	await spawnEntered;
	baseClock.moveTo(completeAtMs);
	finishSpawn();
	await draining;
	expect(aborted).toBe(false);
	const op = (await listPendingOps(proc.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op after 800ms spawn");
	}
	expect(await deliverAgentResult(proc.harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await proc.runReady();
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAtomicMultiHandlerBindRollback(): Promise<void> {
	// Failed bindLoweredNet on Handler 2 must NOT leak Handler 1's validator!
	await verifyAtomicTwoHandlerBindRollback("atomic-rollback");
	// Nested bindLoweredNet failure caught by an outer custom execution must roll back ONLY the nested batch!
	await verifyNestedCaughtBindRollback("nested-rollback");
}

async function verifyNestedCaughtBindRollback(namespace: string): Promise<void> {
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const aGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const makeTwoHandlerNet = (
		grade: ColourSet,
	): {
		readonly name: string;
		readonly net: LoweredNet["net"];
		readonly handlers: readonly [HandlerTransition, HandlerTransition];
	} => {
		const in1: Place = { id: placeId("in_n1"), colourSet: unitColour };
		const in2: Place = { id: placeId("in_n2"), colourSet: unitColour };
		const out1: Place = { id: placeId("out_n1"), colourSet: grade };
		const out2: Place = { id: placeId("out_n2"), colourSet: grade };
		const h1: HandlerTransition = {
			id: transitionId("step_one"),
			inputs: [{ place: in1, variables: ["x"] }],
			variables: { x: unitColour },
			guard: () => true,
			variants: { ok: { value: grade, outputs: [{ place: out1, expression: (_b, v) => [v] }] } },
		};
		const h2: HandlerTransition = {
			id: transitionId("step_two"),
			inputs: [{ place: in2, variables: ["x"] }],
			variables: { x: unitColour },
			guard: () => true,
			variants: { ok: { value: grade, outputs: [{ place: out2, expression: (_b, v) => [v] }] } },
		};
		return { name: namespace, net: { places: [in1, in2, out1, out2], transitions: [] }, handlers: [h1, h2] };
	};
	const clock = createClock(0);
	const registry = createDefaultDriverRegistry();
	const outerNet = makeTwoHandlerNet(aGrade);
	const innerNet = makeTwoHandlerNet(zGrade);
	const env = { namespace, clock, agentPort: scriptedAgentPort() };
	let caughtNested = false;
	const boundOuter = bindLoweredNet(
		outerNet,
		{
			step_one: { driver: "agent", config: { prompt: "Outer A" } },
			step_two: {
				execution: (handler) => {
					try {
						bindLoweredNet(
							innerNet,
							{
								step_one: { driver: "agent", config: { prompt: "Nested Z leak" } },
								step_two: { driver: "agent", config: { prompt: "Nested bad", timeoutVariant: "missing" } },
							},
							registry,
							env,
						);
					} catch {
						caughtNested = true;
					}
					return agentDriver.bind(handler, { prompt: "Outer 2" }, env);
				},
			},
		},
		registry,
		env,
	);
	expect(caughtNested).toBe(true);
	const rt = createRuntime({
		name: `${namespace}-rt`,
		nonce: `${namespace}-r1`,
		net: boundOuter.net,
		executions: boundOuter.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([rt.extension], clock);
	const proc = await disk.open();
	attachDriverValidators(proc.harness, boundOuter.executions);
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await rt
		.instance(proc.harness, convId)
		.enqueue({ requestId: "nt-1", tokens: { [placeId("in_n1")]: [null] } }, context);
	await proc.runReady();
	const op = (await listPendingOps(proc.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending outer step_one op");
	}
	expect(
		await deliverAgentResult(proc.harness, convId, op.operationId, { variant: "ok", value: "Z" }, context, {
			transition: innerNet.handlers[0],
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(proc.harness, convId, op.operationId, { variant: "ok", value: "A" }, context, {
			transition: outerNet.handlers[0],
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc.runReady();
	expect((await rt.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("out_n1")]: ["A"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAtomicTwoHandlerBindRollback(namespace: string): Promise<void> {
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const aGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const makeNet = (
		grade: ColourSet,
	): {
		readonly name: string;
		readonly net: LoweredNet["net"];
		readonly handlers: readonly [HandlerTransition, HandlerTransition];
	} => {
		const in1: Place = { id: placeId("in_1"), colourSet: unitColour };
		const in2: Place = { id: placeId("in_2"), colourSet: unitColour };
		const out1: Place = { id: placeId("out_1"), colourSet: grade };
		const out2: Place = { id: placeId("out_2"), colourSet: grade };
		const h1: HandlerTransition = {
			id: transitionId("step_one"),
			inputs: [{ place: in1, variables: ["x"] }],
			variables: { x: unitColour },
			guard: () => true,
			variants: { ok: { value: grade, outputs: [{ place: out1, expression: (_b, v) => [v] }] } },
		};
		const h2: HandlerTransition = {
			id: transitionId("step_two"),
			inputs: [{ place: in2, variables: ["x"] }],
			variables: { x: unitColour },
			guard: () => true,
			variants: { ok: { value: grade, outputs: [{ place: out2, expression: (_b, v) => [v] }] } },
		};
		return { name: namespace, net: { places: [in1, in2, out1, out2], transitions: [] }, handlers: [h1, h2] };
	};
	const clock = createClock(0);
	const registry = createDefaultDriverRegistry();
	const netA = makeNet(aGrade);
	const netZ = makeNet(zGrade);
	const env = { namespace, clock, agentPort: scriptedAgentPort() };
	const boundA = bindLoweredNet(
		netA,
		{
			step_one: { driver: "agent", config: { prompt: "Valid 1" } },
			step_two: { driver: "agent", config: { prompt: "Valid 2" } },
		},
		registry,
		env,
	);
	const rt = createRuntime({
		name: `${namespace}-rt`,
		nonce: `${namespace}-r1`,
		net: boundA.net,
		executions: boundA.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([rt.extension], clock);
	const proc = await disk.open();
	attachDriverValidators(proc.harness, boundA.executions);
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await rt
		.instance(proc.harness, convId)
		.enqueue({ requestId: "at-1", tokens: { [placeId("in_1")]: [null] } }, context);
	await proc.runReady();
	const op = (await listPendingOps(proc.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending step_one op");
	}
	// Handler 1 succeeds locally while Handler 2 fails validation -> entire batch must roll back!
	expect(() =>
		bindLoweredNet(
			netZ,
			{
				step_one: { driver: "agent", config: { prompt: "Leaked 1" } },
				step_two: { driver: "agent", config: { prompt: "Bad 2", timeoutVariant: "missing" } },
			},
			registry,
			env,
		),
	).toThrow('timeout variant "missing" is not declared');
	const tA = netA.handlers[0];
	const tZ = netZ.handlers[0];
	expect(
		await deliverAgentResult(proc.harness, convId, op.operationId, { variant: "ok", value: "Z" }, context, {
			transition: tZ,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverAgentResult(proc.harness, convId, op.operationId, { variant: "ok", value: "A" }, context, {
			transition: tA,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc.runReady();
	expect((await rt.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("out_1")]: ["A"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyAgentDispatchDriftNeverOvershootsDeadline(
	lowered: LoweredNet,
	drifts: readonly number[],
	tag: string,
	timeoutMs: number,
	minExpectedAbortAt: number,
): Promise<void> {
	// 2f / 2c / 1b / 1c: Drift on timer registrations must NEVER overshoot timeoutMs and must NOT expire prematurely!
	const baseClock = createClock(0);
	let step = 0;
	const scheduledDueTimes: number[] = [];
	const driftClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				const drift = drifts[step] ?? 0;
				step += 1;
				if (drift > 0) {
					baseClock.moveTo(baseClock.now() + drift);
				}
				scheduledDueTimes.push(baseClock.now() + Math.max(0, delayMs));
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let notifySpawnEntered = (): void => undefined;
	const spawnEntered = new Promise<void>((resolve) => {
		notifySpawnEntered = resolve;
	});
	let abortedAt: number | undefined;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (_req, signal) => {
			notifySpawnEntered();
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					abortedAt = baseClock.now();
					reject(new Error(String(signal.reason)));
				});
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: `DriftDispatch-${tag} {{x}}`, timeoutMs } } },
		createDefaultDriverRegistry(),
		{ clock: driftClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: `agent-drift-${tag}`,
		nonce: `ad-${tag}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: driftClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], driftClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: `ad-${tag}-1`, tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = proc.runReady();
	await spawnEntered;
	for (let idx = 0; idx < 10 && abortedAt === undefined; idx += 1) {
		const nextDue = scheduledDueTimes.at(-1);
		baseClock.moveTo(nextDue !== undefined && nextDue > baseClock.now() ? nextDue : baseClock.now() + 1);
	}
	await draining;
	expect(abortedAt).toBeDefined();
	expect(abortedAt).toBeGreaterThanOrEqual(minExpectedAbortAt);
	expect(abortedAt).toBeLessThanOrEqual(timeoutMs);
	// If monotonic drift aborted dispatch before timeoutMs, advance to the parent's durable `until: timeoutMs` deadline.
	baseClock.moveTo(Math.max(baseClock.now(), timeoutMs));
	await proc.runReady();
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

function flushMicrotasksThen(fn: () => void): void {
	queueMicrotask(() => {
		queueMicrotask(() => {
			queueMicrotask(() => {
				queueMicrotask(fn);
			});
		});
	});
}

async function verifyOverlappingRawSignalCommitBeatsDispatchFailure(lowered: LoweredNet): Promise<void> {
	// 1a: Raw AgentSettled commits onto a still-"sleeping" parent right before commitDispatchFailure commits on the Session line!
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	let signalPromise: Promise<string> | undefined;
	let sawDispatchFailed = false;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: async (req) => {
			const harness = holder.harness;
			if (harness === undefined) {
				throw new Error("missing harness");
			}
			const op = (await listPendingOps(harness, req.instanceId, context))[0];
			if (op === undefined) {
				throw new Error("expected pending op during overlapping commit test");
			}
			let releaseTx = (): void => undefined;
			let notifyEntered = (): void => undefined;
			const entered = new Promise<void>((resolve) => {
				notifyEntered = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				releaseTx = resolve;
			});
			signalPromise = harness.commit(async (tx) => {
				notifyEntered();
				await gate;
				const parentBefore = await tx.task(op.taskId);
				expect(parentBefore?.state.status).toBe("sleeping");
				return tx.signal(op.taskId, AgentSettled, op.operationId, { variant: "ok", value: null });
			}, context);
			await entered;
			flushMicrotasksThen(releaseTx);
			throw new Error("overlapping-commit spawn failure");
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "OverlapSignal {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-overlap-sig",
		nonce: "aos-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await harness.commit(async (tx) => {
		await tx.doc(PendingOpsDoc, convId);
	}, context);
	const obs = await harness.observeDoc(
		PendingOpsDoc,
		convId,
		{
			advance: (call) => {
				if (call.kind === "value") {
					for (const entry of Object.values(call.value.ops)) {
						if (entry.dispatchFailed === true) {
							sawDispatchFailed = true;
						}
					}
				}
			},
			end: () => undefined,
		},
		context,
	);
	if (obs !== undefined) {
		onTestFinished(() => {
			obs.detach();
		});
	}
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "aos-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(await signalPromise).toBe("delivered");
	expect(sawDispatchFailed).toBe(false);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyInstanceAbortDuringLookupSkipsSpawn(lowered: LoweredNet): Promise<void> {
	// 1b: instance.abort() committing during findByOperationId MUST prevent port.spawn from being invoked!
	const clock = createClock(0);
	const holder: {
		harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined;
		runtime: ReturnType<typeof createRuntime> | undefined;
	} = { harness: undefined, runtime: undefined };
	let spawnCalls = 0;
	const port: AgentPort = {
		findByOperationId: async (instanceId, opId) => {
			if (holder.harness === undefined || holder.runtime === undefined) {
				throw new Error("missing harness/runtime");
			}
			expect(await holder.runtime.instance(holder.harness, instanceId).abort(opId, context)).toBe("marked");
			return undefined;
		},
		spawn: (req) => {
			spawnCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId(`unexpected-${req.operationId}`) });
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "AbortInLookup {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-abort-lookup",
		nonce: "aal-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	holder.runtime = runtime;
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "aal-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(spawnCalls).toBe(0);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyRawAgentSignalDuringLookupSkipsSpawn(lowered: LoweredNet): Promise<void> {
	// 1b: Raw AgentSettled committing during findByOperationId MUST skip port.spawn and settle cleanly!
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	let spawnCalls = 0;
	const port: AgentPort = {
		findByOperationId: async (instanceId) => {
			if (holder.harness === undefined) {
				throw new Error("missing harness");
			}
			const op = (await listPendingOps(holder.harness, instanceId, context))[0];
			if (op === undefined) {
				throw new Error("expected pending op during lookup");
			}
			const delivered = await holder.harness.commit(
				(tx) => tx.signal(op.taskId, AgentSettled, op.operationId, { variant: "ok", value: null }),
				context,
			);
			expect(delivered).toBe("delivered");
			return undefined;
		},
		spawn: (req) => {
			spawnCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId(`unexpected-${req.operationId}`) });
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "RawSigInLookup {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-rawsig-lookup",
		nonce: "arl-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "arl-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(spawnCalls).toBe(0);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySessionLineHeldPastDeadlineSkipsDispatch(
	lowered: LoweredNet,
	mode: "spawn" | "send",
): Promise<void> {
	// 2a: A Session commit holding the line across deadlineAt during preStepOutcome's async reads MUST skip spawn/send!
	const clock = createClock(0);
	const holder: { harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"] | undefined } = {
		harness: undefined,
	};
	let dispatchCalls = 0;
	let holdPromise: Promise<void> | undefined;
	const port: AgentPort = {
		findByOperationId: async () => {
			const harness = holder.harness;
			if (harness === undefined) {
				throw new Error("missing harness");
			}
			let releaseLine = (): void => undefined;
			let notifyHeld = (): void => undefined;
			const held = new Promise<void>((resolve) => {
				notifyHeld = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				releaseLine = resolve;
			});
			holdPromise = harness.commit(async () => {
				notifyHeld();
				await gate;
			}, context);
			await held;
			flushMicrotasksThen(() => {
				clock.moveTo(1_000);
				releaseLine();
			});
			return undefined;
		},
		spawn: (req) => {
			dispatchCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId(`unexpected-${req.operationId}`) });
		},
		send: (req) => {
			dispatchCalls += 1;
			return Promise.resolve({ conversationId: req.conversationId });
		},
	};
	const config =
		mode === "send"
			? { prompt: "HeldLineSend {{x}}", timeoutMs: 1_000, conversationId: "ext-held-line" }
			: { prompt: "HeldLineSpawn {{x}}", timeoutMs: 1_000 };
	const bound = bindLoweredNet(lowered, { review: { driver: "agent", config } }, createDefaultDriverRegistry(), {
		clock,
		agentPort: port,
	});
	const runtime = createRuntime({
		name: `agent-held-line-${mode}`,
		nonce: `ahl-${mode}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	holder.harness = harness;
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: `ahl-${mode}-1`, tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	await holdPromise;
	await runReady();
	expect(dispatchCalls).toBe(0);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyMicrotaskDeadlineInterleavingSkipsPort(
	lowered: LoweredNet,
	mode: "lookup" | "spawn" | "send",
): Promise<void> {
	// 1a1 / 1b1: Isolate instrumented clock to the agent driver (Harness uses baseClock) so removing finalizePreStep fails!
	const baseClock = createClock(0);
	let nowCalls = 0;
	let nowCallsAfterLookup = 0;
	let afterLookup = false;
	let extraMs = 0;
	let triggered = false;
	const shouldTrigger = (): boolean => !triggered && (mode === "lookup" ? nowCalls === 6 : nowCallsAfterLookup === 2);
	const interleavedClock = {
		now: () => {
			nowCalls += 1;
			nowCallsAfterLookup += afterLookup ? 1 : 0;
			if (shouldTrigger()) {
				triggered = true;
				queueMicrotask(() => {
					extraMs = 1_000;
				});
			}
			return baseClock.now() + extraMs;
		},
	};
	let lookupCalls = 0;
	let dispatchCalls = 0;
	const port: AgentPort = {
		findByOperationId: () => {
			lookupCalls += 1;
			afterLookup = true;
			return Promise.resolve(undefined);
		},
		spawn: (req) => {
			dispatchCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId(`unexpected-${req.operationId}`) });
		},
		send: (req) => {
			dispatchCalls += 1;
			return Promise.resolve({ conversationId: req.conversationId });
		},
	};
	const config =
		mode === "send"
			? { prompt: `Microtask-${mode} {{x}}`, timeoutMs: 1_000, conversationId: "ext-mt" }
			: { prompt: `Microtask-${mode} {{x}}`, timeoutMs: 1_000 };
	const bound = bindLoweredNet(lowered, { review: { driver: "agent", config } }, createDefaultDriverRegistry(), {
		clock: interleavedClock,
		agentPort: port,
	});
	const runtime = createRuntime({
		name: `agent-mt-${mode}`,
		nonce: `amt-${mode}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: baseClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], baseClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: `amt-${mode}-1`, tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	expect(triggered).toBe(true);
	expect(lookupCalls).toBe(mode === "lookup" ? 0 : 1);
	expect(dispatchCalls).toBe(0);
	baseClock.moveTo(1_000);
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyThirtyDayAgentTimeoutSurvives32BitTimerClamping(lowered: LoweredNet): Promise<void> {
	// 1a2 / 1b2: >32 full 2_147_483_647 ms slices under 32-bit timer clamping must keep every slice <= 2_147_483_647
	// and neither expire a 200ms dispatch prematurely nor burn out at slice 32!
	const maxSlice = 2_147_483_647;
	const multiSliceTimeoutMs = 35 * maxSlice + 500;
	const baseClock = createClock(0);
	const recordedDelays: number[] = [];
	const clampingClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				recordedDelays.push(delayMs);
			}
			return baseClock.setTimer(callback, delayMs > maxSlice ? 1 : delayMs, options);
		},
	};
	let finishSpawn = (): void => undefined;
	let notifySpawnEntered = (): void => undefined;
	const spawnEntered = new Promise<void>((resolve) => {
		notifySpawnEntered = resolve;
	});
	let aborted = false;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (req, signal) => {
			notifySpawnEntered();
			return new Promise((resolve, reject) => {
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
				finishSpawn = () => {
					resolve({ conversationId: externalConversationId(`long-${req.operationId}`) });
				};
			});
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "LongAgent {{x}}", timeoutMs: multiSliceTimeoutMs } } },
		createDefaultDriverRegistry(),
		{ clock: clampingClock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-30d",
		nonce: "a30d-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: clampingClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clampingClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "a30d-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	const draining = runReady();
	await spawnEntered;
	baseClock.moveTo(200);
	expect(aborted).toBe(false);
	for (let slice = 1; slice <= 35; slice += 1) {
		baseClock.moveTo(slice * maxSlice);
		expect(aborted).toBe(false);
	}
	expect(recordedDelays.length).toBeGreaterThanOrEqual(36);
	expect(recordedDelays.every((delay) => delay <= maxSlice)).toBe(true);
	finishSpawn();
	await draining;
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op for multi-slice agent operation");
	}
	expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyColdRestartScriptedSendPreservesConversationId(lowered: LoweredNet): Promise<void> {
	// 1a3: Scripted step inspecting conversationId on a send request MUST select the exact same variant after cold restart!
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const persistedHandles = new Map<string, AgentDispatchHandle>();
	const store = {
		get: (key: string) => persistedHandles.get(key),
		set: (key: string, handle: AgentDispatchHandle) => {
			const existing = persistedHandles.get(key);
			if (existing !== undefined) {
				return existing;
			}
			persistedHandles.set(key, handle);
			return handle;
		},
	};
	const stepByThread = (req: AgentDispatchRequest): AgentResult =>
		"conversationId" in req && req.conversationId === externalConversationId("thread-A")
			? { variant: "ok" }
			: { variant: "retry" };

	// Baseline in-process send settles to `ok` -> `approved`.
	const port1 = scriptedAgentPort({ store, steps: [stepByThread] });
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "ThreadSend {{x}}", conversationId: "thread-A" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port1 },
	);
	const rt1 = createRuntime({
		name: "agent-send-restart",
		nonce: "asr-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const proc1 = await disk1.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "asr-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const opBefore = (await listPendingOps(proc1.harness, convId, context))[0];
	if (opBefore === undefined) {
		throw new Error("expected pending op before cold restart");
	}
	expect(port1.responseFor(convId, opBefore.operationId)).toStrictEqual({ variant: "ok" });
	await proc1.harness.close(context);

	// Cold restart with a fresh scriptedAgentPort (empty in-memory scriptedResults map!) settling from PendingOpsDoc.
	const port2 = scriptedAgentPort({ store, steps: [stepByThread] });
	const bound2 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "ThreadSend {{x}}", conversationId: "thread-A" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port2 },
	);
	const rt2 = createRuntime({
		name: "agent-send-restart",
		nonce: "asr-2",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	const settlements = await port2.settlePending(proc2.harness, convId, context);
	expect(settlements).toHaveLength(1);
	expect(settlements[0]?.delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await proc2.runReady();
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyColdRestartScriptedSpawnOmitsConversationId(lowered: LoweredNet): Promise<void> {
	// 1a1: A spawned op (whose returned handle populated op.conversationId) MUST NOT carry conversationId
	// on reconstructed cold-restart requests, so steps branching on `"conversationId" in req` keep the same variant!
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const persistedHandles = new Map<string, AgentDispatchHandle>();
	const store = {
		get: (key: string) => persistedHandles.get(key),
		set: (key: string, handle: AgentDispatchHandle) => {
			const existing = persistedHandles.get(key);
			if (existing !== undefined) {
				return existing;
			}
			persistedHandles.set(key, handle);
			return handle;
		},
	};
	const stepByPresence = (req: AgentDispatchRequest): AgentResult =>
		"conversationId" in req ? { variant: "retry" } : { variant: "ok" };

	const port1 = scriptedAgentPort({ store, steps: [stepByPresence] });
	const bound1 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "SpawnNoConv {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port1 },
	);
	const rt1 = createRuntime({
		name: "agent-spawn-restart",
		nonce: "aspr-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, sharedStorage);
	const proc1 = await disk1.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "aspr-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const opBefore = (await listPendingOps(proc1.harness, convId, context))[0];
	if (opBefore === undefined) {
		throw new Error("expected pending spawned op before cold restart");
	}
	expect(opBefore.conversationId).toBeDefined();
	expect(opBefore.targetConversationId).toBeUndefined();
	expect(port1.responseFor(convId, opBefore.operationId)).toStrictEqual({ variant: "ok" });
	await proc1.harness.close(context);

	const port2 = scriptedAgentPort({ store, steps: [stepByPresence] });
	const bound2 = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "SpawnNoConv {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port2 },
	);
	const rt2 = createRuntime({
		name: "agent-spawn-restart",
		nonce: "aspr-2",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, sharedStorage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	const settlements = await port2.settlePending(proc2.harness, convId, context);
	expect(settlements).toHaveLength(1);
	expect(settlements[0]?.delivery).toStrictEqual({ accepted: true, status: "delivered" });
	await proc2.runReady();
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

function wrapStorageFailOnceOnPendingOps(inner: Storage, makeError: () => Error): Storage {
	let failed = false;
	const findDocument = (
		address: DocumentAddress,
		at: DocumentPoint,
		callCtx: Context,
	): Promise<DocumentRecord | undefined> => {
		if (!failed && address.kind === PendingOpsDoc.definition.kind) {
			failed = true;
			return Promise.reject(makeError());
		}
		return inner.findDocument(address, at, callCtx);
	};
	return new Proxy(inner, {
		get: (target, prop): unknown => {
			if (prop === "findDocument") {
				return findDocument;
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function verifyStorageErrorsDuringRecoveryDoNotPoisonDispatch(lowered: LoweredNet): Promise<void> {
	// 1a2: StorageRequestError & transient storage faults during durable precondition reads must NOT become AgentDispatchFailed!
	await verifyTransientStorageErrorDuringRecovery(lowered, "request");
	await verifyTransientStorageErrorDuringRecovery(lowered, "session");
}

async function verifyTransientStorageErrorDuringRecovery(
	lowered: LoweredNet,
	errorKind: "request" | "session",
): Promise<void> {
	const clock = createClock(0);
	let spawnCalls = 0;
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: (req) => {
			spawnCalls += 1;
			return Promise.resolve({ conversationId: externalConversationId(`ok-${req.operationId}`) });
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: `StorageErr-${errorKind} {{x}}` } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	let crashedAtPrepare = false;
	for (let commitIndex = 1; commitIndex <= 10; commitIndex += 1) {
		const found = await tryCrashBeforeDispatchAndRecover(bound, errorKind, commitIndex, clock);
		if (found) {
			crashedAtPrepare = true;
			break;
		}
	}
	expect(crashedAtPrepare).toBe(true);
	expect(spawnCalls).toBe(1);
}

async function tryCrashBeforeDispatchAndRecover(
	bound: ReturnType<typeof bindLoweredNet>,
	errorKind: "request" | "session",
	commitIndex: number,
	clock: ReturnType<typeof createClock>,
): Promise<boolean> {
	const attemptStorage = new MemoryStorage();
	let convId: ConversationId | undefined;
	const rt1 = createRuntime({
		name: `agent-stor-${errorKind}`,
		nonce: `as-${errorKind}-1-${String(commitIndex)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, attemptStorage);
	const res = await inProcess(disk1, { crashAtCommit: commitIndex }, async ({ harness, runReady }) => {
		convId = (await harness.root(context)).id;
		await rt1
			.instance(harness, convId)
			.enqueue({ requestId: "se-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
		await runReady();
	});
	if (res !== "crashed" || convId === undefined) {
		return false;
	}
	if (!(await hasUndispatchedPendingOp(rt1, attemptStorage, convId, clock))) {
		return false;
	}
	await verifyRecoveryAfterInjectedStorageFault(bound, attemptStorage, convId, errorKind, clock);
	return true;
}

async function hasUndispatchedPendingOp(
	rt: ReturnType<typeof createRuntime>,
	storage: MemoryStorage,
	convId: ConversationId,
	clock: ReturnType<typeof createClock>,
): Promise<boolean> {
	const checkDisk = createDisk([rt.extension], clock, storage);
	const checkProc = await checkDisk.open();
	const ops = await listPendingOps(checkProc.harness, convId, context);
	await checkProc.harness.close(context);
	return ops.length === 1 && ops[0]?.dispatched !== true;
}

async function verifyRecoveryAfterInjectedStorageFault(
	bound: ReturnType<typeof bindLoweredNet>,
	storage: MemoryStorage,
	convId: ConversationId,
	errorKind: "request" | "session",
	clock: ReturnType<typeof createClock>,
): Promise<void> {
	const faultyStorage = wrapStorageFailOnceOnPendingOps(storage, () =>
		errorKind === "request" ? new StorageRequestError("transient read error") : new Error("transient storage I/O"),
	);
	const rt2 = createRuntime({
		name: `agent-stor-${errorKind}`,
		nonce: `as-${errorKind}-2`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, faultyStorage);
	const proc2 = await disk2.open();
	await proc2.runReady().catch(() => undefined);
	await proc2.harness.close(context).catch(() => undefined);

	// Reopen on healthy storage: PendingOpsDoc MUST NOT have dispatchFailed, and op MUST settle cleanly to `approved`!
	const rt3 = createRuntime({
		name: `agent-stor-${errorKind}`,
		nonce: `as-${errorKind}-3`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk3 = createDisk([rt3.extension], clock, storage);
	const proc3 = await disk3.open();
	onTestFinished(() => proc3.harness.close(context));
	clock.moveTo(10);
	await proc3.runReady();
	const pending = await listPendingOps(proc3.harness, convId, context);
	expect(pending).toHaveLength(1);
	const op = pending[0];
	if (op === undefined) {
		throw new Error("expected unpoisoned pending op after storage fault recovery");
	}
	expect(op.dispatched).toBe(true);
	expect(op.dispatchFailed).toBeUndefined();
	expect(await deliverAgentResult(proc3.harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await proc3.runReady();
	expect((await rt3.instance(proc3.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk3.reports()).toStrictEqual([]);
}

async function verifyAgentDeliveryRejectsNonEnumerableAccessorAndSymbolProps(lowered: LoweredNet): Promise<void> {
	// 1a4: Non-enumerable `value: "wrong"`, getter `value`, and symbol keys must be rejected as "invalid" (never silently dropped)!
	const clock = createClock(0);
	const port = scriptedAgentPort();
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "StrictProps {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-strict-props",
		nonce: "asp-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "asp-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op for strict property validation");
	}
	let getterCalls = 0;
	const hiddenValue: AgentResult = { variant: "ok" };
	Object.defineProperty(hiddenValue, "value", { value: "wrong", enumerable: false });
	const getterValue: AgentResult = {
		variant: "ok",
		get value() {
			getterCalls += 1;
			return null;
		},
	};
	const symbolKeyed: AgentResult = Object.assign({ variant: "ok" }, { [Symbol("extra")]: "nope" });
	for (const bad of [hiddenValue, getterValue, symbolKeyed]) {
		expect(await deliverAgentResult(harness, convId, op.operationId, bad, context)).toStrictEqual({
			accepted: false,
			status: "invalid",
		});
	}
	expect(getterCalls).toBe(0);
	expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPortDurableInfraErrorsNotConvertedToDispatchFailed(lowered: LoweredNet): Promise<void> {
	// 1b1: StorageRequestError, SessionFailed, and ReadOnlySession thrown from port.findByOperationId or port.spawn
	// MUST NOT be converted into AgentDispatchFailed / dispatchFailed: true!
	const cases = [
		{ tag: "lookup-req", where: "lookup" as const, kind: "request" as const },
		{ tag: "lookup-sess", where: "lookup" as const, kind: "session" as const },
		{ tag: "lookup-ro", where: "lookup" as const, kind: "readonly" as const },
		{ tag: "spawn-req", where: "spawn" as const, kind: "request" as const },
		{ tag: "spawn-sess", where: "spawn" as const, kind: "session" as const },
		{ tag: "spawn-ro", where: "spawn" as const, kind: "readonly" as const },
	];
	for (const entry of cases) {
		await verifySinglePortInfraError(lowered, entry.tag, entry.where, entry.kind);
	}
}

function makePortInfraError(kind: "request" | "session" | "readonly"): Error {
	if (kind === "request") {
		return new StorageRequestError("port storage request error");
	}
	return kind === "session" ? new SessionFailed(new Error("port session failed")) : new ReadOnlySession("port ro");
}

async function verifySinglePortInfraError(
	lowered: LoweredNet,
	tag: string,
	where: "lookup" | "spawn",
	kind: "request" | "session" | "readonly",
): Promise<void> {
	const clock = createClock(0);
	let thrownOnce = false;
	let spawnCompleted = 0;
	const port: AgentPort = {
		findByOperationId: () => {
			if (where === "lookup" && !thrownOnce) {
				thrownOnce = true;
				return Promise.reject(makePortInfraError(kind));
			}
			return Promise.resolve(undefined);
		},
		spawn: (req) => {
			if (where === "spawn" && !thrownOnce) {
				thrownOnce = true;
				return Promise.reject(makePortInfraError(kind));
			}
			spawnCompleted += 1;
			return Promise.resolve({ conversationId: externalConversationId(`ok-${tag}-${req.operationId}`) });
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: `Infra-${tag} {{x}}` } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: `agent-infra-${tag}`,
		nonce: `ai-${tag}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: `ai-${tag}-1`, tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	clock.moveTo(10);
	await runReady();
	expect(spawnCompleted).toBe(1);
	const pending = await listPendingOps(harness, convId, context);
	expect(pending).toHaveLength(1);
	const op = pending[0];
	if (op === undefined) {
		throw new Error(`expected unpoisoned op for ${tag}`);
	}
	expect(op.dispatched).toBe(true);
	expect(op.dispatchFailed).toBeUndefined();
	expect(await deliverAgentResult(harness, convId, op.operationId, { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPersistentStorageRequestErrorStopsAfterBoundedBackoff(lowered: LoweredNet): Promise<void> {
	// 1c: Persistent StorageRequestError MUST stop retrying after MAX_INFRA_RETRIES (5 -> 6 total attempts)
	// with exponential backoff (10, 20, 40, 80, 160ms) and report durable dispatch failure!
	const clock = createClock(0);
	let lookupCalls = 0;
	const port: AgentPort = {
		findByOperationId: () => {
			lookupCalls += 1;
			return Promise.reject(new StorageRequestError("persistent storage error"));
		},
		spawn: () => Promise.resolve({ conversationId: externalConversationId("unreachable") }),
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "PersistErr {{x}}", timeoutMs: 60_000 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-persist-err",
		nonce: "ape-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "ape-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op during bounded infra backoff");
	}
	expect(lookupCalls).toBe(1);
	const expectedWakeTimes = [10, 30, 70, 150, 310];
	for (const [index, nextAt] of expectedWakeTimes.entries()) {
		expect(harness.wake()).toStrictEqual({ active: false, at: nextAt });
		clock.moveTo(nextAt - 1);
		await runReady();
		expect(lookupCalls).toBe(index + 1);
		clock.moveTo(nextAt);
		await runReady();
		expect(lookupCalls).toBe(index + 2);
	}
	expect(lookupCalls).toBe(6);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	assertFailedTaskMessage(await harness.getTask(op.taskId, context), "persistent storage error");
	expect(disk.reports()).toStrictEqual([]);
	await verifyPersistentStorageRequestErrorCapsBackoffAtDeadline(lowered);
}

async function verifyPersistentStorageRequestErrorCapsBackoffAtDeadline(lowered: LoweredNet): Promise<void> {
	// 1b: Exponential backoff sleep `until` MUST clamp to `deadlineAt` (50ms) when `current + delayMs > deadlineAt`!
	const clock = createClock(0);
	let lookupCalls = 0;
	const port: AgentPort = {
		findByOperationId: () => {
			lookupCalls += 1;
			return Promise.reject(new StorageRequestError("persistent short-deadline error"));
		},
		spawn: () => Promise.resolve({ conversationId: externalConversationId("unreachable") }),
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "ShortCap {{x}}", timeoutMs: 50 } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-persist-cap",
		nonce: "apc-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "apc-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const dispatchTaskId = await findOwnedDispatchTaskId(harness, convId);
	expect(lookupCalls).toBe(1);
	expect((await harness.getTask(dispatchTaskId, context))?.state).toMatchObject({ status: "sleeping", until: 10 });
	clock.moveTo(10);
	await runReady();
	expect(lookupCalls).toBe(2);
	expect((await harness.getTask(dispatchTaskId, context))?.state).toMatchObject({ status: "sleeping", until: 30 });
	clock.moveTo(30);
	await runReady();
	expect(lookupCalls).toBe(3);
	// Next backoff would be 30 + 40 = 70, which MUST clamp the dispatch child's own persisted `until` to deadlineAt = 50!
	expect((await harness.getTask(dispatchTaskId, context))?.state).toMatchObject({ status: "sleeping", until: 50 });
	clock.moveTo(50);
	await runReady();
	expect(lookupCalls).toBe(3);
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function findOwnedDispatchTaskId(
	harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"],
	convId: ConversationId,
): Promise<TaskId> {
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op for short-deadline backoff cap test");
	}
	const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: convId }, 20), context);
	const dispatchTaskId = tasks.items.find((task) => task.owner === op.taskId)?.id;
	if (dispatchTaskId === undefined) {
		throw new Error("expected owned dispatch child task");
	}
	return dispatchTaskId;
}

function assertFailedTaskMessage(
	task: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"]["getTask"]>>,
	substring: string,
): void {
	expect(task?.state.status).toBe("terminal");
	if (task?.state.status === "terminal" && task.state.outcome.status === "failed") {
		expect(task.state.outcome.error.message).toContain(substring);
		return;
	}
	throw new Error("expected terminal failed task");
}

async function verifyAgentThrowingColourPredicateFaultsTask(): Promise<void> {
	// 1b3: Exceptions thrown by ColourSet.contains(...) during agent settlement MUST fault the task with a report!
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	let throwOnContains = false;
	const buggyColour: ColourSet = {
		name: "Buggy",
		contains: (value) => {
			if (throwOnContains) {
				throw new Error("agent colour predicate bug");
			}
			return value === null;
		},
	};
	const inPlace: Place = { id: placeId("abug_in"), colourSet: unitColour };
	const outPlace: Place = { id: placeId("abug_out"), colourSet: buggyColour };
	const transition: HandlerTransition = {
		id: transitionId("buggy_agent"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: buggyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const exec = agentDriver.bind(
		transition,
		{ prompt: "Buggy" },
		{ namespace: "abug", clock, agentPort: scriptedAgentPort() },
	);
	const runtime = createRuntime({
		name: "agent-bug-pred",
		nonce: "abp-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime.instance(harness, convId).enqueue({ requestId: "abp-1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op for throwing predicate test");
	}
	expect(await harness.signal(op.taskId, AgentSettled, op.operationId, { variant: "ok", value: null }, context)).toBe(
		"delivered",
	);
	throwOnContains = true;
	await runReady();
	const task = await harness.getTask(op.taskId, context);
	expect(task?.state.status).toBe("terminal");
	if (task?.state.status === "terminal") {
		expect(task.state.outcome.status).toBe("faulted");
	}
	expect(await harness.snapshot(PendingOpsDoc, convId, context)).toStrictEqual({
		ops: {},
		settled: { [op.operationId]: 0 },
		settledMeta: {},
	});
	expect(
		disk.reports().some((report) => report instanceof Error && report.message.includes("agent colour predicate bug")),
	).toBe(true);
}

async function verifyAgentTimeoutTransientStorageRequestErrorRecovery(lowered: LoweredNet): Promise<void> {
	// Round 37 #3 & Round 38 #3/#4: transient/persistent StorageRequestError inside agent timeout snapshot,
	// exhaustion (19 & 21 failures), and abort (abortOwned task read + PendingOpsDoc reads) all recover cleanly.
	await runAgentTimeoutStorageFaultCase(lowered, "agent-to-stor-1", 1, false);
	await runAgentTimeoutStorageFaultCase(lowered, "agent-to-stor-4", 4, true);
	await runAgentTimeoutExhaustedCase(lowered, "agent-to-stor-19", 19, false);
	await runAgentTimeoutExhaustedCase(lowered, "agent-to-stor-21", 21, true);
	await verifyAgentAbortSurvivesAbortOwnedAndDocStorageErrors(lowered);
	await verifyAgentAbortPreservesDeliveredResultAcrossStorageErrors(lowered);
	await verifyAgentDispatchErrorRedactsSecrets(lowered);
}

async function runAgentTimeoutStorageFaultCase(
	lowered: LoweredNet,
	name: string,
	failures: number,
	needsBackoffWake: boolean,
): Promise<void> {
	const storage = new MemoryStorage();
	const port = scriptedAgentPort();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: `Timeout ${name} {{x}}`, timeoutMs: 100 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		return createRuntime({
			name,
			nonce,
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
	};
	const clock1 = createClock(0);
	const rt1 = makeRuntime("open-1", clock1);
	const proc1 = await createDisk([rt1.extension], clock1, storage).open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "ato-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	await proc1.harness.close(context);

	const clock2 = createClock(100);
	const rt2 = makeRuntime("open-2", clock2);
	const fault = wrapDocReadFaults(
		storage,
		PendingOpsDoc.definition.kind,
		failures,
		() => new StorageRequestError("transient agent timeout snapshot error"),
	);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.runReady();
	if (needsBackoffWake) {
		expect(fault.injected()).toBe(3);
		clock2.moveTo(110);
		await proc2.runReady();
	}
	expect(fault.injected()).toBe(failures);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["pr-1"],
	});
	expect((await proc2.harness.snapshot(PendingOpsDoc, convId, context))?.ops).toStrictEqual({});
	expect(disk2.reports()).toStrictEqual([]);
}

async function runAgentTimeoutExhaustedCase(
	lowered: LoweredNet,
	name: string,
	failures: number,
	parksDurably: boolean,
): Promise<void> {
	const storage = new MemoryStorage();
	const port = scriptedAgentPort();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: `Exhaust ${name} {{x}}`, timeoutMs: 100 } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		return createRuntime({
			name,
			nonce,
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
	};
	const clock1 = createClock(0);
	const rt1 = makeRuntime("open-1", clock1);
	const proc1 = await createDisk([rt1.extension], clock1, storage).open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "ate-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op before exhaustion fault injection");
	}
	await proc1.harness.close(context);

	const clock2 = createClock(100);
	const rt2 = makeRuntime("open-2", clock2);
	const fault = wrapDocReadFaults(
		storage,
		PendingOpsDoc.definition.kind,
		failures,
		() => new StorageRequestError(`persistent agent ${name}`),
	);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.runReady();
	for (const nextMs of [110, 130, 170, 250, 410]) {
		clock2.moveTo(nextMs);
		await proc2.runReady();
	}
	expect(fault.injected()).toBe(failures);
	if (parksDurably) {
		expect(await proc2.harness.getTask(op.taskId, context)).toMatchObject({ state: { status: "sleeping" } });
		clock2.moveTo(730);
		await proc2.runReady();
		expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
			[placeId("timed_out")]: ["pr-1"],
		});
	} else {
		expect(await proc2.harness.getTask(op.taskId, context)).toMatchObject({
			state: { status: "terminal", outcome: { status: "failed" } },
		});
	}
	expect(await proc2.harness.snapshot(PendingOpsDoc, convId, context)).toMatchObject({ ops: {} });
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyAgentAbortSurvivesAbortOwnedAndDocStorageErrors(lowered: LoweredNet): Promise<void> {
	await runAgentAbortFaultCase(lowered, "agent-abort-owned", "abortOwned");
	await runAgentAbortFaultCase(lowered, "agent-abort-doc", "doc");
}

async function runAgentAbortFaultCase(
	lowered: LoweredNet,
	name: string,
	faultTarget: "abortOwned" | "doc",
): Promise<void> {
	const storage = new MemoryStorage();
	const port = scriptedAgentPort();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: `Abort ${name} {{x}}`, abortVariant: "aborted" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		return createRuntime({
			name,
			nonce,
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
	};
	const clock1 = createClock(0);
	const rt1 = makeRuntime("open-1", clock1);
	const proc1 = await createDisk([rt1.extension], clock1, storage).open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "aa-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op before abort fault injection");
	}
	const dispatchTaskId = await findOwnedDispatchTaskId(proc1.harness, convId);
	await proc1.harness.close(context);

	const clock2 = createClock(0);
	const rt2 = makeRuntime("open-2", clock2);
	const fault =
		faultTarget === "abortOwned"
			? wrapTaskReadFaults(
					storage,
					dispatchTaskId,
					4,
					() => new StorageRequestError("persistent abortOwned task read error"),
				)
			: wrapDocReadFaults(
					storage,
					PendingOpsDoc.definition.kind,
					4,
					() => new StorageRequestError("persistent agent abort doc read error"),
				);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.harness.abortTask(op.taskId, context);
	await proc2.runReady();
	expect(fault.injected()).toBeGreaterThanOrEqual(1);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("cancelled")]: ["pr-1"],
	});
	expect((await proc2.harness.snapshot(PendingOpsDoc, convId, context))?.ops).toStrictEqual({});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyAgentAbortPreservesDeliveredResultAcrossStorageErrors(lowered: LoweredNet): Promise<void> {
	// Round 39 #2: an already-accepted AgentSettled result + summary MUST NOT be overwritten by abort fallback
	// after 3+ transient StorageRequestErrors during abort settlement.
	const storage = new MemoryStorage();
	const port = scriptedAgentPort();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ review: { driver: "agent", config: { prompt: "Abort keep result {{x}}", abortVariant: "aborted" } } },
			createDefaultDriverRegistry(),
			{ clock, agentPort: port },
		);
		return createRuntime({
			name: "agent-abort-keep",
			nonce,
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
	};
	const clock1 = createClock(0);
	const rt1 = makeRuntime("open-1", clock1);
	const proc1 = await createDisk([rt1.extension], clock1, storage).open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "aak-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending agent op before abort-keep delivery");
	}
	expect(
		await deliverAgentResult(
			proc1.harness,
			convId,
			op.operationId,
			{ variant: "ok", summary: "shipped-before-abort" },
			context,
		),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc1.harness.close(context);

	const clock2 = createClock(0);
	const rt2 = makeRuntime("open-2", clock2);
	const fault = wrapDocReadFaults(
		storage,
		PendingOpsDoc.definition.kind,
		4,
		() => new StorageRequestError("transient agent abort keep-result read error"),
	);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.harness.abortTask(op.taskId, context);
	await proc2.runReady();
	expect(fault.injected()).toBe(4);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("approved")]: ["pr-1"],
	});
	expect(await proc2.harness.snapshot(PendingOpsDoc, convId, context)).toMatchObject({
		ops: {},
		settledMeta: { [op.operationId]: { variant: "ok", summary: "shipped-before-abort" } },
	});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyAgentDispatchErrorRedactsSecrets(lowered: LoweredNet): Promise<void> {
	// Round 39 #3: port.spawn / port.send rejection messages containing Bearer / PAT tokens must be redacted
	// before persisting to AgentDispatchFailed and task.state.outcome.error.message.
	const clock = createClock(0);
	const bearer = "secret_agent_token_9999";
	const ghPat = "ghp_secretAgentToken123456";
	const port: AgentPort = {
		findByOperationId: () => Promise.resolve(undefined),
		spawn: () => Promise.reject(new Error(`HTTP 401 Authorization: Bearer ${bearer} token ${ghPat}`)),
		send: () => Promise.reject(new Error(`HTTP 401 Bearer ${bearer}`)),
	};
	const bound = bindLoweredNet(
		lowered,
		{ review: { driver: "agent", config: { prompt: "Redact dispatch error {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock, agentPort: port },
	);
	const runtime = createRuntime({
		name: "agent-err-redact",
		nonce: "aer-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "aer-1", tokens: { [placeId("ready")]: ["pr-1"] } }, context);
	await runReady();
	const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: convId }, 20), context);
	const serialized = JSON.stringify(tasks.items);
	expect(serialized).toContain("[REDACTED]");
	expect(serialized).not.toContain(bearer);
	expect(serialized).not.toContain(ghPat);
	expect(await harness.snapshot(PendingOpsDoc, convId, context)).toMatchObject({ ops: {} });
	expect(disk.reports()).toStrictEqual([]);
}
