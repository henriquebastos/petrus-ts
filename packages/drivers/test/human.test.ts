import {
	defineExtension,
	defineSignal,
	defineTask,
	MemoryStorage,
	SessionFailed,
	StorageRequestError,
} from "@earendil-works/pi-durable";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import type { ColourSet, Place, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { HandlerTransition } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { describe, expect, onTestFinished, test } from "vitest";
import {
	AgentSettled,
	attachDriverValidators,
	bindLoweredNet,
	createDefaultDriverRegistry,
	deliverAgentResult,
	deliverHumanDecision,
	HumanDecided,
	humanDecidedSchema,
	humanDriver,
	listPendingOps,
	operationId,
	PendingOpsDoc,
	recordPendingOp,
} from "../src/index.ts";
import { context, createClock, createDisk, createRuntimeDisk, wrapDocReadFaults } from "./disk.ts";

const gatePnet = `
net human_gate

colour Item = "ord-1" | "ord-2"

place (pending): Item
place (published): Item
place (held): Item
place (escalated): Item

(pending) -x-> [approve]
handler [approve]
  variant publish: -x-> (published)
  variant hold: -x-> (held)
  variant escalate: -x-> (escalated)
`;

function loweredGate(): LoweredNet {
	const parsed = readNet(gatePnet);
	if (!parsed.ok) {
		throw new Error(parsed.error.map((diag) => diag.message).join("; "));
	}
	return parsed.value;
}

describe("human driver", () => {
	test("publishes typed prompt/options in PendingOpsDoc, validates decisions, survives reopen, and settles cleanly", async () => {
		const lowered = loweredGate();
		const clock = createClock(10_000);
		const bound = bindLoweredNet(
			lowered,
			{
				approve: {
					driver: "human",
					config: {
						prompt: "Approve {{x}}?",
						options: [
							{ variant: "publish", label: "Publish", description: "Ship it" },
							{ variant: "hold", label: "Hold" },
						],
						timeoutMs: 30_000,
						timeoutVariant: "escalate",
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock },
		);
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "human-basic",
					nonce,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const proc1 = await disk.open();
		const convId = (await proc1.harness.root(context)).id;
		const instance1 = runtime().instance(proc1.harness, convId);

		await instance1.enqueue({ requestId: "req-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
		await proc1.runReady();

		const pending1 = await listPendingOps(proc1.harness, convId, context);
		expect(pending1).toHaveLength(1);
		const op = pending1[0];
		if (op === undefined) {
			throw new Error("expected human pending op");
		}
		expect(op).toMatchObject({
			kind: "human",
			transition: transitionId("approve"),
			prompt: "Approve ord-1?",
			options: [
				{ variant: "publish", label: "Publish", description: "Ship it" },
				{ variant: "hold", label: "Hold" },
			],
			allowedVariants: ["publish", "hold"],
			createdAt: 10_000,
			deadlineAt: 40_000,
		});
		await proc1.harness.close(context);

		// Reopen process while waiting for human input.
		const proc2 = await disk.open();
		onTestFinished(() => proc2.harness.close(context));
		expect(await listPendingOps(proc2.harness, convId, context)).toHaveLength(1);

		// Wrong value for UNIT variant is rejected as invalid before signalling (1a).
		expect(
			await deliverHumanDecision(
				proc2.harness,
				convId,
				op.operationId,
				{ variant: "publish", value: "not-null" },
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		// Passing DeliverOptions.transition also validates transition id and variant colour set (1a).
		const approveHandler = lowered.handlers[0];
		if (approveHandler === undefined) {
			throw new Error("expected approve handler");
		}
		expect(
			await deliverHumanDecision(
				proc2.harness,
				convId,
				op.operationId,
				{ variant: "publish", value: null },
				context,
				{ transition: { ...approveHandler, id: transitionId("other") } },
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		// Variant "escalate" is declared on the net but NOT in human options -> rejected as invalid.
		expect(
			await deliverHumanDecision(proc2.harness, convId, op.operationId, { variant: "escalate" }, context),
		).toStrictEqual({ accepted: false, status: "invalid" });
		// Wrong kind (agent delivery on human op) -> invalid.
		expect(
			await deliverAgentResult(proc2.harness, convId, op.operationId, { variant: "publish" }, context),
		).toStrictEqual({ accepted: false, status: "invalid" });
		// Non-JSON / explicit undefined values -> invalid without consuming the signal slot (2c).
		expect(
			await deliverHumanDecision(
				proc2.harness,
				convId,
				op.operationId,
				{ variant: "publish", value: Number.NaN },
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });
		expect(
			await deliverHumanDecision(
				proc2.harness,
				convId,
				op.operationId,
				Object.defineProperty({ variant: "publish" }, "value", { value: undefined, enumerable: true }),
				context,
			),
		).toStrictEqual({ accepted: false, status: "invalid" });

		// Valid decision settles cleanly (with matching transition option checked).
		expect(
			await deliverHumanDecision(
				proc2.harness,
				convId,
				op.operationId,
				{ variant: "publish", note: "LGTM", actor: "henrique" },
				context,
				{ transition: approveHandler },
			),
		).toStrictEqual({ accepted: true, status: "delivered" });
		await proc2.runReady();

		expect(await listPendingOps(proc2.harness, convId, context)).toStrictEqual([]);
		expect((await runtime().instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
			[placeId("published")]: ["ord-1"],
		});
		const settledDoc = await proc2.harness.snapshot(PendingOpsDoc, convId, context);
		expect(settledDoc?.settledMeta?.[op.operationId]).toStrictEqual({
			settledAt: 10_000,
			variant: "publish",
			note: "LGTM",
			actor: "henrique",
		});
		expect(
			await deliverHumanDecision(proc2.harness, convId, op.operationId, { variant: "hold" }, context),
		).toStrictEqual({ accepted: false, status: "closed" });
		expect(disk.reports()).toStrictEqual([]);
	});

	test("escalates automatically when deadline expires and handles abort-vs-decision race cleanly", async () => {
		const lowered = loweredGate();
		const clock = createClock(0);
		const bound = bindLoweredNet(
			lowered,
			{
				approve: {
					driver: "human",
					config: {
						prompt: "Review {{x}}",
						timeoutMs: 5_000,
						timeoutVariant: "escalate",
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock },
		);
		const runtime = createRuntime({
			name: "human-escalate",
			nonce: "h2",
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
		const instance = runtime.instance(harness, convId);

		// First item escalates on timeout.
		await instance.enqueue({ requestId: "req-esc", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
		await settle();
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("escalated")]: ["ord-1"] });

		// Second item is aborted before decision arrives.
		await instance.enqueue({ requestId: "req-ab", tokens: { [placeId("pending")]: ["ord-2"] } }, context);
		await runReady();
		const opId = (await listPendingOps(harness, convId, context))[0]?.operationId;
		if (opId === undefined) {
			throw new Error("expected pending human op");
		}
		expect(await instance.abort(opId, context)).toBe("marked");
		expect(await deliverHumanDecision(harness, convId, opId, { variant: "publish" }, context)).toStrictEqual({
			accepted: false,
			status: "closed",
		});
		await runReady();
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect(disk.reports()).toStrictEqual([]);
	});

	test("validates human config options and handles timeout fallback with and without declared timeout variant", async () => {
		const lowered = loweredGate();
		const clock = createClock();
		expect(() =>
			bindLoweredNet(
				lowered,
				{
					approve: {
						driver: "human",
						config: { prompt: "Pick", options: [{ variant: "missing", label: "Missing" }] },
					},
				},
				createDefaultDriverRegistry(),
				{ clock },
			),
		).toThrow('human option variant "missing" is not declared');

		const emptyTransition: HandlerTransition = {
			id: transitionId("empty"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: {},
		};
		expect(() => humanDriver.bind(emptyTransition, { prompt: "Pick" }, { namespace: "ns", clock })).toThrow(
			"human driver requires at least one declared variant",
		);

		// Timeout without timeoutVariant fails cleanly and clears PendingOpsDoc.
		const noToNet = readNet(`
net h_no_to
colour Item = "i1"
place (p_in): Item
place (p_ok): Item
place (p_to): Item
(p_in) -x-> [decide]
handler [decide]
  variant ok: -x-> (p_ok)
  variant timeout: -x-> (p_to)
`);
		if (!noToNet.ok) {
			throw new Error("invalid net");
		}
		const autoClock = createClock(0);
		const autoBound = bindLoweredNet(
			noToNet.value,
			{ decide: { driver: "human", config: { prompt: "Decide {{x}}", timeoutMs: 2_000 } } },
			createDefaultDriverRegistry(),
			{ clock: autoClock },
		);
		const autoRt = createRuntime({
			name: "human-auto-to",
			nonce: "h3",
			net: autoBound.net,
			executions: autoBound.executions,
			policy: definitionOrder,
			clock: autoClock,
			startLimit: 10,
		});
		const autoDisk = createDisk([autoRt.extension], autoClock);
		const autoProc = await autoDisk.open();
		onTestFinished(() => autoProc.harness.close(context));
		const autoConv = (await autoProc.harness.root(context)).id;
		await autoRt
			.instance(autoProc.harness, autoConv)
			.enqueue({ requestId: "a1", tokens: { [placeId("p_in")]: ["i1"] } }, context);
		await autoProc.settle();
		expect((await autoRt.instance(autoProc.harness, autoConv).state(context)).marking).toStrictEqual({
			[placeId("p_to")]: ["i1"],
		});

		// Without any timeout variant, expiry ends the task failed and clears PendingOpsDoc.
		const failClock = createClock(0);
		const failBound = bindLoweredNet(
			lowered,
			{ approve: { driver: "human", config: { prompt: "No timeout variant {{x}}", timeoutMs: 500 } } },
			createDefaultDriverRegistry(),
			{ clock: failClock },
		);
		const failRt = createRuntime({
			name: "human-fail-to",
			nonce: "h4",
			net: failBound.net,
			executions: failBound.executions,
			policy: definitionOrder,
			clock: failClock,
			startLimit: 10,
		});
		const failDisk = createDisk([failRt.extension], failClock);
		const failProc = await failDisk.open();
		onTestFinished(() => failProc.harness.close(context));
		const failConv = (await failProc.harness.root(context)).id;
		await failRt
			.instance(failProc.harness, failConv)
			.enqueue({ requestId: "f1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
		await failProc.settle();
		expect(await listPendingOps(failProc.harness, failConv, context)).toStrictEqual([]);
	});

	test("rejects direct HumanDecided signal bypassing config.options (2a) and clears PendingOpsDoc without ghost ops (1a)", async () => {
		const lowered = loweredGate();
		const clock = createClock(0);
		const bound = bindLoweredNet(
			lowered,
			{
				approve: {
					driver: "human",
					config: {
						prompt: "Approve {{x}}?",
						options: [
							{ variant: "publish", label: "Publish" },
							{ variant: "hold", label: "Hold" },
						],
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock },
		);
		const runtime = createRuntime({
			name: "human-bypass",
			nonce: "h-bypass",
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

		await instance.enqueue({ requestId: "b1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
		await runReady();
		const op = (await listPendingOps(harness, convId, context))[0];
		if (op === undefined) {
			throw new Error("expected pending human op");
		}
		// Bypass deliverHumanDecision and inject disallowed variant "escalate" directly via harness.signal.
		expect(
			await harness.signal(op.taskId, HumanDecided, op.operationId, { variant: "escalate", value: null }, context),
		).toBe("delivered");
		await runReady();

		// Must NOT fire escalate, and must clear PendingOpsDoc with zero ghost ops.
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect((await instance.state(context)).marking[placeId("escalated")]).toBeUndefined();
		expect(
			await deliverHumanDecision(harness, convId, op.operationId, { variant: "publish" }, context),
		).toStrictEqual({ accepted: false, status: "closed" });
		expect(disk.reports()).toStrictEqual([]);
	});

	test("persists original allowedVariants and timeoutVariant across reopen (2f, 2d), clears ghost op on signal version error (2g), and trusts explicit transition option (3e)", async () => {
		const lowered = loweredGate();
		await verifyPersistedHumanAllowedVariantsOnReopen(lowered);
		await verifyPersistedHumanTimeoutAcrossReopen(lowered);
		await verifySignalVersionMismatchClearsPendingOp(lowered);
		await verifyExplicitTransitionOverridesUnitHeuristic();
		await verifyCoordinatorAbortClosesHumanDelivery(lowered);
		await verifyMultiRuntimeAndFailClosedHumanValidation();
		await verifyColdProcessPersistedVariantSchemaValidation();
		await verifySameNamespaceCollidingHumanPredicatesFailClosedWithoutNonce();
		await verifyPersistedHumanAbortVariantAcrossReopen(lowered);
		await verifyHumanDeliveryRejectsNonEnumerableAccessorAndSymbolProps(lowered);
		await verifyHumanThrowingColourPredicateFaultsTask();
		await verifyHumanSettlementStorageErrorRecovery(lowered);
	});
});

async function verifyPersistedHumanAllowedVariantsOnReopen(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const narrowBound = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: {
					prompt: "Narrow {{x}}",
					options: [
						{ variant: "publish", label: "Publish" },
						{ variant: "hold", label: "Hold" },
					],
				},
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const narrowRuntime = createRuntime({
		name: "human-reopen-narrow",
		nonce: "hr-1",
		net: narrowBound.net,
		executions: narrowBound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const sharedStorage = new MemoryStorage();
	const disk = createDisk([narrowRuntime.extension], clock, sharedStorage);
	const proc1 = await disk.open();
	const convId = (await proc1.harness.root(context)).id;
	await narrowRuntime
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "r1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op");
	}
	await proc1.harness.close(context);

	// Reopen with widened config that ALSO permits "escalate" — parked task must still enforce persisted ["publish", "hold"]!
	const wideBound = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: {
					prompt: "Wide {{x}}",
					options: [
						{ variant: "publish", label: "Publish" },
						{ variant: "hold", label: "Hold" },
						{ variant: "escalate", label: "Escalate" },
					],
				},
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const wideRuntime = createRuntime({
		name: "human-reopen-narrow",
		nonce: "hr-2",
		net: wideBound.net,
		executions: wideBound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const wideDisk = createDisk([wideRuntime.extension], clock, sharedStorage);
	const proc2 = await wideDisk.open();
	onTestFinished(() => proc2.harness.close(context));
	expect(
		await proc2.harness.signal(
			op.taskId,
			HumanDecided,
			op.operationId,
			{ variant: "escalate", value: null },
			context,
		),
	).toBe("delivered");
	await proc2.runReady();
	expect(await listPendingOps(proc2.harness, convId, context)).toStrictEqual([]);
	expect(
		(await wideRuntime.instance(proc2.harness, convId).state(context)).marking[placeId("escalated")],
	).toBeUndefined();
	const task = await proc2.harness.getTask(op.taskId, context);
	expect(task?.state.status).toBe("terminal");
	if (task?.state.status === "terminal") {
		expect(task.state.outcome.status).toBe("failed");
	}
	expect(wideDisk.reports()).toStrictEqual([]);
}

async function verifyPersistedHumanTimeoutAcrossReopen(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const firstBound = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: { prompt: "Escalate {{x}}", timeoutMs: 1_000, timeoutVariant: "escalate" },
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const firstRuntime = createRuntime({
		name: "human-reopen-timeout",
		nonce: "hrt-1",
		net: firstBound.net,
		executions: firstBound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const sharedStorage = new MemoryStorage();
	const firstDisk = createDisk([firstRuntime.extension], clock, sharedStorage);
	const proc1 = await firstDisk.open();
	const convId = (await proc1.harness.root(context)).id;
	await firstRuntime
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "t1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	expect(await listPendingOps(proc1.harness, convId, context)).toHaveLength(1);
	await proc1.harness.close(context);

	// Reopen with timeoutVariant OMITTED — parked human op must still escalate using persisted timeoutVariant!
	const secondBound = bindLoweredNet(
		lowered,
		{ approve: { driver: "human", config: { prompt: "Changed {{x}}", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const secondRuntime = createRuntime({
		name: "human-reopen-timeout",
		nonce: "hrt-2",
		net: secondBound.net,
		executions: secondBound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const secondDisk = createDisk([secondRuntime.extension], clock, sharedStorage);
	const proc2 = await secondDisk.open();
	onTestFinished(() => proc2.harness.close(context));
	clock.moveTo(1_000);
	await proc2.runReady();
	expect(await listPendingOps(proc2.harness, convId, context)).toStrictEqual([]);
	expect((await secondRuntime.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("escalated")]: ["ord-1"],
	});
	expect(secondDisk.reports()).toStrictEqual([]);
}

async function verifySignalVersionMismatchClearsPendingOp(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ approve: { driver: "human", config: { prompt: "Version {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const runtime = createRuntime({
		name: "human-v2",
		nonce: "hv2",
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
		.enqueue({ requestId: "v2", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending op");
	}
	const futureSignal = defineSignal({ name: HumanDecided.name, version: 2, schema: humanDecidedSchema });
	expect(
		await harness.signal(op.taskId, futureSignal, op.operationId, { variant: "publish", value: null }, context),
	).toBe("delivered");
	await runReady();
	// Decode/version error must NOT fault or leave a ghost op!
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	const doc = await harness.snapshot(PendingOpsDoc, convId, context);
	expect(doc?.settled[op.operationId]).toBeTypeOf("number");
	expect(await harness.getTask(op.taskId, context)).toMatchObject({
		state: { status: "terminal", outcome: { status: "failed" } },
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyExplicitTransitionOverridesUnitHeuristic(): Promise<void> {
	const trickyColour: ColourSet = { name: "UNIT", contains: (token) => token === null || token === "special" };
	const inPlace: Place = { id: placeId("in_p"), colourSet: trickyColour };
	const outPlace: Place = { id: placeId("out_p"), colourSet: trickyColour };
	const transition: HandlerTransition = {
		id: transitionId("custom_h"),
		variables: { x: trickyColour },
		guard: () => true,
		inputs: [{ place: inPlace, variables: ["x"] }],
		variants: {
			ok: { value: trickyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] },
		},
	};
	const clock = createClock(0);
	const exec = humanDriver.bind(transition, { prompt: "Custom {{x}}" }, { namespace: "c-tr", clock });
	const runtime = createRuntime({
		name: "human-tricky",
		nonce: "htr",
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
	await runtime.instance(harness, convId).enqueue({ requestId: "t1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending custom UNIT op");
	}
	// Custom ColourSet accepts null and "special": nullAcceptedVariants records "ok", variantColourNames records "UNIT",
	// and cold delivery of non-null "special" fails closed without options.transition!
	expect(op.nullAcceptedVariants).toStrictEqual(["ok"]);
	expect(op.variantColourNames).toStrictEqual({ ok: "UNIT" });
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "special" }, context),
	).toStrictEqual({
		accepted: false,
		status: "invalid",
	});
	// With explicit transition, "special" is authoritatively accepted.
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "special" }, context, {
			transition,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[outPlace.id]: ["special"],
	});
	await verifyConcurrentHumanAbortDeliverRace();
}

async function verifyConcurrentHumanAbortDeliverRace(): Promise<void> {
	const clock = createClock(0);
	const bound = bindLoweredNet(
		loweredGate(),
		{ approve: { driver: "human", config: { prompt: "Race {{x}}", abortVariant: "hold" } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const { disk, runtime } = createRuntimeDisk(
		(nonce) =>
			createRuntime({
				name: "human-concurrent-race",
				nonce,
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
	const instance = runtime().instance(proc1.harness, convId);
	await instance.enqueue({ requestId: "r1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op1 = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op1 === undefined) {
		throw new Error("expected pending op1");
	}
	const [delivery1, abort1] = await Promise.all([
		deliverHumanDecision(
			proc1.harness,
			convId,
			op1.operationId,
			{ variant: "publish", note: "kept", actor: "bob" },
			context,
		),
		instance.abort(op1.operationId, context),
	]);
	await proc1.runReady();
	expect(["marked", "terminal"]).toContain(abort1);
	const state1 = await instance.state(context);
	if (delivery1.accepted) {
		expect(state1.marking).toStrictEqual({ [placeId("published")]: ["ord-1"] });
	} else {
		expect(delivery1).toStrictEqual({ accepted: false, status: "closed" });
		expect(state1.marking).toStrictEqual({ [placeId("held")]: ["ord-1"] });
	}
	await verifyPausedHumanDeliverThenAbort(runtime, disk, proc1, convId);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPausedHumanDeliverThenAbort(
	runtime: () => ReturnType<typeof createRuntime>,
	disk: ReturnType<typeof createDisk>,
	proc1: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>,
	convId: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"]["root"]>>["id"],
): Promise<void> {
	await runtime()
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "r2", tokens: { [placeId("pending")]: ["ord-2"] } }, context);
	await proc1.runReady();
	const op2 = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op2 === undefined) {
		throw new Error("expected pending op2");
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
	const delivered = await deliverHumanDecision(
		pausedHost,
		convId,
		op2.operationId,
		{ variant: "publish", note: "delivered-before-abort", actor: "carol" },
		context,
	);
	expect(delivered).toStrictEqual({ accepted: true, status: "delivered" });
	expect(await runtime().instance(paused.harness, convId).abort(op2.operationId, context)).toBe("marked");
	await paused.runReady();
	expect((await runtime().instance(paused.harness, convId).state(context)).marking[placeId("published")]).toContain(
		"ord-2",
	);
	const doc2 = await paused.harness.snapshot(PendingOpsDoc, convId, context);
	expect(doc2?.settledMeta?.[op2.operationId]).toStrictEqual({
		settledAt: 0,
		variant: "publish",
		note: "delivered-before-abort",
		actor: "carol",
	});
}

async function verifyCoordinatorAbortClosesHumanDelivery(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{ approve: { driver: "human", config: { prompt: "Coord {{x}}" } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const runtime = createRuntime({
		name: "human-coord-abort",
		nonce: "hca-1",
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
		.enqueue({ requestId: "hc1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected human pending op");
	}
	const worker = await harness.getTask(op.taskId, context);
	if (worker?.owner === undefined) {
		throw new Error("expected coordinator owner");
	}
	expect(await harness.abortTask(worker.owner, context)).toBe("marked");
	expect(await deliverHumanDecision(harness, convId, op.operationId, { variant: "publish" }, context)).toStrictEqual({
		accepted: false,
		status: "closed",
	});
	await runReady();
	expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyMultiRuntimeAndFailClosedHumanValidation(): Promise<void> {
	const enumColour: ColourSet = { name: "Priority", contains: (t) => t === "high" || t === "low" };
	const numColour: ColourSet = { name: "Score", contains: (t) => typeof t === "number" };
	const inPlace: Place = { id: placeId("h_in"), colourSet: { name: "Item", contains: (t) => t === "x" } };
	const outEnum: Place = { id: placeId("h_out_e"), colourSet: enumColour };
	const outNum: Place = { id: placeId("h_out_n"), colourSet: numColour };
	const transition1: HandlerTransition = {
		id: transitionId("triage_human"),
		variables: { x: inPlace.colourSet },
		guard: () => true,
		inputs: [{ place: inPlace, variables: ["x"] }],
		variants: {
			pick: { value: enumColour, outputs: [{ place: outEnum, expression: (_b, v) => [v] }] },
		},
	};
	const transition2: HandlerTransition = {
		id: transitionId("triage_human"),
		variables: { x: inPlace.colourSet },
		guard: () => true,
		inputs: [{ place: inPlace, variables: ["x"] }],
		variants: {
			pick: { value: numColour, outputs: [{ place: outNum, expression: (_b, v) => [v] }] },
		},
	};
	const clock = createClock(0);
	// Two runtimes sharing the EXACT same namespace + transitionId with distinct colour sets must stay isolated.
	const exec1 = humanDriver.bind(transition1, { prompt: "Pick {{x}}" }, { namespace: "shared-human-ns", clock });
	const exec2 = humanDriver.bind(transition2, { prompt: "Score {{x}}" }, { namespace: "shared-human-ns", clock });
	const runtime1 = createRuntime({
		name: "human-iso-1",
		nonce: "hi-1",
		net: { places: [inPlace, outEnum], transitions: [] },
		executions: [exec1],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const runtime2 = createRuntime({
		name: "human-iso-2",
		nonce: "hi-2",
		net: { places: [inPlace, outNum], transitions: [] },
		executions: [exec2],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([runtime1.extension], clock);
	const disk2 = createDisk([runtime2.extension], clock);
	const proc1 = await disk1.open();
	const proc2 = await disk2.open();
	onTestFinished(() => proc1.harness.close(context));
	onTestFinished(() => proc2.harness.close(context));
	const conv1 = (await proc1.harness.root(context)).id;
	const conv2 = (await proc2.harness.root(context)).id;
	await runtime1
		.instance(proc1.harness, conv1)
		.enqueue({ requestId: "he1", tokens: { [inPlace.id]: ["x"] } }, context);
	await runtime2
		.instance(proc2.harness, conv2)
		.enqueue({ requestId: "he2", tokens: { [inPlace.id]: ["x"] } }, context);
	await proc1.runReady();
	await proc2.runReady();
	const op1 = (await listPendingOps(proc1.harness, conv1, context))[0];
	const op2 = (await listPendingOps(proc2.harness, conv2, context))[0];
	if (op1 === undefined || op2 === undefined) {
		throw new Error("expected pending human ops");
	}
	expect(op1.variantSchemas).toBeUndefined();
	// Without options.transition, non-UNIT variants fail closed and leave the signal slot open!
	expect(
		await deliverHumanDecision(
			proc1.harness,
			conv1,
			op1.operationId,
			{ variant: "pick", value: "invalid-priority" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(proc1.harness, conv1, op1.operationId, { variant: "pick", value: "high" }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// With options.transition, each runtime validates against its own exact ColourSet without cross-runtime collision!
	expect(
		await deliverHumanDecision(proc1.harness, conv1, op1.operationId, { variant: "pick", value: 42 }, context, {
			transition: transition1,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(
			proc1.harness,
			conv1,
			op1.operationId,
			{ variant: "pick", value: "high", note: "urgent", actor: "alice" },
			context,
			{ transition: transition1 },
		),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc1.runReady();
	expect((await runtime1.instance(proc1.harness, conv1).state(context)).marking).toStrictEqual({
		[outEnum.id]: ["high"],
	});
	const doc1 = await proc1.harness.snapshot(PendingOpsDoc, conv1, context);
	expect(doc1?.settledMeta?.[op1.operationId]).toStrictEqual({
		settledAt: 0,
		variant: "pick",
		note: "urgent",
		actor: "alice",
	});

	expect(
		await deliverHumanDecision(proc2.harness, conv2, op2.operationId, { variant: "pick", value: "high" }, context, {
			transition: transition2,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(proc2.harness, conv2, op2.operationId, { variant: "pick", value: 42 }, context, {
			transition: transition2,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc2.runReady();
	expect((await runtime2.instance(proc2.harness, conv2).state(context)).marking).toStrictEqual({
		[outNum.id]: [42],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

function coldHumanOpExtras(mode: string): Partial<Parameters<typeof recordPendingOp>[2]> {
	const extrasByMode: Record<string, Partial<Parameters<typeof recordPendingOp>[2]>> = {
		schema: { variantSchemas: { score: { enum: ["high", "low"] } } },
		"obj-enum": { variantSchemas: { score: { enum: [{ tier: "gold" }, { tier: "silver" }] } } },
		"nullable-schema": { variantSchemas: { score: { enum: [null, "high"] } } },
		unit: { nullAcceptedVariants: ["score"] },
	};
	return extrasByMode[mode] ?? {};
}

async function verifyColdProcessPersistedVariantSchemaValidation(): Promise<void> {
	const clock = createClock(0);
	const coldTask = defineTask<
		{ readonly opId: string; readonly mode: string },
		{ readonly phase: "park" | "done" },
		null
	>({
		name: "test.cold.unregistered-human",
		version: 1,
		initial: () => ({ phase: "park" }),
		phases: {
			park: (running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await recordPendingOp(tx, runtime.conversationId, {
						operationId: operationId(running.input.opId),
						taskId: runtime.taskId,
						instanceId: runtime.conversationId,
						transition: transitionId("cold_t"),
						kind: "human",
						allowedVariants: ["score"],
						...coldHumanOpExtras(running.input.mode),
						createdAt: 0,
					});
					return {
						status: "sleeping",
						signals: [HumanDecided.key(running.input.opId)],
						checkpoint: { phase: "done" },
					};
				}, callContext),
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const ext = defineExtension({ name: "test.cold-human-ext", tasks: [coldTask] });
	const disk = createDisk([ext], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await harness.commit(async (tx) => {
		await tx.createTask(
			coldTask,
			{ opId: "cold/1", mode: "schema" },
			{ ownership: { kind: "conversation" }, conversationId: convId },
		);
		await tx.createTask(
			coldTask,
			{ opId: "cold/2", mode: "unit" },
			{ ownership: { kind: "conversation" }, conversationId: convId },
		);
		await tx.createTask(
			coldTask,
			{ opId: "cold/3", mode: "unverified" },
			{ ownership: { kind: "conversation" }, conversationId: convId },
		);
		await tx.createTask(
			coldTask,
			{ opId: "cold/4", mode: "obj-enum" },
			{ ownership: { kind: "conversation" }, conversationId: convId },
		);
		await tx.createTask(
			coldTask,
			{ opId: "cold/5", mode: "nullable-schema" },
			{ ownership: { kind: "conversation" }, conversationId: convId },
		);
	}, context);
	await runReady();

	// 1. Exact persisted variantSchemas rejects repeated invalid enums without settled-overlay errors, then accepts "high".
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/1"),
			{ variant: "score", value: "invalid-priority" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/1"),
			{ variant: "score", value: "still-invalid" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(harness, convId, operationId("cold/1"), { variant: "score", value: "high" }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	// 1b. Object-valued enum schema cached across commits rejects two invalid decisions then accepts valid retry!
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/4"),
			{ variant: "score", value: { tier: "bronze" } },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/4"),
			{ variant: "score", value: { tier: "copper" } },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/4"),
			{ variant: "score", value: { tier: "gold" } },
			context,
		),
	).toStrictEqual({ accepted: true, status: "delivered" });
	// 1c. Nullable persisted variantSchemas without nullAcceptedVariants accepts null cleanly!
	expect(
		await deliverHumanDecision(harness, convId, operationId("cold/5"), { variant: "score", value: null }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	// 2. UNIT variant accepts only null without options.transition.
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/2"),
			{ variant: "score", value: "not-null" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(harness, convId, operationId("cold/2"), { variant: "score", value: null }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	// 3. Unverified non-UNIT variant without variantSchemas fails closed when options.transition is omitted.
	expect(
		await deliverHumanDecision(
			harness,
			convId,
			operationId("cold/3"),
			{ variant: "score", value: "anything" },
			context,
		),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(harness, convId, operationId("cold/3"), { variant: "score", value: null }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	await runReady();
	expect(disk.reports()).toStrictEqual([]);

	await verifyCompletingNonAbortingParentAllowsHumanChildDelivery();
}

async function verifyCompletingNonAbortingParentAllowsHumanChildDelivery(): Promise<void> {
	// A non-aborting parent in "completing" waiting on a sleeping human child must NOT block child signal delivery!
	const clock = createClock(0);
	const childTask = defineTask<{ readonly opId: string }, { readonly phase: "park" | "done" }, null>({
		name: "test.completing-parent.human-child",
		version: 1,
		initial: () => ({ phase: "park" }),
		phases: {
			park: (running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await recordPendingOp(tx, runtime.conversationId, {
						operationId: operationId(running.input.opId),
						taskId: runtime.taskId,
						instanceId: runtime.conversationId,
						transition: transitionId("child_approve"),
						kind: "human",
						allowedVariants: ["ok"],
						nullAcceptedVariants: ["ok"],
						createdAt: 0,
					});
					return {
						status: "sleeping",
						signals: [HumanDecided.key(running.input.opId)],
						checkpoint: { phase: "done" },
					};
				}, callContext),
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const parentTask = defineTask<null, { readonly phase: "spawn" | "choose" }, null>({
		name: "test.completing-parent.owner",
		version: 1,
		initial: () => ({ phase: "spawn" }),
		phases: {
			spawn: (_running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await tx.createTask(
						childTask,
						{ opId: "child/1" },
						{ ownership: { kind: "task", taskId: runtime.taskId } },
					);
					return { status: "running", checkpoint: { phase: "choose" } };
				}, callContext),
			choose: (_running, runtime, callContext) =>
				runtime.commit(
					// Parent completes while owned child is still alive -> enters "completing" (non-aborting!) while child sleeps.
					() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
					callContext,
				),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const ext = defineExtension({ name: "test.completing-parent-ext", tasks: [parentTask, childTask] });
	const disk = createDisk([ext], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	const parentId = await harness.commit(
		(tx) => tx.createTask(parentTask, null, { ownership: { kind: "conversation" }, conversationId: convId }),
		context,
	);
	await runReady();
	expect((await harness.getTask(parentId, context))?.state.status).toBe("completing");
	expect(
		await deliverHumanDecision(harness, convId, operationId("child/1"), { variant: "ok" }, context),
	).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await harness.getTask(parentId, context))?.state.status).toBe("terminal");
	expect(disk.reports()).toStrictEqual([]);

	await verifyCompletingNonSuccessParentRejectsHumanChildDelivery("failed");
	await verifyCompletingNonSuccessParentRejectsHumanChildDelivery("aborted");
	await verifySameIdSameColourNameDifferentPredicateHumanRejected();
	await verifyTaskOwnedConversationAndBackgroundBoundaries("human");
	await verifyTaskOwnedConversationAndBackgroundBoundaries("agent");
}

async function verifyCompletingNonSuccessParentRejectsHumanChildDelivery(mode: "failed" | "aborted"): Promise<void> {
	// A parent in "completing" with a failed or aborted held outcome represents cancellation intent -> child delivery must return "closed"!
	const clock = createClock(0);
	let notifyAbortEntered = (): void => undefined;
	const abortEntered = new Promise<void>((resolve) => {
		notifyAbortEntered = resolve;
	});
	let releaseAbort = (): void => undefined;
	const abortGate = new Promise<void>((resolve) => {
		releaseAbort = resolve;
	});
	const childTask = defineTask<{ readonly opId: string }, { readonly phase: "park" | "done" }, null>({
		name: `test.completing-${mode}.human-child`,
		version: 1,
		initial: () => ({ phase: "park" }),
		phases: {
			park: (running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await recordPendingOp(tx, runtime.conversationId, {
						operationId: operationId(running.input.opId),
						taskId: runtime.taskId,
						instanceId: runtime.conversationId,
						transition: transitionId("child_approve"),
						kind: "human",
						allowedVariants: ["ok"],
						nullAcceptedVariants: ["ok"],
						createdAt: 0,
					});
					return {
						status: "sleeping",
						signals: [HumanDecided.key(running.input.opId)],
						checkpoint: { phase: "done" },
					};
				}, callContext),
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: async (_running, runtime, callContext) => {
			notifyAbortEntered();
			await abortGate;
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext);
		},
	});
	const parentTask = defineTask<null, { readonly phase: "spawn" | "choose" }, null>({
		name: `test.completing-${mode}.owner`,
		version: 1,
		initial: () => ({ phase: "spawn" }),
		phases: {
			spawn: (_running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await tx.createTask(
						childTask,
						{ opId: `child-${mode}/1` },
						{ ownership: { kind: "task", taskId: runtime.taskId } },
					);
					return { status: "running", checkpoint: { phase: "choose" } };
				}, callContext),
			choose: (_running, runtime, callContext) =>
				runtime.commit(
					() => ({
						status: "terminal",
						outcome:
							mode === "failed"
								? { status: "failed", error: { message: "parent failed" } }
								: { status: "aborted", reason: "parent aborted" },
					}),
					callContext,
				),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const ext = defineExtension({ name: `test.completing-${mode}-ext`, tasks: [parentTask, childTask] });
	const disk = createDisk([ext], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	const parentId = await harness.commit(
		(tx) => tx.createTask(parentTask, null, { ownership: { kind: "conversation" }, conversationId: convId }),
		context,
	);
	const draining = runReady();
	try {
		await abortEntered;
		const parentSnapshot = await harness.getTask(parentId, context);
		expect(parentSnapshot?.state.status).toBe("completing");
		if (parentSnapshot?.state.status === "completing") {
			expect(parentSnapshot.state.outcome.status).toBe(mode);
		}
		// Verify isOwnerClosed directly on the completing non-completed ancestor:
		// mask child.abortRequested=false AND stub tx.signal to return "delivered" if reached,
		// so removing owner.state.outcome.status !== "completed" would fail this test!
		let signalCalls = 0;
		const unmaskedChildHost = {
			snapshot: harness.snapshot.bind(harness),
			getTask: harness.getTask.bind(harness),
			resume: harness.resume.bind(harness),
			commit: <T>(
				fn: Parameters<typeof harness.commit<T>>[0],
				callContext: Parameters<typeof harness.commit<T>>[1],
			): Promise<T> =>
				harness.commit(
					(tx) =>
						fn(
							new Proxy(tx, {
								get: (target, prop) => {
									if (prop === "task") {
										return async (taskId: Parameters<typeof tx.task>[0]) => {
											const record = await target.task(taskId);
											return record !== undefined && taskId !== parentId
												? { ...record, abortRequested: false }
												: record;
										};
									}
									if (prop === "signal") {
										return (): Promise<"delivered"> => {
											signalCalls += 1;
											return Promise.resolve("delivered");
										};
									}
									const member: unknown = Reflect.get(target, prop, target);
									return typeof member === "function"
										? (...args: readonly unknown[]): unknown => Reflect.apply(member, target, args)
										: member;
								},
							}),
						),
					callContext,
				),
		};
		expect(
			await deliverHumanDecision(
				unmaskedChildHost,
				convId,
				operationId(`child-${mode}/1`),
				{ variant: "ok" },
				context,
			),
		).toStrictEqual({
			accepted: false,
			status: "closed",
		});
		expect(signalCalls).toBe(0);
	} finally {
		releaseAbort();
	}
	await draining;
	expect((await harness.getTask(parentId, context))?.state.status).toBe("terminal");
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySameIdSameColourNameDifferentPredicateHumanRejected(): Promise<void> {
	// Per-binding WeakRef registry catches a foreign human transition with identical ID AND identical colour-set name!
	const abGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" || value === "B" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const inPlace: Place = { id: placeId("in_h"), colourSet: unitColour };
	const outPlace: Place = { id: placeId("out_h"), colourSet: abGrade };
	const actualTransition: HandlerTransition = {
		id: transitionId("grade_human"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: abGrade, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const foreignTransition: HandlerTransition = {
		id: transitionId("grade_human"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: zGrade, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const exec = humanDriver.bind(actualTransition, { prompt: "Grade human" }, { namespace: "grade-h", clock });
	const runtime = createRuntime({
		name: "grade-h",
		nonce: "gh-1",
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
	await runtime.instance(harness, convId).enqueue({ requestId: "gh1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending grade_human op");
	}
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "Z" }, context, {
			transition: foreignTransition,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "B" }, context, {
			transition: actualTransition,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({ [outPlace.id]: ["B"] });
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyTaskOwnedConversationAndBackgroundBoundaries(kind: "human" | "agent"): Promise<void> {
	// 1. Ordinary task inside an aborted task-owned conversation is rejected as "closed" (tx.signal never called).
	// 2. background: true task inside the SAME aborted task-owned conversation survives owner abort and accepts delivery!
	const clock = createClock(0);
	const token = kind === "human" ? HumanDecided : AgentSettled;
	const deliver = kind === "human" ? deliverHumanDecision : deliverAgentResult;
	const ownerTask = defineTask<null, { readonly phase: "sleep" }, null>({
		name: `test.task-conv-owner.${kind}`,
		version: 1,
		initial: () => ({ phase: "sleep" }),
		phases: {
			sleep: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "sleeping", until: 100_000, checkpoint: { phase: "sleep" } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const workerTask = defineTask<{ readonly opId: string }, { readonly phase: "park" | "done" }, null>({
		name: `test.task-conv-worker.${kind}`,
		version: 1,
		initial: () => ({ phase: "park" }),
		phases: {
			park: (running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await recordPendingOp(tx, runtime.conversationId, {
						operationId: operationId(running.input.opId),
						taskId: runtime.taskId,
						instanceId: runtime.conversationId,
						transition: transitionId(`conv_${kind}`),
						kind,
						allowedVariants: ["ok"],
						nullAcceptedVariants: ["ok"],
						createdAt: 0,
					});
					return {
						status: "sleeping",
						signals: [token.key(running.input.opId)],
						checkpoint: { phase: "done" },
					};
				}, callContext),
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const ext = defineExtension({ name: `test.task-conv-ext.${kind}`, tasks: [ownerTask, workerTask] });
	const disk = createDisk([ext], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const rootId = (await harness.root(context)).id;
	const { ownerId, childConvId, fgTaskId } = await harness.commit(async (tx) => {
		const oId = await tx.createTask(ownerTask, null, { ownership: { kind: "conversation" }, conversationId: rootId });
		const childConv = await tx.createConversation({ ownership: { kind: "task", taskId: oId } });
		const fgId = await tx.createTask(
			workerTask,
			{ opId: `${kind}-fg/1` },
			{ ownership: { kind: "conversation" }, conversationId: childConv.id, background: false },
		);
		await tx.createTask(
			workerTask,
			{ opId: `${kind}-bg/1` },
			{ ownership: { kind: "conversation" }, conversationId: childConv.id, background: true },
		);
		return { ownerId: oId, childConvId: childConv.id, fgTaskId: fgId };
	}, context);
	await runReady();

	// Mark the conversation-owning task aborted (without yet draining runReady).
	await harness.abortTask(ownerId, context);

	// Mask fgTask.abortRequested=false AND stub tx.signal to return "delivered" if reached:
	// ONLY walking tx.conversation(childConvId).owner.taskId catches the aborted conversation owner!
	let fgSignalCalls = 0;
	const maskedHost = {
		snapshot: harness.snapshot.bind(harness),
		getTask: harness.getTask.bind(harness),
		resume: harness.resume.bind(harness),
		commit: <T>(
			fn: Parameters<typeof harness.commit<T>>[0],
			callContext: Parameters<typeof harness.commit<T>>[1],
		): Promise<T> =>
			harness.commit(
				(tx) =>
					fn(
						new Proxy(tx, {
							get: (target, prop) => {
								if (prop === "task") {
									return async (taskId: Parameters<typeof tx.task>[0]) => {
										const record = await target.task(taskId);
										return record !== undefined && taskId === fgTaskId
											? { ...record, abortRequested: false }
											: record;
									};
								}
								if (prop === "signal") {
									return (): Promise<"delivered"> => {
										fgSignalCalls += 1;
										return Promise.resolve("delivered");
									};
								}
								const member: unknown = Reflect.get(target, prop, target);
								return typeof member === "function"
									? (...args: readonly unknown[]): unknown => Reflect.apply(member, target, args)
									: member;
							},
						}),
					),
				callContext,
			),
	};
	expect(
		await deliver(maskedHost, childConvId, operationId(`${kind}-fg/1`), { variant: "ok" }, context),
	).toStrictEqual({
		accepted: false,
		status: "closed",
	});
	expect(fgSignalCalls).toBe(0);

	// background: true worker stops owner walk at the background boundary and accepts delivery!
	expect(await deliver(harness, childConvId, operationId(`${kind}-bg/1`), { variant: "ok" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await harness.getTask(ownerId, context))?.state.status).toBe("terminal");
	expect(disk.reports()).toStrictEqual([]);

	await verifyCompletedConversationOwnerAllowsDelivery(kind);
}

async function verifyCompletedConversationOwnerAllowsDelivery(kind: "human" | "agent"): Promise<void> {
	// A terminal conversation owner that completed successfully has NO cancellation intent: delivery must succeed!
	const clock = createClock(0);
	const token = kind === "human" ? HumanDecided : AgentSettled;
	const deliver = kind === "human" ? deliverHumanDecision : deliverAgentResult;
	const completedOwner = defineTask<null, { readonly phase: "done" }, null>({
		name: `test.completed-conv-owner.${kind}`,
		version: 1,
		initial: () => ({ phase: "done" }),
		phases: {
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const worker = defineTask<{ readonly opId: string }, { readonly phase: "park" | "done" }, null>({
		name: `test.completed-conv-worker.${kind}`,
		version: 1,
		initial: () => ({ phase: "park" }),
		phases: {
			park: (running, runtime, callContext) =>
				runtime.commit(async (tx) => {
					await recordPendingOp(tx, runtime.conversationId, {
						operationId: operationId(running.input.opId),
						taskId: runtime.taskId,
						instanceId: runtime.conversationId,
						transition: transitionId(`done_owner_${kind}`),
						kind,
						allowedVariants: ["ok"],
						nullAcceptedVariants: ["ok"],
						createdAt: 0,
					});
					return {
						status: "sleeping",
						signals: [token.key(running.input.opId)],
						checkpoint: { phase: "done" },
					};
				}, callContext),
			done: (_running, runtime, callContext) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), callContext),
		},
		abort: (_running, runtime, callContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
	});
	const ext = defineExtension({ name: `test.completed-conv-ext.${kind}`, tasks: [completedOwner, worker] });
	const disk = createDisk([ext], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const rootId = (await harness.root(context)).id;
	const { ownerId, childConvId } = await harness.commit(async (tx) => {
		const oId = await tx.createTask(completedOwner, null, {
			ownership: { kind: "conversation" },
			conversationId: rootId,
		});
		const childConv = await tx.createConversation({ ownership: { kind: "task", taskId: oId } });
		return { ownerId: oId, childConvId: childConv.id };
	}, context);
	await runReady();
	expect((await harness.getTask(ownerId, context))?.state.status).toBe("terminal");

	const workerId = await harness.commit(
		(tx) =>
			tx.createTask(
				worker,
				{ opId: `post-owner-${kind}/1` },
				{ ownership: { kind: "conversation" }, conversationId: childConvId },
			),
		context,
	);
	await runReady();
	expect(
		await deliver(harness, childConvId, operationId(`post-owner-${kind}/1`), { variant: "ok" }, context),
	).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await harness.getTask(workerId, context))?.state.status).toBe("terminal");
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySameNamespaceCollidingHumanPredicatesFailClosedWithoutNonce(): Promise<void> {
	// Two live human bindings sharing namespace, transition ID, and colour name without env.nonce must fail closed via .every()!
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	const aGrade: ColourSet = { name: "Grade", contains: (value) => value === "A" };
	const zGrade: ColourSet = { name: "Grade", contains: (value) => value === "Z" };
	const inPlace: Place = { id: placeId("in_hc"), colourSet: unitColour };
	const outA: Place = { id: placeId("out_hca"), colourSet: aGrade };
	const outZ: Place = { id: placeId("out_hcz"), colourSet: zGrade };
	const tA: HandlerTransition = {
		id: transitionId("collide_human"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: aGrade, outputs: [{ place: outA, expression: (_b, v) => [v] }] } },
	};
	const tZ: HandlerTransition = {
		id: transitionId("collide_human"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: zGrade, outputs: [{ place: outZ, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const execA = humanDriver.bind(tA, { prompt: "Collide A" }, { namespace: "shared-col-h", clock });
	const execZ = humanDriver.bind(tZ, { prompt: "Collide Z" }, { namespace: "shared-col-h", clock });
	expect(execZ.extension.name).toBeDefined();
	const rt = createRuntime({
		name: "shared-col-h",
		nonce: "sch-1",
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
	await rt.instance(harness, convId).enqueue({ requestId: "hc-1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected colliding human op");
	}
	// 1a: Unattached delivery without options.transition fails closed on non-null values and deep values.
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "Z" }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// 2e: 10,000-level nested value MUST return invalid instead of throwing RangeError!
	let deepValue: Token = "leaf";
	for (let depth = 0; depth < 10_000; depth += 1) {
		deepValue = [deepValue];
	}
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: deepValue }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	// 1a: Unused preview binding (`execZ`) MUST NOT block deterministic delivery with `{ transition: tA }` without GC!
	expect(
		await deliverHumanDecision(harness, convId, op.operationId, { variant: "ok", value: "A" }, context, {
			transition: tA,
		}),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await runReady();
	expect((await rt.instance(harness, convId).state(context)).marking).toStrictEqual({ [outA.id]: ["A"] });

	// 2a: With attachDriverValidators(host, executions), two independent Harnesses sharing identical namespace/transition
	// are 100% isolated per Harness (even without passing options.transition)!
	const rtAttA = createRuntime({
		name: "shared-col-ha",
		nonce: "scha-1",
		net: { places: [inPlace, outA], transitions: [] },
		executions: [execA],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const rtAttZ = createRuntime({
		name: "shared-col-hz",
		nonce: "schz-1",
		net: { places: [inPlace, outZ], transitions: [] },
		executions: [execZ],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const diskA = createDisk([rtAttA.extension], clock);
	const diskZ = createDisk([rtAttZ.extension], clock);
	const procA = await diskA.open();
	const procZ = await diskZ.open();
	onTestFinished(() => procA.harness.close(context));
	onTestFinished(() => procZ.harness.close(context));
	const convA = (await procA.harness.root(context)).id;
	const convZ = (await procZ.harness.root(context)).id;
	await rtAttA
		.instance(procA.harness, convA)
		.enqueue({ requestId: "ha-1", tokens: { [inPlace.id]: [null] } }, context);
	await rtAttZ
		.instance(procZ.harness, convZ)
		.enqueue({ requestId: "hz-1", tokens: { [inPlace.id]: [null] } }, context);
	await procA.runReady();
	await procZ.runReady();
	const opA = (await listPendingOps(procA.harness, convA, context))[0];
	const opZ = (await listPendingOps(procZ.harness, convZ, context))[0];
	if (opA === undefined || opZ === undefined) {
		throw new Error("expected attached human ops on both Harnesses");
	}
	// Before attaching, unattached delivery without options.transition fails closed on non-null values.
	expect(
		await deliverHumanDecision(procA.harness, convA, opA.operationId, { variant: "ok", value: "A" }, context),
	).toStrictEqual({ accepted: false, status: "invalid" });
	attachDriverValidators(procA.harness, [execA]);
	attachDriverValidators(procZ.harness, [execZ]);
	expect(
		await deliverHumanDecision(procA.harness, convA, opA.operationId, { variant: "ok", value: "Z" }, context, {
			transition: tZ,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(procA.harness, convA, opA.operationId, { variant: "ok", value: "A" }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	expect(
		await deliverHumanDecision(procZ.harness, convZ, opZ.operationId, { variant: "ok", value: "A" }, context, {
			transition: tA,
		}),
	).toStrictEqual({ accepted: false, status: "invalid" });
	expect(
		await deliverHumanDecision(procZ.harness, convZ, opZ.operationId, { variant: "ok", value: "Z" }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await procA.runReady();
	await procZ.runReady();
	expect((await rtAttA.instance(procA.harness, convA).state(context)).marking).toStrictEqual({ [outA.id]: ["A"] });
	expect((await rtAttZ.instance(procZ.harness, convZ).state(context)).marking).toStrictEqual({ [outZ.id]: ["Z"] });
	expect(diskA.reports()).toStrictEqual([]);
	expect(diskZ.reports()).toStrictEqual([]);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyPersistedHumanAbortVariantAcrossReopen(lowered: LoweredNet): Promise<void> {
	// 2a: Removing abortVariant on reopen must NOT drop the snapshotted abortVariant on an in-flight human op!
	const clock = createClock(0);
	const sharedStorage = new MemoryStorage();
	const boundWithAbort = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: {
					prompt: "Approve {{x}}",
					options: [{ variant: "publish", label: "Publish" }],
					abortVariant: "hold",
				},
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const rt1 = createRuntime({
		name: "human-reopen-abort",
		nonce: "hra-1",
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
		.enqueue({ requestId: "ha-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op before reopen");
	}
	await proc1.harness.close(context);

	// Reopen with abortVariant removed!
	const boundNoAbort = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: {
					prompt: "Approve {{x}}",
					options: [{ variant: "publish", label: "Publish" }],
				},
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const rt2 = createRuntime({
		name: "human-reopen-abort",
		nonce: "hra-2",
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
		[placeId("held")]: ["ord-1"],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyHumanDeliveryRejectsNonEnumerableAccessorAndSymbolProps(lowered: LoweredNet): Promise<void> {
	// 1a4: Non-enumerable `value: "wrong"`, getter `value`, and symbol keys must be rejected as "invalid"!
	const clock = createClock(0);
	const bound = bindLoweredNet(
		lowered,
		{
			approve: {
				driver: "human",
				config: { prompt: "StrictHuman {{x}}", options: [{ variant: "publish", label: "Publish" }] },
			},
		},
		createDefaultDriverRegistry(),
		{ clock },
	);
	const runtime = createRuntime({
		name: "human-strict-props",
		nonce: "hsp-1",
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
		.enqueue({ requestId: "hsp-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op for strict property validation");
	}
	let getterCalls = 0;
	const hiddenValue = { variant: "publish" };
	Object.defineProperty(hiddenValue, "value", { value: "wrong", enumerable: false });
	const getterValue = {
		variant: "publish",
		get value() {
			getterCalls += 1;
			return null;
		},
	};
	const symbolKeyed = Object.assign({ variant: "publish" }, { [Symbol("extra")]: "nope" });
	for (const bad of [hiddenValue, getterValue, symbolKeyed]) {
		expect(await deliverHumanDecision(harness, convId, op.operationId, bad, context)).toStrictEqual({
			accepted: false,
			status: "invalid",
		});
	}
	expect(getterCalls).toBe(0);
	expect(await deliverHumanDecision(harness, convId, op.operationId, { variant: "publish" }, context)).toStrictEqual({
		accepted: true,
		status: "delivered",
	});
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("published")]: ["ord-1"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyHumanThrowingColourPredicateFaultsTask(): Promise<void> {
	// 1b3: Exceptions thrown by ColourSet.contains(...) during human settlement MUST fault the task with a report!
	const unitColour: ColourSet = { name: "UNIT", contains: (value) => value === null };
	let throwOnContains = false;
	const buggyColour: ColourSet = {
		name: "Buggy",
		contains: (value) => {
			if (throwOnContains) {
				throw new Error("human colour predicate bug");
			}
			return value === null;
		},
	};
	const inPlace: Place = { id: placeId("hbug_in"), colourSet: unitColour };
	const outPlace: Place = { id: placeId("hbug_out"), colourSet: buggyColour };
	const transition: HandlerTransition = {
		id: transitionId("buggy_human"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: unitColour },
		guard: () => true,
		variants: { ok: { value: buggyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const clock = createClock(0);
	const exec = humanDriver.bind(transition, { prompt: "Buggy?" }, { namespace: "hbug", clock });
	const runtime = createRuntime({
		name: "human-bug-pred",
		nonce: "hbp-1",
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
	await runtime.instance(harness, convId).enqueue({ requestId: "hbp-1", tokens: { [inPlace.id]: [null] } }, context);
	await runReady();
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op for throwing predicate test");
	}
	expect(await harness.signal(op.taskId, HumanDecided, op.operationId, { variant: "ok", value: null }, context)).toBe(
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
		disk.reports().some((report) => report instanceof Error && report.message.includes("human colour predicate bug")),
	).toBe(true);
}

async function prepareDeliveredHumanReopen(
	lowered: LoweredNet,
	name: string,
): Promise<{
	readonly storage: MemoryStorage;
	readonly convId: Parameters<typeof listPendingOps>[1];
	readonly opId: ReturnType<typeof operationId>;
	readonly taskId: Parameters<Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"]["getTask"]>[0];
	readonly makeRuntime: (nonce: string, clock: ReturnType<typeof createClock>) => ReturnType<typeof createRuntime>;
}> {
	const storage = new MemoryStorage();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ approve: { driver: "human", config: { prompt: `Approve ${name} {{x}}` } } },
			createDefaultDriverRegistry(),
			{ clock },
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
		.enqueue({ requestId: "hs-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op before storage fault injection");
	}
	expect(
		await deliverHumanDecision(proc1.harness, convId, op.operationId, { variant: "publish" }, context),
	).toStrictEqual({ accepted: true, status: "delivered" });
	await proc1.harness.close(context);
	return { storage, convId, opId: op.operationId, taskId: op.taskId, makeRuntime };
}

async function verifyHumanSettlementStorageErrorRecovery(lowered: LoweredNet): Promise<void> {
	// Round 37 #2 & Round 38 #3/#4: transient StorageRequestError retries in-turn, persistent backs off durably,
	// 19+ consecutive failures (exhausted commit retry + durable park) never fault, abort survives 4+ StorageRequestErrors,
	// and SessionFailed preserves PendingOpsDoc for healthy reopen.
	await verifyHumanSingleStorageRequestErrorInTurn(lowered);
	await verifyHumanBackoffStorageRequestErrorRecovery(lowered);
	await verifyHumanExhaustedStorageRequestErrorFailsCleanly(lowered);
	await verifyHumanExhausted19And21FailuresNeverFault(lowered);
	await verifyHumanAbortSurvivesPersistentStorageRequestErrors(lowered);
	await verifyHumanAbortPreservesDeliveredDecisionAcrossStorageErrors(lowered);
	await verifyHumanSessionFailedPreservesPendingOpForReopen(lowered);
}

async function verifyHumanSingleStorageRequestErrorInTurn(lowered: LoweredNet): Promise<void> {
	const prep = await prepareDeliveredHumanReopen(lowered, "human-stor-inturn");
	const clock = createClock(0);
	const rt = prep.makeRuntime("open-2", clock);
	const fault = wrapDocReadFaults(
		prep.storage,
		PendingOpsDoc.definition.kind,
		1,
		() => new StorageRequestError("transient human read"),
	);
	const disk = createDisk([rt.extension], clock, fault.storage);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	await runReady();
	expect(fault.injected()).toBe(1);
	expect((await rt.instance(harness, prep.convId).state(context)).marking).toStrictEqual({
		[placeId("published")]: ["ord-1"],
	});
	expect((await harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops).toStrictEqual({});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyHumanBackoffStorageRequestErrorRecovery(lowered: LoweredNet): Promise<void> {
	const prep = await prepareDeliveredHumanReopen(lowered, "human-stor-backoff");
	const clock = createClock(0);
	const rt = prep.makeRuntime("open-2", clock);
	const fault = wrapDocReadFaults(
		prep.storage,
		PendingOpsDoc.definition.kind,
		4,
		() => new StorageRequestError("multi transient human read"),
	);
	const disk = createDisk([rt.extension], clock, fault.storage);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	await runReady();
	expect(fault.injected()).toBe(3);
	clock.moveTo(10);
	await runReady();
	expect(fault.injected()).toBe(4);
	expect((await rt.instance(harness, prep.convId).state(context)).marking).toStrictEqual({
		[placeId("published")]: ["ord-1"],
	});
	expect((await harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops).toStrictEqual({});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyHumanExhaustedStorageRequestErrorFailsCleanly(lowered: LoweredNet): Promise<void> {
	const prep = await prepareDeliveredHumanReopen(lowered, "human-stor-exhaust");
	const clock = createClock(0);
	const rt = prep.makeRuntime("open-2", clock);
	// 3 in-turn attempts x 6 wakes = 18 failures; the terminal commit on exhaustion (call 19) succeeds and clears PendingOpsDoc.
	const fault = wrapDocReadFaults(
		prep.storage,
		PendingOpsDoc.definition.kind,
		18,
		() => new StorageRequestError("persistent human read error"),
	);
	const disk = createDisk([rt.extension], clock, fault.storage);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	await runReady();
	for (const nextMs of [10, 30, 70, 150, 310]) {
		clock.moveTo(nextMs);
		await runReady();
	}
	expect(fault.injected()).toBe(18);
	expect(await harness.getTask(prep.taskId, context)).toMatchObject({
		state: { status: "terminal", outcome: { status: "failed" } },
	});
	expect((await harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops).toStrictEqual({});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyHumanExhausted19And21FailuresNeverFault(lowered: LoweredNet): Promise<void> {
	// 19 failures: 18 reads + 1 failure inside exhausted commitSettledOutcome -> retries in-turn and settles failed!
	await runHumanExhaustedCase(lowered, "human-stor-19", 19, false);
	// 21 failures: 18 reads + all 3 exhaustion commit retries fail -> parks durably via sleepUntil(+320ms) -> recovers on wake!
	await runHumanExhaustedCase(lowered, "human-stor-21", 21, true);
}

async function runHumanExhaustedCase(
	lowered: LoweredNet,
	name: string,
	failures: number,
	parksDurably: boolean,
): Promise<void> {
	const prep = await prepareDeliveredHumanReopen(lowered, name);
	const clock = createClock(0);
	const rt = prep.makeRuntime("open-2", clock);
	const fault = wrapDocReadFaults(
		prep.storage,
		PendingOpsDoc.definition.kind,
		failures,
		() => new StorageRequestError(`persistent ${name}`),
	);
	const disk = createDisk([rt.extension], clock, fault.storage);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	await runReady();
	for (const nextMs of [10, 30, 70, 150, 310]) {
		clock.moveTo(nextMs);
		await runReady();
	}
	expect(fault.injected()).toBe(failures);
	if (parksDurably) {
		expect((await harness.getTask(prep.taskId, context))?.state.status).toBe("sleeping");
		clock.moveTo(630);
		await runReady();
		expect((await rt.instance(harness, prep.convId).state(context)).marking).toStrictEqual({
			[placeId("published")]: ["ord-1"],
		});
	} else {
		expect(await harness.getTask(prep.taskId, context)).toMatchObject({
			state: { status: "terminal", outcome: { status: "failed" } },
		});
	}
	expect((await harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops).toStrictEqual({});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyHumanAbortSurvivesPersistentStorageRequestErrors(lowered: LoweredNet): Promise<void> {
	const storage = new MemoryStorage();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ approve: { driver: "human", config: { prompt: "Abort storage test {{x}}", abortVariant: "escalate" } } },
			createDefaultDriverRegistry(),
			{ clock },
		);
		return createRuntime({
			name: "human-abort-stor",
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
		.enqueue({ requestId: "ha-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op before abort storage fault");
	}
	await proc1.harness.close(context);

	// Reopen on storage failing 4 consecutive PendingOpsDoc reads during abort -> falls back to abort commit retries!
	const clock2 = createClock(0);
	const rt2 = makeRuntime("open-2", clock2);
	const fault = wrapDocReadFaults(
		storage,
		PendingOpsDoc.definition.kind,
		4,
		() => new StorageRequestError("transient human abort doc read"),
	);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.harness.abortTask(op.taskId, context);
	await proc2.runReady();
	expect(fault.injected()).toBe(4);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("escalated")]: ["ord-1"],
	});
	expect((await proc2.harness.snapshot(PendingOpsDoc, convId, context))?.ops).toStrictEqual({});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyHumanAbortPreservesDeliveredDecisionAcrossStorageErrors(lowered: LoweredNet): Promise<void> {
	// Round 39 #2: an already-accepted human decision + note/actor MUST NOT be overwritten by abort fallback
	// even after 3+ transient StorageRequestErrors during abort settlement.
	const storage = new MemoryStorage();
	const makeRuntime = (nonce: string, clock: ReturnType<typeof createClock>): ReturnType<typeof createRuntime> => {
		const bound = bindLoweredNet(
			lowered,
			{ approve: { driver: "human", config: { prompt: "Abort keep decision {{x}}", abortVariant: "escalate" } } },
			createDefaultDriverRegistry(),
			{ clock },
		);
		return createRuntime({
			name: "human-abort-keep",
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
		.enqueue({ requestId: "hak-1", tokens: { [placeId("pending")]: ["ord-1"] } }, context);
	await proc1.runReady();
	const op = (await listPendingOps(proc1.harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected pending human op before abort-keep delivery");
	}
	expect(
		await deliverHumanDecision(
			proc1.harness,
			convId,
			op.operationId,
			{ variant: "publish", note: "approved-before-abort", actor: "alice" },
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
		() => new StorageRequestError("transient human abort keep-decision read error"),
	);
	const disk2 = createDisk([rt2.extension], clock2, fault.storage);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	await proc2.harness.abortTask(op.taskId, context);
	await proc2.runReady();
	expect(fault.injected()).toBe(4);
	expect((await rt2.instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("published")]: ["ord-1"],
	});
	expect(await proc2.harness.snapshot(PendingOpsDoc, convId, context)).toMatchObject({
		ops: {},
		settledMeta: { [op.operationId]: { variant: "publish", note: "approved-before-abort", actor: "alice" } },
	});
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyHumanSessionFailedPreservesPendingOpForReopen(lowered: LoweredNet): Promise<void> {
	const prep = await prepareDeliveredHumanReopen(lowered, "human-stor-session");
	const clock2 = createClock(0);
	const rt2 = prep.makeRuntime("open-2", clock2);
	const fault = wrapDocReadFaults(
		prep.storage,
		PendingOpsDoc.definition.kind,
		1,
		() => new SessionFailed(new Error("session closed mid-settlement")),
	);
	const proc2 = await createDisk([rt2.extension], clock2, fault.storage).open();
	await proc2.runReady().catch(() => undefined);
	await proc2.harness.close(context).catch(() => undefined);
	expect(fault.injected()).toBe(1);

	const clock3 = createClock(0);
	const rt3 = prep.makeRuntime("open-3", clock3);
	const disk3 = createDisk([rt3.extension], clock3, prep.storage);
	const proc3 = await disk3.open();
	onTestFinished(() => proc3.harness.close(context));
	expect((await proc3.harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops[prep.opId]).toBeDefined();
	await proc3.runReady();
	expect((await rt3.instance(proc3.harness, prep.convId).state(context)).marking).toStrictEqual({
		[placeId("published")]: ["ord-1"],
	});
	expect((await proc3.harness.snapshot(PendingOpsDoc, prep.convId, context))?.ops).toStrictEqual({});
	expect(disk3.reports()).toStrictEqual([]);
}
