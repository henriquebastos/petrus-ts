import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { defineExtension, defineTask, MemoryStorage } from "@earendil-works/pi-durable";
import type { ColourSet } from "@petrus/petri-net";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { BrokenNetInstance, createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import { createPetrusFacet, PetrusHostContract, PetrusHostKind, workflowExtensionName } from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, openTestHost } from "./helpers.ts";

const tickConsumePnet = `
net tick_consume

colour Unit = ()
place (ticks): Unit
place (done): Unit

handler [in_tick]
  variant done: -()-> (ticks)

(ticks) -x-> [consume] -x-> (done)
`;

describe("host state and operator inbox", () => {
	test("losing both runtime documents preserves receipts but cannot reset the budget or the firing counter", async () => {
		const clock = createTestClock(10_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r16-1") },
			ctx,
		);
		try {
			await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {}, startLimit: 1 });
			const inst = await host.start({ workflowId: "tc" });
			const first = await host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "first",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			});
			expect(first.kind).toBe("applied");
			await host.waitUntilQuiescent(ctx);

			await host.harness.commit(async (tx) => {
				await tx.retireDoc(netInstanceRecord, inst.instanceId);
				await tx.retireDoc(schedulerDoc, inst.instanceId);
			}, ctx);

			await expect(host.snapshot(inst.instanceId)).rejects.toThrow(BrokenNetInstance);
			await expect(host.listInstances()).rejects.toThrow(BrokenNetInstance);
			expect((await host.inbox(ctx)).brokenInstances).toMatchObject([{ instanceId: inst.instanceId }]);
			await expect(host.raiseStartLimit({ instanceId: inst.instanceId, ceiling: 5 })).rejects.toThrow(
				BrokenNetInstance,
			);
			await expect(host.archive(inst.instanceId)).rejects.toThrow(BrokenNetInstance);
			await expect(
				host.deliver({
					instanceId: inst.instanceId,
					deliveryKey: "second",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
				}),
			).rejects.toThrow(BrokenNetInstance);

			const repeat = await host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "first",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			});
			expect(repeat).toStrictEqual({ kind: "repeated", at: first.at, firingIds: first.firingIds });
			expect(await host.harness.snapshot(netInstanceRecord, inst.instanceId, ctx)).toBeUndefined();
			expect(await host.harness.snapshot(schedulerDoc, inst.instanceId, ctx)).toBeUndefined();
		} finally {
			await host.close(ctx);
		}
	});

	test("the facet publishes faults and broken instances even when the instance list fails", async () => {
		const clock = createTestClock(20_000);
		let failNextPolicy = false;
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r16-23"),
				policy: (enabled) => {
					if (failNextPolicy) {
						failNextPolicy = false;
						throw new Error("policy-fault");
					}
					return definitionOrder(enabled);
				},
			},
			ctx,
		);
		const [serverLink, clientLink] = memoryLinkPair();
		const serverHost = createHost({
			address: PetrusHostKind({ hostId: "main" }),
			principal: { kind: "test", id: "server" },
			onError: () => undefined,
		});
		const clientHost = createHost({ principal: { kind: "test", id: "client" }, onError: () => undefined });
		try {
			await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
			const broken = await host.start({ workflowId: "tc" });
			const healthyFaulted = await host.start({ workflowId: "tc" });
			await host.waitUntilQuiescent(ctx);

			await host.harness.commit(async (tx) => {
				const doc = await tx.doc(netInstanceRecord, broken.instanceId);
				Reflect.set(doc, "activeFirings", null);
				doc.stamp = "";
			}, ctx);
			failNextPolicy = true;
			await host.deliver({
				instanceId: healthyFaulted.instanceId,
				deliveryKey: "fault-2",
				events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
			});
			await host.waitUntilQuiescent(ctx);

			const directInbox = await host.inbox(ctx);
			expect(directInbox.brokenInstances).toHaveLength(1);
			expect(directInbox.brokenInstances[0]?.instanceId).toBe(broken.instanceId);
			expect(directInbox.schedulingFaults).toHaveLength(1);

			const errors: unknown[] = [];
			await serverHost.load(
				[{ name: "petrus", facet: createPetrusFacet(host, { onRefreshError: (e) => errors.push(e) }) }],
				ctx,
			);
			await clientHost.load([], ctx);
			serverHost.accept(serverLink, { principal: { kind: "test", id: "client" }, trusted: true }, ctx);
			clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
			const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
			const watch = await ref.inboxState.watch(ctx);
			watch.start(() => Promise.resolve());
			await expect.poll(() => readInboxCounts(watch.value)).toStrictEqual({ broken: 1, faults: 1 });
			expect(errors.length).toBeGreaterThan(0);
			await watch.stop();
			ref.release();
		} finally {
			await clientHost.close(ctx);
			await serverHost.close(ctx);
			await host.close(ctx);
		}
	});

	test.each(["net", "scheduler"])(
		"initialization can race with a cached %s document",
		assertConcurrentInitReadsConsistent,
	);
	test("a sleeping reminder cannot hide a faulted coordinator", assertUnrelatedTaskDoesNotMaskFaultedOp);
	test("registry changes refresh the watched scheduling inbox", assertRegistryUninstallRefreshesFacetInbox);
});

function readInboxCounts(value: unknown): { readonly broken: number; readonly faults: number } {
	if (typeof value !== "object" || value === null) return { broken: 0, faults: 0 };
	const broken: unknown = Reflect.get(value, "brokenInstances");
	const faults: unknown = Reflect.get(value, "schedulingFaults");
	return {
		broken: Array.isArray(broken) ? broken.length : 0,
		faults: Array.isArray(faults) ? faults.length : 0,
	};
}

async function assertConcurrentInitReadsConsistent(cached: string): Promise<void> {
	const clock = createTestClock(30_000);
	const unitSet: ColourSet = { name: "Unit", contains: (t) => t === null };
	const p = { id: placeId("p"), colourSet: unitSet };
	const rt = createRuntime({
		name: "torn-init",
		graphVersion: "v1",
		nonce: "n1",
		net: { places: [p], transitions: [] },
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			documentRetentionMs: 0,
			autoResume: false,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r16-4"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.raiseStartLimit(20, ctx);
		const observer = { advance: () => undefined, end: () => undefined };
		const obs =
			cached === "net"
				? await host.harness.observeDoc(netInstanceRecord, conv.id, observer, ctx)
				: await host.harness.observeDoc(schedulerDoc, conv.id, observer, ctx);
		expect(obs).toBeDefined();
		try {
			const [, snap, sched] = await Promise.all([inst.initialize({}, ctx), inst.state(ctx), inst.scheduling(ctx)]);
			expect(snap.net).toBe("torn-init");
			expect(["idle", "scheduled"]).toContain(sched.status);
			expect((await inst.state(ctx)).initialized).toBe(true);
			expect((await inst.scheduling(ctx)).status).toBe("scheduled");
		} finally {
			obs?.detach();
		}
	} finally {
		await host.close(ctx);
	}
}

async function assertUnrelatedTaskDoesNotMaskFaultedOp(): Promise<void> {
	const clock = createTestClock(40_000);
	const reminderTask = defineTask<{ readonly id: string }, { readonly phase: "hold" }, null>({
		name: "ext.reminder",
		version: 1,
		initial: () => ({ phase: "hold" }),
		phases: {
			hold: async (_task, runtime, context) => {
				await runtime.sleepUntil(100_000, { phase: "hold" }, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	const reminderExt = defineExtension({ name: "ext-reminder", tasks: [reminderTask] });
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r16-6"),
			extraExtensions: [reminderExt],
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "ha",
			pnetSource: humanGatePnet,
			bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		});
		const inst = await host.start({ workflowId: "ha", initialTokens: { [placeId("pending")]: ["ord-1"] } });
		await host.waitUntilQuiescent(ctx);
		const firstInbox = await host.inbox(ctx);
		const opId = firstInbox.pendingOps[0]?.operationId;
		expect(opId).toBeDefined();
		if (opId === undefined) return;
		await host.abort({ instanceId: inst.instanceId, operationId: opId });
		await host.waitUntilQuiescent(ctx);

		await host.harness.commit(async (tx) => {
			await tx.createTask(
				reminderTask,
				{ id: opId },
				{ ownership: { kind: "conversation" }, conversationId: inst.instanceId },
			);
		}, ctx);

		const inbox = await host.inbox(ctx);
		expect(inbox.faultedOps.some((f) => f.operationId === opId)).toBe(true);
	} finally {
		await host.close(ctx);
	}
}

async function assertRegistryUninstallRefreshesFacetInbox(): Promise<void> {
	const clock = createTestClock(50_000);
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			autoResume: false,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r16-7"),
		},
		ctx,
	);
	const [serverLink, clientLink] = memoryLinkPair();
	const serverHost = createHost({
		address: PetrusHostKind({ hostId: "main" }),
		principal: { kind: "test", id: "server" },
		onError: () => undefined,
	});
	const clientHost = createHost({ principal: { kind: "test", id: "client" }, onError: () => undefined });
	try {
		const deployed = await host.deploy({ workflowId: "tc", pnetSource: tickConsumePnet, bindings: {} });
		await host.start({ workflowId: "tc" });
		await serverHost.load([{ name: "petrus", facet: createPetrusFacet(host) }], ctx);
		await clientHost.load([], ctx);
		serverHost.accept(serverLink, { principal: { kind: "test", id: "client" }, trusted: true }, ctx);
		clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
		const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
		const watch = await ref.inboxState.watch(ctx);
		watch.start(() => Promise.resolve());
		expect(readInboxCounts(watch.value).faults).toBe(0);
		const extension = host.registry.snapshot().extension(workflowExtensionName(deployed.versionId));
		if (extension === undefined) throw new Error("missing workflow extension");
		host.registry.uninstall(extension);
		await expect.poll(() => readInboxCounts(watch.value).faults).toBe(1);
		host.registry.install(extension);
		await expect.poll(() => readInboxCounts(watch.value).faults).toBe(0);
		await watch.stop();
		ref.release();
	} finally {
		await clientHost.close(ctx);
		await serverHost.close(ctx);
		await host.close(ctx);
	}
}
