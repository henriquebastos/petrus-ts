import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createRuntime } from "../src/index.ts";
import {
	delayFaultProperty,
	elapsedAfter,
	reminded,
	reminderEvents,
	reminderHandler,
	remindersOptions,
	requested,
} from "./delay-properties.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";

describe("durable sleeps and delayed handler results", () => {
	test("delayFaultProperty holds for createRuntime under crashes and outages", async () => {
		await fc.assert(delayFaultProperty(createRuntime), { numRuns: 15 });
	});

	test("holds reminder on requested until exact deadline and releases at due time", async () => {
		const clock = createClock(50);
		const handler = reminderHandler((r) => elapsedAfter(r, 25));
		const runtime = createRuntime(remindersOptions(handler, clock));
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await inst.deliver(reminderEvents(["r1"]), context);
			await runReady();
			expect((await inst.state(context)).marking[requested.id]).toBeUndefined();
			expect((await inst.state(context)).marking[reminded.id]).toBeUndefined();
			expect(await inst.inFlight(context)).toHaveLength(1);

			clock.moveTo(74);
			await runReady();
			expect((await inst.state(context)).marking[reminded.id]).toBeUndefined();

			await settle();
			expect(clock.now()).toBe(75);
			expect((await inst.state(context)).marking[reminded.id]).toStrictEqual(["r1"]);
			expect(await inst.inFlight(context)).toStrictEqual([]);
		});
	});
});
