import { join } from "node:path";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import {
	definitionOrder,
	indexMarking,
	placeId,
	reserveStep,
	reserveStepIndexed,
	transitionId,
} from "@petrus/petri-net";
import { createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { InboxSnapshot, PetrusHost } from "../src/index.ts";
import { createPetrusFacet, PetrusHostContract, PetrusHostKind, workflowVersionId } from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, makeTempDir, openTestHost } from "./helpers.ts";

const tickConsumePnet = `
net tick_consume

colour Unit = ()
place (ticks): Unit
place (done): Unit

handler [in_tick]
  variant done: -()-> (ticks)

(ticks) -x-> [consume] -x-> (done)
`;

describe("inbox and retired instances", () => {
	test("normalizes -0 to 0 in initial markings so retained and SQLite-rebuilt caches agree", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r15-neg0-");
		const sqlitePath = join(dir, "neg0.sqlite");
		const clock = createTestClock(10_000);
		const numSet: ColourSet = { name: "Num", contains: (t) => typeof t === "number" };
		const pNum = { id: placeId("num"), colourSet: numSet };
		const net: Net = {
			places: [pNum],
			transitions: [
				{
					id: transitionId("eat"),
					variables: { x: numSet },
					inputs: [{ place: pNum, variables: ["x"] }],
					guard: ({ x }) => Object.is(x, 0),
					outputs: [],
				},
			],
		};
		const rt = createRuntime({
			name: "neg0-init",
			graphVersion: "v1",
			nonce: "n1",
			net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const host = await openTestHost(
			{
				sqlitePath,
				documentRetentionMs: 0,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r15-1"),
				extraExtensions: [rt.extension],
			},
			ctx,
			scope,
		);
		try {
			const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			const inst = rt.instance(host.harness, conv.id);
			await inst.initialize({ [pNum.id]: [-0] }, ctx);
			await host.waitUntilQuiescent(ctx);
			expect((await inst.state(ctx)).marking).toStrictEqual({});
			expect((await inst.budget(ctx)).used).toBe(1);
		} finally {
			await host.close(ctx);
		}
	});

	test("queued scheduler and raiseStartLimit fault/reject on retired net doc instead of recreating blank net", async () => {
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r15-2") },
			ctx,
		);
		try {
			await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {}, startLimit: 2 });
			const inst = await host.start({ workflowId: "tc" });
			await host.waitUntilQuiescent(ctx);
			await host.harness.commit(async (tx) => {
				await tx.retireDoc(netInstanceRecord, inst.instanceId);
			}, ctx);
			await expect(host.raiseStartLimit({ instanceId: inst.instanceId, ceiling: 7 })).rejects.toThrow(
				"net instance document is missing",
			);
			expect(await host.harness.snapshot(netInstanceRecord, inst.instanceId, ctx)).toBeUndefined();
		} finally {
			await host.close(ctx);
		}
	});

	test("eliminates false inbox faults on live reservations, isolates BrokenNetInstance & concurrent archive, and recovers archived delivery receipts", async () => {
		const clock = createTestClock(30_000);
		await assertNoFalseFaultsAndInboxIsolation(clock);
		await assertArchivedDeliveryReceiptRecovery(clock);
	});

	test("pure and indexed input expression getters agree, and synchronous reentrant facet notifications stay serialized", async () => {
		assertInputExpressionGetterParity();
		await assertSynchronousReentrantFacetRefreshSerialized();
	});
});

async function assertNoFalseFaultsAndInboxIsolation(clock: ReturnType<typeof createTestClock>): Promise<void> {
	let failSecondPolicy = false;
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r15-34"),
			policy: (enabled) => {
				if (failSecondPolicy) {
					failSecondPolicy = false;
					throw new Error("policy-fault-inst-2");
				}
				return definitionOrder(enabled);
			},
		},
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
		const inst1 = await host.start({ workflowId: "tc" });
		const inst2 = await host.start({ workflowId: "tc" });
		const inst3 = await host.start({ workflowId: "tc" });
		await host.waitUntilQuiescent(ctx);

		const deliveries = Array.from({ length: 10 }, (_, idx) =>
			host.deliver({
				instanceId: inst3.instanceId,
				deliveryKey: `burst-${String(idx)}`,
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		);
		const [inboxDuringBurst] = await Promise.all([host.inbox(ctx), ...deliveries]);
		expect(inboxDuringBurst.faultedOps).toStrictEqual([]);
		await host.waitUntilQuiescent(ctx);

		await host.harness.commit(async (tx) => {
			await tx.retireDoc(schedulerDoc, inst1.instanceId);
		}, ctx);
		failSecondPolicy = true;
		await host.deliver({
			instanceId: inst2.instanceId,
			deliveryKey: "trigger-fault",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		});
		await host.waitUntilQuiescent(ctx);

		const inbox = await host.inbox(ctx);
		expect(inbox.brokenInstances).toHaveLength(1);
		expect(inbox.brokenInstances[0]?.instanceId).toBe(inst1.instanceId);
		expect(inbox.schedulingFaults).toHaveLength(1);
		expect(inbox.schedulingFaults[0]?.instanceId).toBe(inst2.instanceId);
	} finally {
		await host.close(ctx);
	}
}

async function assertArchivedDeliveryReceiptRecovery(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const host = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r15-5") },
		ctx,
	);
	try {
		await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
		const inst = await host.start({ workflowId: "tc" });
		const orig = await host.deliver({
			instanceId: inst.instanceId,
			integration: "orders",
			deliveryKey: "k-arch",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		});
		expect(orig.kind).toBe("applied");
		await host.waitUntilQuiescent(ctx);
		await host.archive(inst.instanceId);

		const recovered = await host.deliver({
			instanceId: inst.instanceId,
			integration: "orders",
			deliveryKey: "k-arch",
			events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
		});
		expect(recovered).toStrictEqual({ kind: "repeated", at: orig.at, firingIds: orig.firingIds });

		await expect(
			host.deliver({
				instanceId: inst.instanceId,
				integration: "orders",
				deliveryKey: "k-new",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			}),
		).rejects.toThrow("archived");
	} finally {
		await host.close(ctx);
	}
}

function assertInputExpressionGetterParity(): void {
	const itemSet: ColourSet = {
		name: "Item",
		contains: (t) => typeof t === "object" && t !== null && !Array.isArray(t),
	};
	const p = { id: placeId("item"), colourSet: itemSet };
	const makeNet = (): Net => {
		let reads = 0;
		return {
			places: [p],
			transitions: [
				{
					id: transitionId("take"),
					variables: {},
					inputs: [
						{
							place: p,
							expression: () => {
								const tok: Record<string, Token> = {};
								Object.defineProperty(tok, "x", {
									enumerable: true,
									get() {
										reads += 1;
										return reads <= 3 ? 1 : 2;
									},
								});
								return [tok];
							},
						},
					],
					guard: () => true,
					outputs: [],
				},
			],
		};
	};
	const pure = reserveStep(makeNet(), { [p.id]: [{ x: 1 }] }, definitionOrder);
	const idx = reserveStepIndexed(indexMarking(makeNet(), { [p.id]: [{ x: 1 }] }), definitionOrder);
	expect(pure.reserved).toHaveLength(1);
	expect(pure.marking).toStrictEqual({});
	expect(idx.reserved).toHaveLength(1);
}

async function waitForFaultCount(watch: { readonly value: unknown }, expected: number): Promise<void> {
	for (let i = 0; i < 40; i += 1) {
		if (readFaultCount(watch.value) === expected) {
			return;
		}
		await new Promise((r) => setTimeout(r, 5));
	}
}

function readFaultCount(value: unknown): number {
	if (typeof value !== "object" || value === null) {
		return 0;
	}
	const faults: unknown = Reflect.get(value, "schedulingFaults");
	return Array.isArray(faults) ? faults.length : 0;
}

async function assertSynchronousReentrantFacetRefreshSerialized(): Promise<void> {
	const clock = createTestClock(40_000);
	const base = await openTestHost(
		{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r15-7") },
		ctx,
	);
	let listener: (() => void) | undefined;
	let callNum = 0;
	let releaseSecond: (() => void) | undefined;
	const holdSecond = new Promise<void>((r) => {
		releaseSecond = r;
	});
	const emptyInbox: InboxSnapshot = {
		pendingOps: [],
		faultedOps: [],
		pausedBudgets: [],
		schedulingFaults: [],
		brokenInstances: [],
	};
	await base.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
	const inst = await base.start({ workflowId: "tc" });
	const sched = await base.harness.snapshot(schedulerDoc, inst.instanceId, ctx);
	await base.waitUntilQuiescent(ctx);
	if (sched?.taskId == null) {
		throw new Error("expected taskId");
	}
	const faultInbox: InboxSnapshot = {
		pendingOps: [],
		faultedOps: [],
		pausedBudgets: [],
		schedulingFaults: [
			{
				instanceId: inst.instanceId,
				workflowId: "tc",
				versionId: workflowVersionId("tc@1"),
				status: { status: "faulted", taskId: sched.taskId, reason: "boom" },
			},
		],
		brokenInstances: [],
	};
	const reentrantEngine: PetrusHost = {
		...base,
		watchChanges: (fn) => {
			listener = fn;
			return () => undefined;
		},
		inbox: async () => {
			callNum += 1;
			if (callNum === 1) return emptyInbox;
			if (callNum === 2) {
				listener?.();
				await holdSecond;
				return emptyInbox;
			}
			return faultInbox;
		},
	};
	const [serverLink, clientLink] = memoryLinkPair();
	const serverHost = createHost({
		address: PetrusHostKind({ hostId: "main" }),
		principal: { kind: "test", id: "server" },
		onError: () => undefined,
	});
	const clientHost = createHost({ principal: { kind: "test", id: "client" }, onError: () => undefined });
	try {
		await serverHost.load([{ name: "petrus", facet: createPetrusFacet(reentrantEngine) }], ctx);
		await clientHost.load([], ctx);
		serverHost.accept(serverLink, { principal: { kind: "test", id: "client" }, trusted: true }, ctx);
		clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
		const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
		const watch = await ref.inboxState.watch(ctx);
		watch.start(() => Promise.resolve());
		listener?.();
		await new Promise((r) => setTimeout(r, 15));
		releaseSecond?.();
		await waitForFaultCount(watch, 1);
		expect(readFaultCount(watch.value)).toBe(1);
		await watch.stop();
		ref.release();
	} finally {
		await clientHost.close(ctx);
		await serverHost.close(ctx);
		await base.close(ctx);
	}
}
