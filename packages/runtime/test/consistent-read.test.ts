import type { CommitObserver } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";
import { definitionOrder } from "@petrus/petri-net";
import { readStableInstance } from "../src/consistent-read.ts";
import { createRuntime } from "../src/index.ts";
import { context, createClock, createDisk, inProcess, testReceiptsDoc } from "./disk.ts";
import { contestedOptions } from "./properties.ts";

test("inspection retries a mixed commit if its task or document belongs to the instance", async () => {
	const clock = createClock();
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	const disk = createDisk([runtime.extension], clock);
	await inProcess(disk, {}, async ({ harness }) => {
		const watched = (await harness.root(context)).id;
		const neighbor = (await harness.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
		let attempts = 0;
		const inspection = await readStableInstance(harness, watched, async () => {
			attempts++;
			if (attempts === 1) {
				await harness.commit(async (tx) => {
					(await tx.doc(testReceiptsDoc, neighbor)).receipts.order = "neighbor";
					await runtime.instance(harness, watched).initializeInTx(tx, {});
				}, context);
			} else if (attempts === 2) {
				await harness.commit(async (tx) => {
					(await tx.doc(testReceiptsDoc, neighbor)).receipts.order = "another order";
					(await tx.doc(testReceiptsDoc, watched)).receipts.order = "watched";
				}, context);
			} else if (attempts === 3) {
				await runtime.instance(harness, neighbor).initialize({}, context);
			} else {
				throw new Error("an unrelated commit repeated the inspection");
			}
			return attempts;
		});
		expect(inspection).toBe(3);
	});
});

test("a task-only commit in the inspected conversation invalidates the read", async () => {
	const clock = createClock();
	const runtime = createRuntime(contestedOptions(definitionOrder, clock));
	const disk = createDisk([runtime.extension], clock);
	await inProcess(disk, {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		const instance = runtime.instance(harness, cid);
		await instance.initialize({}, context);
		const scheduler = await instance.scheduling(context);
		if (scheduler.status !== "scheduled") throw new Error("expected a live scheduler");
		let attempts = 0;
		const result = await readStableInstance(harness, cid, async () => {
			attempts++;
			if (attempts > 2) throw new Error("the read retried after a stable result");
			if (attempts === 1) await harness.abortTask(scheduler.taskId, context);
			return attempts;
		});
		expect(result).toBe(2);
	});
});

test("inspection detaches the commit observer on success and on failure", async () => {
	const disk = createDisk([], createClock());
	await inProcess(disk, {}, async ({ harness }) => {
		const cid = (await harness.root(context)).id;
		let observers = 0;
		const host = {
			observeCommits: (observer: CommitObserver) => {
				const observation = harness.observeCommits(observer);
				observers++;
				return {
					detach: () => {
						observers--;
						observation.detach();
					},
				};
			},
		};
		await readStableInstance(host, cid, () => Promise.resolve());
		expect(observers).toBe(0);
		const failure = new Error("unreadable state");
		await expect(readStableInstance(host, cid, () => Promise.reject(failure))).rejects.toBe(failure);
		expect(observers).toBe(0);
	});
});
