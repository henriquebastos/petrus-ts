import { createDriverTestRuntime } from "./disk.ts";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { readNet } from "@petrus/net-text";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { AgentDispatchHandle, AgentPort, HandlerBinding, OperationId } from "../src/index.ts";
import {
	bindLoweredNet,
	createDefaultDriverRegistry,
	deliverAgentResult,
	deliverHumanDecision,
	externalConversationId,
	listPendingOps,
	operationId,
	PendingOpsDoc,
	scriptedAgentPort,
} from "../src/index.ts";
import type { Disk, Process } from "./disk.ts";
import { context, createClock, createRuntimeDisk } from "./disk.ts";

const modelPnet = `
net signal_model

colour Item = "i1"

place (ready): Item
place (ok_p): Item
place (timeout_p): Item
place (aborted_p): Item

(ready) -x-> [step]
handler [step]
  variant ok: -x-> (ok_p)
  variant timeout: -x-> (timeout_p)
  variant aborted: -x-> (aborted_p)
`;

type InvalidKind = "deliverBadVariant" | "deliverBadValue" | "deliverWrongKind";

type Action =
	| { readonly kind: "deliverValid" }
	| { readonly kind: InvalidKind }
	| { readonly kind: "advance"; readonly ms: number }
	| { readonly kind: "abort" }
	| { readonly kind: "reopen" }
	| { readonly kind: "runReady" };

type ModelState = {
	phase: "sleeping" | "signalled" | "aborted" | "settled";
	terminalPlace: "ok_p" | "timeout_p" | "aborted_p" | undefined;
	terminalOutcome: "completed" | "aborted" | "failed" | undefined;
	time: number;
	readonly deadline: number;
};

type DispatchMode = "normal" | "settleInDispatch" | "rejectInDispatch" | "rejectAfterDeliver";

type StepContext = {
	readonly action: Action;
	readonly driverKind: "agent" | "human";
	readonly opId: OperationId;
	readonly taskId: TaskId;
	readonly convId: ConversationId;
	readonly model: ModelState;
	readonly disk: Disk;
	readonly runtime: ReturnType<typeof createDriverTestRuntime>;
	readonly proc: Process;
};

const actionArb: fc.Arbitrary<Action> = fc.oneof(
	fc.constant<Action>({ kind: "deliverValid" }),
	fc.constant<Action>({ kind: "deliverBadVariant" }),
	fc.constant<Action>({ kind: "deliverBadValue" }),
	fc.constant<Action>({ kind: "deliverWrongKind" }),
	fc.record({ kind: fc.constant<"advance">("advance"), ms: fc.constantFrom(500, 1_000, 5_000) }),
	fc.constant<Action>({ kind: "abort" }),
	fc.constant<Action>({ kind: "reopen" }),
	fc.constant<Action>({ kind: "runReady" }),
);

function driverBindingFor(driverKind: "agent" | "human"): HandlerBinding {
	if (driverKind === "agent") {
		return {
			driver: "agent",
			config: { prompt: "Go {{x}}", timeoutMs: 3_000, timeoutVariant: "timeout", abortVariant: "aborted" },
		};
	}
	return {
		driver: "human",
		config: {
			prompt: "Go {{x}}",
			options: [{ variant: "ok", label: "OK" }],
			timeoutMs: 3_000,
			timeoutVariant: "timeout",
			abortVariant: "aborted",
		},
	};
}

function buildModelRuntime(
	driverKind: "agent" | "human",
	clock: ReturnType<typeof createClock>,
	port: AgentPort = scriptedAgentPort(),
	nonce = "m1",
): ReturnType<typeof createDriverTestRuntime> {
	const parsed = readNet(modelPnet);
	if (!parsed.ok) {
		throw new Error("invalid model net");
	}
	const bound = bindLoweredNet(parsed.value, { step: driverBindingFor(driverKind) }, createDefaultDriverRegistry(), {
		clock,
		agentPort: port,
	});
	return createDriverTestRuntime({
		name: `model-${driverKind}`,
		nonce,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
}

type ModelPortHolder = {
	harness: StepContext["proc"]["harness"] | undefined;
	capturedTaskId: TaskId | undefined;
};

async function runSignalModelTrace(
	driverKind: "agent" | "human",
	dispatchMode: DispatchMode,
	actions: readonly Action[],
): Promise<void> {
	const clock = createClock(0);
	const holder: ModelPortHolder = { harness: undefined, capturedTaskId: undefined };
	const port = buildModelPort(dispatchMode, holder);
	const { disk, runtime } = createRuntimeDisk((nonce) => buildModelRuntime(driverKind, clock, port, nonce), clock);
	let proc = await disk.open();
	holder.harness = proc.harness;
	try {
		const convId = (await proc.harness.root(context)).id;
		await runtime()
			.instance(proc.harness, convId)
			.enqueue({ requestId: "r1", tokens: { [placeId("ready")]: ["i1"] } }, context);
		await proc.runReady();
		const started = await captureStartedModel(proc.harness, convId, driverKind, dispatchMode, holder.capturedTaskId);
		for (const action of actions) {
			proc = await applyAction({
				action,
				driverKind,
				opId: started.opId,
				taskId: started.taskId,
				convId,
				model: started.model,
				disk,
				runtime: runtime(),
				proc,
			});
			holder.harness = proc.harness;
			await assertModelConsistency(proc.harness, runtime(), convId, started.opId, started.taskId, started.model);
		}
		expect(disk.reports()).toStrictEqual([]);
	} finally {
		await proc.harness.close(context);
	}
}

function buildModelPort(dispatchMode: DispatchMode, holder: ModelPortHolder): AgentPort {
	if (dispatchMode === "normal") {
		return scriptedAgentPort();
	}
	let spawned = false;
	return {
		findByOperationId: () =>
			Promise.resolve(spawned ? { conversationId: externalConversationId("dispatch-conv") } : undefined),
		spawn: async (req): Promise<AgentDispatchHandle> => {
			await captureAndDeliverInSpawn(dispatchMode, holder, req.instanceId, req.operationId);
			spawned = true;
			return { conversationId: externalConversationId("dispatch-conv") };
		},
		send: (req) => Promise.resolve({ conversationId: req.conversationId }),
	};
}

async function captureAndDeliverInSpawn(
	dispatchMode: Exclude<DispatchMode, "normal">,
	holder: ModelPortHolder,
	instanceId: ConversationId,
	opId: string,
): Promise<void> {
	if (holder.harness === undefined) {
		return;
	}
	holder.capturedTaskId = (await listPendingOps(holder.harness, instanceId, context))[0]?.taskId;
	if (dispatchMode === "rejectInDispatch") {
		throw new Error("scripted dispatch failure");
	}
	const delivery = await deliverAgentResult(holder.harness, instanceId, operationId(opId), { variant: "ok" }, context);
	expect(delivery).toStrictEqual({ accepted: true, status: "delivered" });
	if (dispatchMode === "rejectAfterDeliver") {
		throw new Error("failure after delivery");
	}
}

async function captureStartedModel(
	harness: StepContext["proc"]["harness"],
	convId: ConversationId,
	driverKind: "agent" | "human",
	dispatchMode: DispatchMode,
	capturedTaskId: TaskId | undefined,
): Promise<{ readonly opId: OperationId; readonly taskId: TaskId; readonly model: ModelState }> {
	if (driverKind === "agent" && dispatchMode !== "normal") {
		return captureDispatchSettledModel(harness, convId, dispatchMode, capturedTaskId);
	}
	const op = (await listPendingOps(harness, convId, context))[0];
	if (op === undefined) {
		throw new Error("expected active pending op");
	}
	return {
		opId: op.operationId,
		taskId: op.taskId,
		model: { phase: "sleeping", terminalPlace: undefined, terminalOutcome: undefined, time: 0, deadline: 3_000 },
	};
}

async function captureDispatchSettledModel(
	harness: StepContext["proc"]["harness"],
	convId: ConversationId,
	dispatchMode: Exclude<DispatchMode, "normal">,
	capturedTaskId: TaskId | undefined,
): Promise<{ readonly opId: OperationId; readonly taskId: TaskId; readonly model: ModelState }> {
	const doc = await harness.snapshot(PendingOpsDoc, convId, context);
	expect(doc?.ops).toStrictEqual({});
	expect(doc?.settled["step/1"]).toBeTypeOf("number");
	if (capturedTaskId === undefined) {
		throw new Error("expected captured taskId during dispatch");
	}
	return { opId: operationId("step/1"), taskId: capturedTaskId, model: settledModelForDispatchMode(dispatchMode) };
}

function settledModelForDispatchMode(dispatchMode: Exclude<DispatchMode, "normal">): ModelState {
	if (dispatchMode === "rejectInDispatch") {
		return { phase: "settled", terminalPlace: undefined, terminalOutcome: "failed", time: 0, deadline: 3_000 };
	}
	return { phase: "settled", terminalPlace: "ok_p", terminalOutcome: "completed", time: 0, deadline: 3_000 };
}

const simpleActions: Readonly<
	Record<"deliverValid" | "abort" | "reopen" | "runReady", (ctx: StepContext) => Promise<StepContext["proc"]>>
> = {
	deliverValid: async (ctx) => {
		await applyValidDelivery(ctx);
		return ctx.proc;
	},
	abort: async (ctx) => {
		await applyAbort(ctx);
		return ctx.proc;
	},
	reopen: async (ctx) => {
		await ctx.proc.harness.close(context);
		return ctx.disk.open();
	},
	runReady: async (ctx) => {
		await applyRunReady(ctx);
		return ctx.proc;
	},
};

async function applyAction(ctx: StepContext): Promise<StepContext["proc"]> {
	const { action } = ctx;
	if (action.kind === "advance") {
		ctx.disk.clock.moveTo(ctx.model.time + action.ms);
		ctx.model.time += action.ms;
		return ctx.proc;
	}
	if (action.kind === "deliverBadVariant" || action.kind === "deliverBadValue" || action.kind === "deliverWrongKind") {
		await applyInvalidDelivery(ctx, action.kind);
		return ctx.proc;
	}
	return simpleActions[action.kind](ctx);
}

async function applyValidDelivery(ctx: StepContext): Promise<void> {
	const deliver = ctx.driverKind === "agent" ? deliverAgentResult : deliverHumanDecision;
	const res = await deliver(ctx.proc.harness, ctx.convId, ctx.opId, { variant: "ok", value: null }, context);
	const expected = expectedValidStatus(ctx.model);
	expect(res).toStrictEqual({ accepted: expected === "delivered", status: expected });
	// Harness.signal enables scheduling immediately; drain so both delivery and deadline expiry settle deterministically.
	if (ctx.model.phase === "sleeping") {
		await ctx.proc.runReady();
		ctx.model.phase = "settled";
		ctx.model.terminalPlace = expected === "delivered" ? "ok_p" : "timeout_p";
		ctx.model.terminalOutcome = "completed";
	}
}

function expectedValidStatus(model: ModelState): "delivered" | "closed" {
	if (model.phase !== "sleeping" || model.time >= model.deadline) {
		return "closed";
	}
	return "delivered";
}

async function applyInvalidDelivery(ctx: StepContext, kind: InvalidKind): Promise<void> {
	const deliver = pickInvalidDeliverFn(ctx.driverKind, kind);
	const payload = invalidPayloadFor(kind);
	const res = await deliver(ctx.proc.harness, ctx.convId, ctx.opId, payload, context);
	const expected = ctx.model.phase === "settled" ? "closed" : "invalid";
	expect(res).toStrictEqual({ accepted: false, status: expected });
}

function pickInvalidDeliverFn(driverKind: "agent" | "human", kind: InvalidKind): typeof deliverAgentResult {
	const useOpposite = kind === "deliverWrongKind";
	const targetAgent = useOpposite ? driverKind === "human" : driverKind === "agent";
	return targetAgent ? deliverAgentResult : deliverHumanDecision;
}

function invalidPayloadFor(kind: InvalidKind): { readonly variant: string; readonly value: string | null } {
	if (kind === "deliverBadVariant") {
		return { variant: "unknown_variant", value: null };
	}
	return kind === "deliverBadValue" ? { variant: "ok", value: "not-unit" } : { variant: "ok", value: null };
}

async function applyAbort(ctx: StepContext): Promise<void> {
	if (ctx.model.phase === "settled") {
		if (ctx.model.terminalOutcome === "failed") {
			// Failed execution remains in activeFirings until resolved; abort returns terminal for the failed task.
			expect(await ctx.runtime.instance(ctx.proc.harness, ctx.convId).abort(ctx.opId, context)).toBe("terminal");
			return;
		}
		// Settled firings are removed from activeFirings once completed, so abort rejects unknown active firing IDs.
		await expect(ctx.runtime.instance(ctx.proc.harness, ctx.convId).abort(ctx.opId, context)).rejects.toThrow(
			"no active firing",
		);
		return;
	}
	const res = await ctx.runtime.instance(ctx.proc.harness, ctx.convId).abort(ctx.opId, context);
	expect(res).toBe("marked");
	// Delivery racing with an already-marked abort must immediately report "closed".
	const deliver = ctx.driverKind === "agent" ? deliverAgentResult : deliverHumanDecision;
	const race = await deliver(ctx.proc.harness, ctx.convId, ctx.opId, { variant: "ok", value: null }, context);
	expect(race).toStrictEqual({ accepted: false, status: "closed" });
	await ctx.proc.runReady();
	ctx.model.phase = "settled";
	ctx.model.terminalPlace = "aborted_p";
	ctx.model.terminalOutcome = "aborted";
}

async function applyRunReady(ctx: StepContext): Promise<void> {
	await ctx.proc.runReady();
	if (ctx.model.phase === "aborted") {
		ctx.model.phase = "settled";
		ctx.model.terminalPlace = "aborted_p";
		ctx.model.terminalOutcome = "aborted";
	} else if (ctx.model.phase === "sleeping" && ctx.model.time >= ctx.model.deadline) {
		ctx.model.phase = "settled";
		ctx.model.terminalPlace = "timeout_p";
		ctx.model.terminalOutcome = "completed";
	}
}

async function assertModelConsistency(
	harness: StepContext["proc"]["harness"],
	runtime: StepContext["runtime"],
	convId: ConversationId,
	opId: string,
	taskId: TaskId,
	model: ModelState,
): Promise<void> {
	const pending = await listPendingOps(harness, convId, context);
	const doc = await harness.snapshot(PendingOpsDoc, convId, context);
	if (model.phase === "settled") {
		assertSettledDoc(pending, doc, opId);
		await assertSettledTaskAndMarking(harness, runtime, convId, taskId, model);
	} else {
		assertActiveDoc(pending, doc, opId);
		const instance = runtime.instance(harness, convId);
		expect((await instance.state(context)).marking).toStrictEqual({});
		expect(
			(await instance.inFlight(context)).map(({ id, transition, binding }) => ({ id, transition, binding })),
		).toStrictEqual([{ id: opId, transition: transitionId("step"), binding: { x: "i1" } }]);
	}
}

function assertSettledDoc(
	pending: readonly { readonly operationId: string }[],
	doc:
		| Readonly<{
				readonly ops: Readonly<Record<string, unknown>>;
				readonly settled: Readonly<Record<string, number>>;
		  }>
		| undefined,
	opId: string,
): void {
	const rawOps = doc?.ops ?? {};
	expect(pending).toStrictEqual([]);
	expect(rawOps).toStrictEqual({});
	expect(Object.hasOwn(rawOps, opId)).toBe(false);
	expect(doc?.settled[opId]).toBeTypeOf("number");
}

function assertActiveDoc(
	pending: readonly { readonly operationId: string }[],
	doc:
		| Readonly<{
				readonly ops: Readonly<Record<string, unknown>>;
				readonly settled: Readonly<Record<string, number>>;
		  }>
		| undefined,
	opId: string,
): void {
	const rawOps = doc?.ops ?? {};
	const rawSettled = doc?.settled ?? {};
	expect(pending.map((op) => op.operationId)).toStrictEqual([opId]);
	expect(Object.hasOwn(rawOps, opId)).toBe(true);
	expect(Object.hasOwn(rawSettled, opId)).toBe(false);
}

async function assertSettledTaskAndMarking(
	harness: StepContext["proc"]["harness"],
	runtime: StepContext["runtime"],
	convId: ConversationId,
	taskId: TaskId,
	model: ModelState,
): Promise<void> {
	if (model.terminalPlace !== undefined) {
		expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
			[placeId(model.terminalPlace)]: ["i1"],
		});
	}
	const task = await harness.getTask(taskId, context);
	expect(task?.state.status).toBe("terminal");
	if (task?.state.status === "terminal") {
		expect(task.state.outcome.status).toBe(model.terminalOutcome);
	}
}

describe("signal driver stateful model property", () => {
	test("keeps task state, PendingOpsDoc, and net marking consistent across arbitrary delivery, timeout, abort, and reopen sequences", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom<"agent" | "human">("agent", "human"),
				fc.constantFrom<DispatchMode>("normal", "settleInDispatch", "rejectInDispatch", "rejectAfterDeliver"),
				fc.array(actionArb, { minLength: 1, maxLength: 10 }),
				async (driverKind, dispatchMode, actions) => {
					await runSignalModelTrace(driverKind, dispatchMode, actions);
				},
			),
			{ numRuns: 40 },
		);
	});
});
