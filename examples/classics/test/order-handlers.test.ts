import { readFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { Extension, Harness as DurableHarness, SetTimer } from "@earendil-works/pi-durable";
import { createRegistry, Harness, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import { equal } from "@earendil-works/pi-schema";
import type {
	AgentPort,
	BoundNet,
	OperationId,
	PendingOp,
	ScriptedAgentPort,
	ScriptedSettlement,
	ShellCommand,
	ShellRunner,
} from "@petrus/drivers";
import {
	artifactId,
	DEFAULT_AGENT_TIMEOUT_MS,
	deliverHumanDecision,
	findPendingOpByConversation,
	getArtifact,
	listPendingOps,
	PendingOpsDoc,
	scriptedAgentPort,
} from "@petrus/drivers";
import { checkNet } from "@petrus/net-check";
import { netPlayCommand } from "@petrus/net-play";
import type { LoweredNet } from "@petrus/net-text";
import { definitionOrder, placeId, tokensAt, transitionId } from "@petrus/petri-net";
import type { Clock, NetInstance, Runtime } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { committedSnapshot } from "./disk.ts";
import { frameFromSnapshot } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import {
	bindOrderHandlers,
	loadOrderHandlersNet,
	orderHandlersNetPath,
	orderHandlersPlayPath,
} from "../src/order-handlers.ts";
import { flush } from "./flush.ts";

const ctx: Context = BACKGROUND_CONTEXT;

const conservationPlaces: readonly string[] = [
	"received",
	"in_review",
	"needs_human",
	"cooling",
	"approved",
	"shipped",
	"rejected",
];

const conservationHandlers: ReadonlySet<string> = new Set([
	"auto_approve",
	"send_to_review",
	"triage",
	"human_review",
	"cool_down",
	"ship",
]);

class PlantedCrash extends Error {
	override readonly name = "PlantedCrash";
}

function isPlantedCrash(error: unknown): boolean {
	return error instanceof PlantedCrash || (error instanceof SessionFailed && error.cause instanceof PlantedCrash);
}

class CrashableMemoryStorage extends MemoryStorage {
	readonly frames: ReturnType<typeof frameFromSnapshot>[] = [];
	commitsLeft = Number.POSITIVE_INFINITY;

	override async commit(...call: Parameters<MemoryStorage["commit"]>): ReturnType<MemoryStorage["commit"]> {
		if (this.commitsLeft <= 0) {
			throw new PlantedCrash("storage crashed");
		}
		this.commitsLeft -= 1;
		return super.commit(...call);
	}

	override close(): Promise<void> {
		return Promise.resolve();
	}
}

type ManualClock = Clock & {
	readonly moveTo: (ms: number) => void;
	readonly setTimer: SetTimer;
};

function createManualClock(startMs = 0): ManualClock {
	let nowMs = startMs;
	const timers: { readonly at: number; readonly cb: () => void; active: boolean }[] = [];

	const fireDue = (): void => {
		for (const timer of timers) {
			if (timer.active && timer.at <= nowMs) {
				timer.active = false;
				timer.cb();
			}
		}
	};

	return {
		now: () => nowMs,
		moveTo: (ms) => {
			if (ms > nowMs) {
				nowMs = ms;
			}
			fireDue();
		},
		setTimer: (cb, delayMs, options) => {
			if (options.background) {
				return undefined;
			}
			const entry = { at: nowMs + Math.max(0, delayMs), cb, active: true };
			timers.push(entry);
			return () => {
				entry.active = false;
			};
		},
	};
}

type OpenedSession = {
	readonly storage: CrashableMemoryStorage;
	readonly harness: DurableHarness;
	readonly rootId: Awaited<ReturnType<DurableHarness["root"]>>["id"];
	readonly instance: NetInstance;
	readonly drainReady: () => Promise<void>;
	readonly advanceAndDrain: () => Promise<void>;
	readonly close: () => Promise<void>;
};

async function openSession(
	storage: CrashableMemoryStorage,
	runtime: Runtime,
	extensions: readonly Extension[],
	clock: ManualClock,
	crashAfterCommits = Number.POSITIVE_INFINITY,
): Promise<OpenedSession> {
	const registry = createRegistry();
	registry.install(runtime.extension);
	for (const ext of extensions) {
		registry.install(ext);
	}
	storage.commitsLeft = crashAfterCommits;
	const harness = await Harness.open(
		storage,
		{ models: createModels(), registry, now: clock.now, setTimer: clock.setTimer, onWake: () => undefined },
		ctx,
	);
	harness.observeCommits({
		advance: ({ changes, seq }) => {
			for (const change of changes) {
				if (change.type === "document" && change.kind === "change" && change.record.kind === "petrus.net-instance")
					storage.frames.push(frameFromSnapshot(committedSnapshot(change.value), seq));
			}
		},
		end: () => undefined,
	});
	const failed = harness.closed.then((end) => {
		throw end.kind === "failed" && isPlantedCrash(end.error)
			? new PlantedCrash("session failed")
			: new Error("session ended unexpectedly", { cause: end });
	});
	failed.catch(() => undefined);

	const root = await harness.root(ctx).catch(async (error: unknown) => {
		await harness.close(ctx);
		throw error;
	});
	const instance = runtime.instance(harness, root.id);

	const drainReady = async (): Promise<void> => {
		harness.resume();
		while (harness.wake().active) {
			await Promise.race([flush(), failed]);
		}
		await flush();
	};

	const advanceAndDrain = async (): Promise<void> => {
		for (let step = 0; step < 200; step += 1) {
			await drainReady();
			const wakeAt = harness.wake().at;
			if (wakeAt === undefined) {
				return;
			}
			clock.moveTo(wakeAt);
		}
		throw new Error("workflow did not reach quiescence");
	};

	return { storage, harness, rootId: root.id, instance, drainReady, advanceAndDrain, close: () => harness.close(ctx) };
}

function assertNoOtherTokens(
	marking: Readonly<Record<string, readonly unknown[]>>,
	allowed: ReadonlySet<string>,
): void {
	for (const [place, tokens] of Object.entries(marking)) {
		if (!allowed.has(place)) {
			expect(tokens, `unexpected tokens on ${place}`).toStrictEqual([]);
		}
	}
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapOrderRecord(place: string, token: unknown): Readonly<Record<string, unknown>> {
	if (!isRecord(token)) {
		throw new Error(`unexpected token on ${place}`);
	}
	return token;
}

function expectedOrderField(place: string, id: number): readonly [string, number] {
	const amount = id === 1 ? 50 : 500;
	return place === "shipped" ? ["total", amount + 10] : ["amount", amount];
}

function assertOrderTokenIdentity(place: string, token: unknown): number {
	const record = unwrapOrderRecord(place, token);
	if (typeof record.id !== "number") {
		throw new Error(`missing order id on ${place}`);
	}
	const [field, expected] = expectedOrderField(place, record.id);
	expect(record[field]).toBe(expected);
	return record.id;
}

function orderIdsInPlaces(marking: Readonly<Record<string, readonly unknown[]>>): number[] {
	const ids: number[] = [];
	for (const place of conservationPlaces) {
		for (const token of marking[place] ?? []) {
			ids.push(assertOrderTokenIdentity(place, token));
		}
	}
	return ids;
}

function orderIdsInState(
	marking: Readonly<Record<string, readonly unknown[]>>,
	inFlight: readonly { readonly transition: string; readonly binding: Readonly<Record<string, unknown>> }[],
): number[] {
	const ids = orderIdsInPlaces(marking);
	for (const op of inFlight) {
		if (conservationHandlers.has(op.transition)) {
			ids.push(assertOrderTokenIdentity(`[${op.transition}]`, op.binding.o));
		}
	}
	return ids.sort((a, b) => a - b);
}

function assertReplayMatches({ storage }: OpenedSession, state: Awaited<ReturnType<NetInstance["state"]>>): void {
	const { frames } = storage;
	expect(equal(frames.at(-1)?.marking, state.marking)).toBe(true);
	for (const frame of frames) {
		expect(orderIdsInState(frame.marking, frame.inFlight)).toStrictEqual([1, 2]);
	}
}

async function singlePendingOp(session: OpenedSession): Promise<PendingOp> {
	const pending = await listPendingOps(session.harness, session.rootId, ctx);
	expect(pending).toHaveLength(1);
	const first = pending[0];
	if (first === undefined) {
		throw new Error("expected one pending op");
	}
	return first;
}

async function runReopenPhaseOne(
	storage: CrashableMemoryStorage,
	runtime: Runtime,
	extensions: readonly Extension[],
	clock: ManualClock,
	lowered: LoweredNet,
): Promise<OperationId> {
	const session = await openSession(storage, runtime, extensions, clock);
	try {
		await session.instance.initialize(lowered.initial, ctx);
		await session.drainReady();
		const triageOp = await singlePendingOp(session);
		expect(triageOp.transition).toBe("triage");
		expect(triageOp.kind).toBe("agent");
		expect(triageOp.profile).toBe("order-triage");
		expect(triageOp.prompt).toBe("Triage order 2 (amount 500)");
		expect(triageOp.allowedVariants).toStrictEqual(["escalate", "ok"]);
		if (triageOp.conversationId === undefined) {
			throw new Error("expected agent conversationId");
		}
		const foundByConv = await findPendingOpByConversation(
			session.harness,
			session.rootId,
			triageOp.conversationId,
			ctx,
		);
		expect(foundByConv?.operationId).toBe(triageOp.operationId);
		return triageOp.operationId;
	} finally {
		await session.close();
	}
}

async function runReopenPhaseTwo(
	storage: CrashableMemoryStorage,
	runtime: Runtime,
	extensions: readonly Extension[],
	clock: ManualClock,
	port: ScriptedAgentPort,
	triageOpId: OperationId,
): Promise<OperationId> {
	const session = await openSession(storage, runtime, extensions, clock);
	try {
		const pendingAfterReopen = await singlePendingOp(session);
		expect(pendingAfterReopen.operationId).toBe(triageOpId);

		const settled = await port.settlePending(session.harness, session.rootId, ctx);
		expect(settled).toStrictEqual([{ operationId: triageOpId, delivery: { accepted: true, status: "delivered" } }]);
		await session.drainReady();

		const humanOp = await singlePendingOp(session);
		expect(humanOp.transition).toBe("human_review");
		expect(humanOp.kind).toBe("human");
		expect(humanOp.prompt).toBe("Approve escalated order 2 (amount 500)?");
		expect(humanOp.allowedVariants).toStrictEqual(["approve", "reject"]);
		expect(humanOp.options?.map((option) => option.variant)).toStrictEqual(["approve", "reject"]);
		return humanOp.operationId;
	} finally {
		await session.close();
	}
}

async function assertNoRawPendingOps(session: OpenedSession, settledIds: readonly OperationId[] = []): Promise<void> {
	expect(await listPendingOps(session.harness, session.rootId, ctx)).toStrictEqual([]);
	const pendingDoc = await session.harness.snapshot(PendingOpsDoc, session.rootId, ctx);
	if (pendingDoc === undefined) {
		throw new Error("expected PendingOpsDoc snapshot");
	}
	expect(pendingDoc.ops).toStrictEqual({});
	for (const id of settledIds) {
		expect(pendingDoc.settled[id]).toBeTypeOf("number");
	}
}

async function runReopenPhaseThree(
	storage: CrashableMemoryStorage,
	runtime: Runtime,
	extensions: readonly Extension[],
	clock: ManualClock,
	triageOpId: OperationId,
	humanOpId: OperationId,
	shellCalls: readonly ShellCommand[],
): Promise<void> {
	const session = await openSession(storage, runtime, extensions, clock);
	try {
		const pendingBeforeDecision = await singlePendingOp(session);
		expect(pendingBeforeDecision.operationId).toBe(humanOpId);

		const invalid = await deliverHumanDecision(
			session.harness,
			session.rootId,
			humanOpId,
			{ variant: "unknown" },
			ctx,
		);
		expect(invalid).toStrictEqual({ accepted: false, status: "invalid" });

		const wrongValue = await deliverHumanDecision(
			session.harness,
			session.rootId,
			humanOpId,
			{ variant: "approve", value: "not-unit" },
			ctx,
		);
		expect(wrongValue).toStrictEqual({ accepted: false, status: "invalid" });

		const approved = await deliverHumanDecision(
			session.harness,
			session.rootId,
			humanOpId,
			{ variant: "approve", actor: "ops", note: "verified" },
			ctx,
		);
		expect(approved).toStrictEqual({ accepted: true, status: "delivered" });

		await session.advanceAndDrain();

		const state = await session.instance.state(ctx);
		expect(await session.instance.inFlight(ctx)).toStrictEqual([]);
		expect(tokensAt(state.marking, placeId("shipped"))).toStrictEqual([
			{ id: 1, total: 60 },
			{ id: 2, total: 510 },
		]);
		expect(tokensAt(state.marking, placeId("rejected"))).toStrictEqual([]);
		assertNoOtherTokens(state.marking, new Set(["shipped"]));

		await assertNoRawPendingOps(session, [triageOpId, humanOpId]);

		expect(shellCalls.map((call) => call.args)).toStrictEqual([
			["--id", "1", "--amount", "50"],
			["--id", "2", "--amount", "500"],
		]);
		for (const call of shellCalls) {
			const artifact = await getArtifact(
				session.harness,
				session.rootId,
				artifactId(`shell:${call.operationId}:output`),
				ctx,
			);
			expect(artifact?.content).toContain(`shipped ${call.args.join(" ")}`);
		}
		assertReplayMatches(session, state);
	} finally {
		await session.close();
	}
}

async function approvePendingHumans(session: OpenedSession): Promise<void> {
	const pending = await listPendingOps(session.harness, session.rootId, ctx);
	for (const op of pending) {
		if (op.kind === "human") {
			await deliverHumanDecision(session.harness, session.rootId, op.operationId, { variant: "approve" }, ctx);
		}
	}
}

async function driveOrderFlow(
	session: OpenedSession,
	lowered: LoweredNet,
	port: ScriptedAgentPort,
	clock: ManualClock,
	settledLog: ScriptedSettlement[] = [],
): Promise<void> {
	await session.instance.initialize(lowered.initial, ctx);
	for (let round = 0; round < 10; round += 1) {
		await session.drainReady();
		settledLog.push(...(await port.settlePending(session.harness, session.rootId, ctx)));
		await approvePendingHumans(session);
		await session.drainReady();
		const nextWake = session.harness.wake().at;
		if (nextWake !== undefined) {
			clock.moveTo(nextWake);
		} else if ((await session.instance.inFlight(ctx)).length === 0) {
			return;
		}
	}
}

function crashAfterFirstSpawn(port: ScriptedAgentPort, storage: CrashableMemoryStorage): AgentPort {
	let crashedOnce = false;
	return {
		findByOperationId: (instanceId, operationId, signal) => port.findByOperationId(instanceId, operationId, signal),
		spawn: async (request, signal) => {
			const handle = await port.spawn(request, signal);
			if (!crashedOnce) {
				crashedOnce = true;
				storage.commitsLeft = 0;
			}
			return handle;
		},
		send: (request, signal) => port.send(request, signal),
	};
}

function createCrashShellRunner(): ShellRunner {
	return {
		run: (command) => {
			const isSmallOrder = command.args.includes("1");
			return Promise.resolve({
				exitCode: isSmallOrder ? 1 : 0,
				stdout: isSmallOrder ? "" : "shipped order 2\n",
				stderr: isSmallOrder ? "carrier unavailable\n" : "",
			});
		},
	};
}

async function runCrashAttempt(
	storage: CrashableMemoryStorage,
	runtime: Runtime,
	extensions: readonly Extension[],
	clock: ManualClock,
	lowered: LoweredNet,
	port: ScriptedAgentPort,
	crashAfterCommits: number,
	settledLog: ScriptedSettlement[],
): Promise<boolean> {
	let crashedSession: OpenedSession | undefined;
	try {
		crashedSession = await openSession(storage, runtime, extensions, clock, crashAfterCommits);
		await driveOrderFlow(crashedSession, lowered, port, clock, settledLog);
		return false;
	} catch (error: unknown) {
		if (!isPlantedCrash(error)) {
			throw error;
		}
		return true;
	} finally {
		await crashedSession?.close();
	}
}

function assertAgentDelivered(settledLog: readonly ScriptedSettlement[]): void {
	expect(settledLog.some((entry) => entry.delivery.status === "delivered")).toBe(true);
}

async function assertCrashEndState(recovered: OpenedSession, clock: ManualClock, startMs: number): Promise<void> {
	const state = await recovered.instance.state(ctx);
	expect(clock.now()).toBeLessThan(startMs + DEFAULT_AGENT_TIMEOUT_MS);
	expect(await recovered.instance.inFlight(ctx)).toStrictEqual([]);
	await assertNoRawPendingOps(recovered);
	expect(tokensAt(state.marking, placeId("shipped"))).toStrictEqual([{ id: 2, total: 510 }]);
	expect(tokensAt(state.marking, placeId("rejected"))).toStrictEqual([{ id: 1, amount: 50 }]);
	assertNoOtherTokens(state.marking, new Set(["shipped", "rejected"]));
	assertReplayMatches(recovered, state);
}

function createOrderRuntime(name: string, nonce: string, bound: BoundNet, clock: Clock): Runtime {
	return createRuntime({
		name,
		nonce,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 100,
	});
}

async function runSingleCrashBoundary(lowered: LoweredNet, crashAt: number): Promise<void> {
	const startMs = 2_000;
	const clock = createManualClock(startMs);
	const port = scriptedAgentPort({
		prefix: `crash-${String(crashAt)}`,
		steps: [{ transition: transitionId("triage"), result: { variant: "escalate" } }],
	});
	const bound = bindOrderHandlers(lowered, {
		clock,
		agentPort: port,
		shellRunner: createCrashShellRunner(),
		coolDownMs: 250,
		namespace: `passo0-crash-${String(crashAt)}`,
	});
	const initialRuntime = createOrderRuntime("order-handlers-crash", `crash-${String(crashAt)}-1`, bound, clock);
	const storage = new CrashableMemoryStorage();
	const settledLog: ScriptedSettlement[] = [];

	const didCrash = await runCrashAttempt(
		storage,
		initialRuntime,
		bound.extensions,
		clock,
		lowered,
		port,
		crashAt,
		settledLog,
	);
	expect(didCrash).toBe(true);

	const recoveredRuntime = createOrderRuntime("order-handlers-crash", `crash-${String(crashAt)}-2`, bound, clock);
	const recovered = await openSession(storage, recoveredRuntime, bound.extensions, clock);
	try {
		await driveOrderFlow(recovered, lowered, port, clock, settledLog);
		await recovered.advanceAndDrain();

		assertAgentDelivered(settledLog);
		await assertCrashEndState(recovered, clock, startMs);
		const spawnOps = port.dispatches.filter((record) => record.kind === "spawn").map((record) => record.operationId);
		expect(new Set(spawnOps).size).toBe(spawnOps.length);
	} finally {
		await recovered.close();
	}
}

async function runPostSpawnCrashBoundary(lowered: LoweredNet): Promise<void> {
	const startMs = 3_000;
	const clock = createManualClock(startMs);
	const storage = new CrashableMemoryStorage();
	const port = scriptedAgentPort({
		prefix: "post-spawn-crash",
		steps: [{ transition: transitionId("triage"), result: { variant: "escalate" } }],
	});
	const bound = bindOrderHandlers(lowered, {
		clock,
		agentPort: crashAfterFirstSpawn(port, storage),
		shellRunner: createCrashShellRunner(),
		coolDownMs: 250,
		namespace: "passo0-post-spawn-crash",
	});
	const initialRuntime = createOrderRuntime("order-handlers-post-spawn-crash", "post-spawn-crash-1", bound, clock);

	const didCrash = await runCrashAttempt(
		storage,
		initialRuntime,
		bound.extensions,
		clock,
		lowered,
		port,
		Number.POSITIVE_INFINITY,
		[],
	);
	expect(didCrash).toBe(true);
	expect(port.lookups).toHaveLength(1);
	expect(port.dispatches.filter((record) => record.kind === "spawn")).toHaveLength(1);

	const recoveredRuntime = createOrderRuntime("order-handlers-post-spawn-crash", "post-spawn-crash-2", bound, clock);
	const recovered = await openSession(storage, recoveredRuntime, bound.extensions, clock);
	try {
		await recovered.drainReady();
		expect(port.lookups).toHaveLength(2);
		expect(port.lookups.every((entry) => entry.instanceId === recovered.rootId)).toBe(true);

		const agentOp = await singlePendingOp(recovered);
		expect(agentOp.kind).toBe("agent");
		const deadlineAt = agentOp.deadlineAt ?? 0;
		expect(clock.now()).toBeLessThan(deadlineAt);

		const settled = await port.settlePending(recovered.harness, recovered.rootId, ctx);
		assertAgentDelivered(settled);
		expect(clock.now()).toBeLessThan(deadlineAt);

		await driveOrderFlow(recovered, lowered, port, clock);
		await recovered.advanceAndDrain();

		await assertCrashEndState(recovered, clock, startMs);
		const spawns = port.dispatches.filter((record) => record.kind === "spawn");
		expect(spawns).toHaveLength(1);
		expect(spawns[0]?.instanceId).toBe(recovered.rootId);
	} finally {
		await recovered.close();
	}
}

describe("Passo 0: declarative order-handlers net on @petrus/drivers", () => {
	test("proves nets/order-handlers.pnet (PA301-PA305) and plays nets/order-handlers.play", () => {
		const source = readFileSync(orderHandlersNetPath, "utf8");
		const report = checkNet(source, { maxStates: 10_000 });
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ severity, code }) => `${severity}[${code}]`)).toStrictEqual([
			"note[PA301]",
			"note[PA302]",
			"note[PA303]",
			"note[PA304]",
		]);
		const pa304 = report.diagnostics.find(({ code }) => code === "PA304");
		expect(pa304?.message).toContain("proved structurally");

		const withoutInvariant = source
			.split("\n")
			.filter((line) => !line.startsWith("invariant "))
			.join("\n");
		const suggested = checkNet(withoutInvariant, { maxStates: 10_000 });
		const pa305 = suggested.diagnostics.find(({ code }) => code === "PA305");
		expect(pa305?.severity).toBe("note");
		const details = pa305?.details.join("\n") ?? "";
		expect(details).toContain("[auto_approve]");
		expect(details).toContain("[send_to_review]");
		expect(details).toContain("[triage]");
		expect(details).toContain("[human_review]");
		expect(details).toContain("[cool_down]");
		expect(details).toContain("[ship]");

		const playOutput = netPlayCommand([orderHandlersPlayPath], (file) => readFileSync(file, "utf8"));
		expect(playOutput.exitCode).toBe(0);
		expect(playOutput.stdout).toBe(`${orderHandlersPlayPath}: passed (25 steps played)\n`);
	});

	test("runs order-handlers durably across process reopens with PendingOpsDoc, all four drivers, artifacts, and matching replay", async () => {
		const lowered = loadOrderHandlersNet();
		const clock = createManualClock(1_000);
		const port = scriptedAgentPort({
			prefix: "order-agent",
			steps: [
				{
					transition: transitionId("triage"),
					result: { variant: "escalate", summary: "high-value order requires human approval" },
				},
			],
		});
		const shellCalls: ShellCommand[] = [];
		const shellRunner: ShellRunner = {
			run: (command) => {
				shellCalls.push(command);
				return Promise.resolve({
					exitCode: 0,
					stdout: `shipped ${command.args.join(" ")}\n`,
					stderr: "",
				});
			},
		};
		const bound = bindOrderHandlers(lowered, {
			clock,
			agentPort: port,
			shellRunner,
			coolDownMs: 500,
			namespace: "passo0-reopen",
		});
		const storage = new CrashableMemoryStorage();

		const triageOpId = await runReopenPhaseOne(
			storage,
			createOrderRuntime("order-handlers-reopen", "reopen-1", bound, clock),
			bound.extensions,
			clock,
			lowered,
		);
		const humanOpId = await runReopenPhaseTwo(
			storage,
			createOrderRuntime("order-handlers-reopen", "reopen-2", bound, clock),
			bound.extensions,
			clock,
			port,
			triageOpId,
		);
		await runReopenPhaseThree(
			storage,
			createOrderRuntime("order-handlers-reopen", "reopen-3", bound, clock),
			bound.extensions,
			clock,
			triageOpId,
			humanOpId,
			shellCalls,
		);
	});

	test("recovers across storage crashes without duplicate agent spawns and matches runtime-replay", async () => {
		const lowered = loadOrderHandlersNet();
		for (const crashAt of [1, 3, 5, 7, 9, 11]) {
			await runSingleCrashBoundary(lowered, crashAt);
		}
		await runPostSpawnCrashBoundary(lowered);
	});

	test("escalates human review on deadline expiry, rejects late decisions as closed, and archives truncated shell output", async () => {
		const lowered = loadOrderHandlersNet();
		const clock = createManualClock(5_000);
		const largeOutput = "L".repeat(70_000);
		const port = scriptedAgentPort({
			prefix: "deadline",
			steps: [{ transition: transitionId("triage"), result: { variant: "escalate" } }],
		});
		const shellOps: string[] = [];
		const shellRunner: ShellRunner = {
			run: (command) => {
				shellOps.push(command.operationId);
				return Promise.resolve({ exitCode: 0, stdout: largeOutput, stderr: "" });
			},
		};
		const bound = bindOrderHandlers(lowered, {
			clock,
			agentPort: port,
			shellRunner,
			coolDownMs: 100,
			humanTimeoutMs: 500,
			namespace: "passo0-deadline",
		});
		const runtime = createRuntime({
			name: "order-handlers-deadline",
			nonce: "deadline-1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 100,
		});
		const storage = new CrashableMemoryStorage();
		const session = await openSession(storage, runtime, bound.extensions, clock);
		try {
			await session.instance.initialize(lowered.initial, ctx);
			await session.drainReady();
			await port.settlePending(session.harness, session.rootId, ctx);
			await session.drainReady();

			const humanOp = await singlePendingOp(session);
			expect(humanOp.kind).toBe("human");
			expect(humanOp.deadlineAt).toBe(clock.now() + 500);

			await session.advanceAndDrain();
			await assertNoRawPendingOps(session, [humanOp.operationId]);

			const late = await deliverHumanDecision(
				session.harness,
				session.rootId,
				humanOp.operationId,
				{ variant: "approve" },
				ctx,
			);
			expect(late).toStrictEqual({ accepted: false, status: "closed" });

			const state = await session.instance.state(ctx);
			await assertNoRawPendingOps(session, [humanOp.operationId]);
			expect(tokensAt(state.marking, placeId("shipped"))).toStrictEqual([{ id: 1, total: 60 }]);
			expect(tokensAt(state.marking, placeId("rejected"))).toStrictEqual([{ id: 2, amount: 500 }]);
			assertNoOtherTokens(state.marking, new Set(["shipped", "rejected"]));

			expect(shellOps).toHaveLength(1);
			const [firstShellOp] = shellOps;
			if (firstShellOp === undefined) {
				throw new Error("expected one shell op");
			}
			const artifact = await getArtifact(
				session.harness,
				session.rootId,
				artifactId(`shell:${firstShellOp}:output`),
				ctx,
			);
			expect(artifact?.content).toBe(largeOutput);
			assertReplayMatches(session, state);
		} finally {
			await session.close();
		}
	});
});
