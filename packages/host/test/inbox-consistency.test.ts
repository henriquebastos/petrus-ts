import { defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { PendingOpsDoc } from "@petrus/drivers";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { BrokenNetInstance, createRuntime, netInstanceRecord, schedulerDoc } from "@petrus/runtime";
import { expect, test } from "vitest";
import type { InboxPendingItem, PetrusHost } from "../src/index.ts";
import { DeliveryReceiptsDoc, workflowExtensionName } from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, humanGatePnet, openTestHost, openTestServer } from "./helpers.ts";

const workflowId = "tickets";
const pnetSource = `
net tickets
colour Unit = ()
place (queued): Unit
handler [submit]
  variant done: -()-> (queued)
(queued) -x-> [claim]
`;

async function openTickets(autoResume = true, documentRetentionMs?: number): Promise<PetrusHost> {
	const clock = createTestClock();
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		setTimer: clock.setTimer,
		autoResume,
		...(documentRetentionMs === undefined ? {} : { documentRetentionMs }),
		nonce: createNonceSource("tickets"),
	});
	await host.deploy({ workflowId, pnetSource, bindings: {}, startLimit: 0 });
	return host;
}

test("reopen and admission read a missing scheduler before returning and keep it for fenced retry", async () => {
	const storage = new MemoryStorage();
	const clock = createTestClock();
	const options = { storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("check-task") };
	const host = await openTestHost(options);
	await host.deploy({ workflowId, pnetSource, bindings: {} });
	const broken = await host.start({ workflowId });
	const { instanceId } = await host.start({ workflowId });
	await host.waitUntilQuiescent(ctx);
	const missing = 999999;
	await host.harness.commit(async (tx) => {
		await tx.retireDoc(schedulerDoc, broken.instanceId);
		Reflect.set(await tx.doc(schedulerDoc, instanceId), "taskId", missing);
	}, ctx);
	const close = storage.close.bind(storage);
	storage.close = () => Promise.resolve();
	await host.close(ctx);
	storage.close = close;
	const task = storage.task.bind(storage);
	let reads = 0;
	storage.task = async (id, context) => {
		const record = await task(id, context);
		if (id === missing) reads++;
		return record;
	};
	const reopened = await openTestHost({ ...options, autoResume: false });
	const bootReads = reads;
	const receipt = await reopened.deliver({
		instanceId,
		deliveryKey: "job",
		events: [{ transition: transitionId("submit") }],
	});
	expect({ bootReads, admissionReads: reads - bootReads }).toStrictEqual({ bootReads: 1, admissionReads: 1 });
	expect(receipt.firingIds).toStrictEqual(["submit/1"]);
	expect(await reopened.inbox()).toMatchObject({
		brokenInstances: [{ instanceId: broken.instanceId }],
		schedulingFaults: [{ instanceId, status: { taskId: missing, reason: "missing_task_record" } }],
	});
	await reopened.retryScheduling({ instanceId, expectedTaskId: missing });
	reopened.harness.resume();
	await reopened.waitUntilQuiescent(ctx);
	expect((await reopened.snapshot(instanceId))?.state.marking).toStrictEqual({});
});

test("a broken firing record rejects new writes but keeps earlier receipts", async () => {
	const host = await openTickets();
	const { instanceId } = await host.start({ workflowId });
	const delivery = { instanceId, deliveryKey: "accepted", events: [{ transition: transitionId("submit") }] };
	const first = await host.deliver(delivery);
	await host.waitUntilQuiescent(ctx);
	await host.harness.commit(async (tx) => {
		const record = await tx.doc(netInstanceRecord, instanceId);
		Reflect.set(record, "activeFirings", null);
		record.stamp = "";
	}, ctx);
	const before = await host.harness.snapshot(netInstanceRecord, instanceId, ctx);
	const receipts = await host.harness.snapshot(DeliveryReceiptsDoc, instanceId, ctx);
	await expect(host.deliver(delivery)).resolves.toStrictEqual({ ...first, kind: "repeated" });
	await expect(host.deliver({ ...delivery, deliveryKey: "later" })).rejects.toThrow(BrokenNetInstance);
	await expect(host.raiseStartLimit({ instanceId, ceiling: 1 })).rejects.toThrow(BrokenNetInstance);
	expect(await host.harness.snapshot(netInstanceRecord, instanceId, ctx)).toStrictEqual(before);
	expect(await host.harness.snapshot(DeliveryReceiptsDoc, instanceId, ctx)).toStrictEqual(receipts);
});

const newerScheduler = defineDoc({
	scope: "conversation",
	kind: schedulerDoc.definition.kind,
	version: 2,
	history: "latest",
	fork: "initial",
	initial: () => ({ taskId: null, generation: 1 }),
	checkpointWhen: () => false,
});

test.each(["model", "pending", "pending entry", "version"])(
	"a malformed %s does not hide another instance's pause",
	async (defect) => {
		const host = await openTickets();
		const broken = await host.start({ workflowId });
		const healthy = await host.start({ workflowId, initialTokens: { [placeId("queued")]: [null] } });
		await host.waitUntilQuiescent(ctx);
		await host.harness.commit(async (tx) => {
			if (defect === "version") {
				await tx.retireDoc(schedulerDoc, broken.instanceId);
			} else if (defect === "model") {
				Reflect.set(await tx.doc(netInstanceRecord, broken.instanceId), "model", { toString: 1 });
			} else {
				Reflect.set(
					await tx.doc(PendingOpsDoc, broken.instanceId),
					"ops",
					defect === "pending" ? null : { claim: null },
				);
			}
		}, ctx);
		if (defect === "version") {
			await host.harness.commit(async (tx) => {
				await tx.doc(newerScheduler, broken.instanceId);
			}, ctx);
		}
		const inbox = await host.inbox();
		expect(inbox.brokenInstances).toMatchObject([{ instanceId: broken.instanceId }]);
		expect(inbox.pausedBudgets).toMatchObject([{ instanceId: healthy.instanceId }]);
	},
);

test("a budget increase cannot report idle between paused and blocked", async () => {
	const clock = createTestClock();
	const queued = { id: placeId("queued"), colourSet: { name: "Unit", contains: (token: unknown) => token === null } };
	const runtime = createRuntime({
		name: "tickets",
		nonce: "test",
		policy: definitionOrder,
		clock,
		startLimit: 0,
		net: {
			places: [queued],
			transitions: [
				{
					id: transitionId("claim"),
					variables: { x: queued.colourSet },
					guard: () => true,
					inputs: [{ place: queued, variables: ["x"] }],
					outputs: [],
				},
			],
		},
	});
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("budget"),
		documentRetentionMs: 0,
		extraExtensions: [runtime.extension],
	});
	const conversation = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
	const instance = runtime.instance(host.harness, conversation.id);
	await instance.initialize({ [queued.id]: [null] }, ctx);
	await host.waitUntilQuiescent(ctx);
	host.registry.uninstall(runtime.extension);
	expect((await instance.scheduling(ctx)).status).toBe("paused");
	const obs = await host.harness.observeDoc(
		schedulerDoc,
		conversation.id,
		{ advance: () => undefined, end: () => undefined },
		ctx,
	);
	try {
		const [, status] = await Promise.all([instance.raiseStartLimit(1, ctx), instance.scheduling(ctx)]);
		expect(["paused", "blocked"]).toContain(status.status);
		expect(await instance.scheduling(ctx)).toMatchObject({ status: "blocked", blocked: "missing_task" });
	} finally {
		obs?.detach();
	}
});

test("the HTTP inbox stream serializes slow reads during registry changes", async () => {
	const host = await openTickets(false);
	const { versionId } = await host.start({ workflowId });
	const extension = host.registry.snapshot().extension(workflowExtensionName(versionId));
	if (extension === undefined) throw new Error("missing workflow extension");
	const captured = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	let reads = 0;
	const server = await openTestServer({
		port: 0,
		host: {
			...host,
			inbox: async () => {
				const first = ++reads === 1;
				const snapshot = await host.inbox();
				if (first) {
					captured.resolve(undefined);
					await release.promise;
				}
				return snapshot;
			},
		},
	});
	const controller = new AbortController();
	if (server.url === undefined) throw new Error("missing server URL");
	const response = fetch(`${server.url}/inbox/events`, { signal: controller.signal });
	try {
		await captured.promise;
		host.registry.uninstall(extension);
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
		const concurrent = reads;
		release.resolve(undefined);
		const data = await readTwoEvents(await response);
		expect(concurrent).toBe(1);
		expect(data.trim().split("\n\n").at(-1)).toContain("missing_task");
	} finally {
		release.resolve(undefined);
		controller.abort();
		await server.close();
	}
});

async function readTwoEvents(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("no inbox stream");
	let data = "";
	while (data.split("\n\n").length < 3) {
		const chunk = await reader.read();
		if (chunk.done) throw new Error("inbox closed before second event");
		data += Buffer.from(chunk.value).toString("utf8");
	}
	return data;
}

test("a snapshot taken while selection pauses never mixes an arrival with the later pause", async () => {
	const host = await openTickets();
	const { instanceId } = await host.start({ workflowId });
	await host.waitUntilQuiescent(ctx);
	const delivery = { instanceId, deliveryKey: "first", events: [{ transition: transitionId("submit") }] };
	await host.deliver(delivery);
	await host.deliver(delivery);
	const snapshot = await host.snapshot(instanceId);
	if (snapshot === undefined) throw new Error("missing ticket instance");
	expect(snapshot.budget.paused).toBe(snapshot.scheduling.status === "paused");
	expect(snapshot.state.lastChange?.kind).toBe(snapshot.budget.paused ? "budget" : "external");
	await host.waitUntilQuiescent(ctx);
	expect(await host.snapshot(instanceId)).toMatchObject({
		budget: { paused: true },
		scheduling: { status: "paused" },
	});
});

test("the inbox never combines the old pause with a scheduler blocked after a raise", async () => {
	const host = await openTickets(true, 0);
	const { instanceId, versionId } = await host.start({ workflowId, initialTokens: { [placeId("queued")]: [null] } });
	await host.waitUntilQuiescent(ctx);
	const extension = host.registry.snapshot().extension(workflowExtensionName(versionId));
	if (extension === undefined) throw new Error("missing workflow extension");
	host.registry.uninstall(extension);
	const obs = await host.harness.observeDoc(
		netInstanceRecord,
		instanceId,
		{ advance: () => undefined, end: () => undefined },
		ctx,
	);
	try {
		const reading = host.inbox();
		// Let the inbox reach the retained net document before the budget commit.
		await host.listVersions();
		await host.listVersions();
		await host.raiseStartLimit({ instanceId, ceiling: 1 });
		const inbox = await reading;
		expect(inbox.pausedBudgets.length + inbox.schedulingFaults.length).toBe(1);
		expect(await host.inbox()).toMatchObject({
			pausedBudgets: [],
			schedulingFaults: [{ instanceId, status: { status: "blocked" } }],
		});
	} finally {
		obs?.detach();
	}
});

test("a registry change cannot pair a blocked task with an earlier ceiling", async () => {
	const host = await openTickets(false);
	const { instanceId, versionId } = await host.start({ workflowId });
	const extension = host.registry.snapshot().extension(workflowExtensionName(versionId));
	if (extension === undefined) throw new Error("missing workflow extension");
	const obs = await host.harness.observeDoc(
		netInstanceRecord,
		instanceId,
		{ advance: () => undefined, end: () => undefined },
		ctx,
	);
	try {
		const reading = host.snapshot(instanceId);
		await host.raiseStartLimit({ instanceId, ceiling: 1 });
		host.registry.uninstall(extension);
		const snapshot = await reading;
		if (snapshot === undefined) throw new Error("missing snapshot");
		expect([
			["scheduled", 0],
			["scheduled", 1],
			["blocked", 1],
		]).toContainEqual([snapshot.scheduling.status, snapshot.budget.ceiling]);
		expect(await host.snapshot(instanceId)).toMatchObject({
			budget: { ceiling: 1 },
			scheduling: { status: "blocked" },
		});
	} finally {
		obs?.detach();
	}
});

async function openApproval(
	startLimit: number,
	downstream = "",
): Promise<Pick<InboxPendingItem, "instanceId" | "operationId"> & { host: PetrusHost }> {
	const clock = createTestClock();
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("approval"),
		documentRetentionMs: 0,
	});
	await host.deploy({
		workflowId,
		pnetSource: humanGatePnet + downstream,
		bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		startLimit,
	});
	const { instanceId } = await host.start({ workflowId, initialTokens: { [placeId("pending")]: ["ord-1"] } });
	await host.waitUntilQuiescent(ctx);
	const op = (await host.inbox()).pendingOps[0];
	if (op === undefined) throw new Error("missing approval");
	return { host, instanceId, operationId: op.operationId };
}

test("a snapshot cannot show a pending approval after its firing completes", async () => {
	const { host, instanceId, operationId } = await openApproval(2);
	const deciding = host.decide({ instanceId, operationId, decision: { variant: "publish" } });
	await Promise.resolve();
	const reading = host.snapshot(instanceId);
	await deciding;
	await host.raiseStartLimit({ instanceId, ceiling: 3 });
	const snapshot = await reading;
	if (snapshot === undefined) throw new Error("missing snapshot");
	const active = snapshot.inFlight.map(({ id }) => id);
	for (const pending of snapshot.pendingOps) {
		expect(active).toContain(pending.operationId);
	}
	await host.waitUntilQuiescent(ctx);
	expect(await host.snapshot(instanceId)).toMatchObject({
		pendingOps: [],
		state: { marking: { published: ["ord-1"] } },
	});
});

test("the inbox cannot show an approval alongside a pause downstream of it", async () => {
	const { host, instanceId, operationId } = await openApproval(1, "\n(published) -x-> [file]\n");
	const deciding = host.decide({ instanceId, operationId, decision: { variant: "publish" } });
	await Promise.resolve();
	const reading = host.inbox();
	await deciding;
	const inbox = await reading;
	expect(inbox.pendingOps.length + inbox.pausedBudgets.length).toBeLessThanOrEqual(1);
	await host.waitUntilQuiescent(ctx);
	expect(await host.inbox()).toMatchObject({ pendingOps: [], pausedBudgets: [{ instanceId }] });
});

test.each([0, 2])("a counter reset to %i cannot overwrite a live firing or invalidate a receipt", async (counter) => {
	const { host, instanceId } = await openApproval(3);
	const arrival = {
		instanceId,
		deliveryKey: "second",
		events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-2" } }],
	};
	const first = await host.deliver(arrival);
	await host.waitUntilQuiescent(ctx);
	const pending = await host.harness.snapshot(PendingOpsDoc, instanceId, ctx);
	const damaged = await host.harness.commit(async (tx) => {
		const draft = await tx.doc(netInstanceRecord, instanceId);
		draft.nextFiringId = counter;
		draft.stamp = "";
		return Object.keys(draft.activeFirings);
	}, ctx);
	expect(damaged).toEqual(["approve/1", "approve/3"]);
	expect(await host.deliver(arrival)).toStrictEqual({ ...first, kind: "repeated" });
	await expect(
		host.deliver({
			instanceId,
			deliveryKey: "third",
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-3" } }],
		}),
	).rejects.toThrow(BrokenNetInstance);
	expect((await host.inbox()).brokenInstances).toMatchObject([{ instanceId }]);
	expect(await host.harness.snapshot(PendingOpsDoc, instanceId, ctx)).toStrictEqual(pending);
});

test("a pause cannot hide a counter reset that would reuse a completed approval", async () => {
	const clock = createTestClock();
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("repeat"),
	});
	await host.deploy({
		workflowId,
		pnetSource: humanGatePnet,
		bindings: { approve: { driver: "human", config: { prompt: "Approve?" } } },
		startLimit: 1,
	});
	const { instanceId } = await host.start({ workflowId });
	const arrive = (order: string): ReturnType<PetrusHost["deliver"]> =>
		host.deliver({
			instanceId,
			deliveryKey: order,
			events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: order } }],
		});
	await arrive("ord-1");
	await host.waitUntilQuiescent(ctx);
	const approval = (await host.inbox()).pendingOps[0];
	if (approval === undefined) throw new Error("missing approval");
	expect(approval.operationId).toBe("approve/2");
	const decision = { instanceId, operationId: approval.operationId, decision: { variant: "publish" } };
	await host.decide(decision);
	await host.waitUntilQuiescent(ctx);
	const second = await arrive("ord-2");
	await host.waitUntilQuiescent(ctx);
	await host.harness.commit(async (tx) => {
		const draft = await tx.doc(netInstanceRecord, instanceId);
		expect(draft.lastChange?.kind).toBe("budget");
		expect(draft.nextFiringId).toBe(3);
		draft.nextFiringId = 1;
		draft.stamp = "";
	}, ctx);
	expect(await arrive("ord-2")).toStrictEqual({ ...second, kind: "repeated" });
	await expect(host.raiseStartLimit({ instanceId, ceiling: 2 })).rejects.toThrow(BrokenNetInstance);
	expect((await host.inbox()).brokenInstances).toMatchObject([{ instanceId }]);
	expect((await host.decide(decision)).accepted).toBe(false);
	expect((await host.harness.snapshot(netInstanceRecord, instanceId, ctx))?.marking).toMatchObject({
		published: ["ord-1"],
		pending: ["ord-2"],
	});
});

class PausedGraphStorage extends MemoryStorage {
	remaining = 0;
	readonly paused = Promise.withResolvers<undefined>();
	readonly resumeScan = Promise.withResolvers<undefined>();

	override async scanConversations(
		...args: Parameters<MemoryStorage["scanConversations"]>
	): ReturnType<MemoryStorage["scanConversations"]> {
		if (args[0].ownerTaskId !== undefined && --this.remaining === 0) {
			this.paused.resolve(undefined);
			await this.resumeScan.promise;
		}
		return super.scanConversations(...args);
	}
}

test("a retained task graph built during a registry change cannot hide a blocked scheduler", async () => {
	const clock = createTestClock();
	const storage = new PausedGraphStorage();
	const host = await openTestHost({
		storage,
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("graph"),
		autoResume: false,
	});
	const deployed = await host.deploy({ workflowId, pnetSource, bindings: {}, startLimit: 0 });
	const first = await host.start({ workflowId });
	await host.start({ workflowId });
	const extension = host.registry.snapshot().extension(workflowExtensionName(deployed.versionId));
	if (extension === undefined) throw new Error("missing workflow extension");
	storage.remaining = 2;
	const observing = host.harness.observeTaskGraph({ advance: () => undefined, end: () => undefined }, ctx);
	try {
		await storage.paused.promise;
		host.registry.uninstall(extension);
	} finally {
		storage.resumeScan.resolve(undefined);
	}
	const obs = await observing;
	try {
		await host.raiseStartLimit({ instanceId: first.instanceId, ceiling: 1 });
		expect(await host.snapshot(first.instanceId)).toMatchObject({
			budget: { ceiling: 1 },
			scheduling: { status: "blocked", blocked: "missing_task" },
		});
		expect((await host.inbox()).schedulingFaults).toHaveLength(2);
	} finally {
		obs.detach();
	}
});

test.each(["same", "different"])(
	"a pending approval cannot signal another worker (scope: %s instance)",
	async (scope) => {
		const { host, instanceId, operationId } = await openApproval(3);
		const other =
			scope === "same"
				? instanceId
				: (await host.start({ workflowId, initialTokens: { [placeId("pending")]: ["ord-2"] } })).instanceId;
		if (scope === "same")
			await host.deliver({
				instanceId,
				deliveryKey: "second",
				events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-2" } }],
			});
		await host.waitUntilQuiescent(ctx);
		const target = (await host.inbox()).pendingOps.find(
			(op) => op.instanceId === other && (op.instanceId !== instanceId || op.operationId !== operationId),
		);
		if (target === undefined) throw new Error("missing second worker");
		await host.harness.commit(async (tx) => {
			const draft = await tx.doc(PendingOpsDoc, instanceId);
			const pending = draft.ops[operationId];
			if (pending === undefined) throw new Error("missing pending approval");
			pending.taskId = target.taskId;
		}, ctx);
		await expect(host.decide({ instanceId, operationId, decision: { variant: "publish" } })).rejects.toThrow(
			BrokenNetInstance,
		);
		await host.waitUntilQuiescent(ctx);
		expect((await host.inbox()).brokenInstances).toMatchObject([{ instanceId }]);
		expect((await host.harness.snapshot(netInstanceRecord, other, ctx))?.marking.published).toBeUndefined();
	},
);

test("a missing receipts document cannot cause an accepted order to run again", async () => {
	const host = await openTickets();
	const { instanceId } = await host.start({ workflowId });
	const delivery = { instanceId, deliveryKey: "first", events: [{ transition: transitionId("submit") }] };
	await host.deliver(delivery);
	await host.waitUntilQuiescent(ctx);
	const before = await host.harness.snapshot(netInstanceRecord, instanceId, ctx);
	await host.harness.commit(async (tx) => {
		await tx.retireDoc(DeliveryReceiptsDoc, instanceId);
	}, ctx);
	await expect(host.deliver(delivery)).rejects.toThrow(BrokenNetInstance);
	expect(await host.harness.snapshot(netInstanceRecord, instanceId, ctx)).toStrictEqual(before);
});

test("clearing a live scheduler ID without retirement cannot turn queued work into an idle instance", async () => {
	const host = await openTickets(false);
	const { instanceId } = await host.start({ workflowId });
	await host.raiseStartLimit({ instanceId, ceiling: 1 });
	await host.deliver({ instanceId, deliveryKey: "first", events: [{ transition: transitionId("submit") }] });
	await host.harness.commit(async (tx) => {
		const scheduler = await tx.doc(schedulerDoc, instanceId);
		scheduler.taskId = null;
	}, ctx);
	host.harness.resume();
	await host.waitUntilQuiescent(ctx);
	await expect(host.snapshot(instanceId)).rejects.toThrow(BrokenNetInstance);
	await expect(host.archive(instanceId)).rejects.toThrow(BrokenNetInstance);
	expect((await host.inbox()).brokenInstances).toMatchObject([{ instanceId }]);
});
