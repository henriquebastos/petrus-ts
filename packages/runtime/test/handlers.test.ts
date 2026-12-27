import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createRuntime } from "../src/index.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import {
	createService,
	finished,
	firstEvents,
	handlerFaultProperty,
	handlerRaceProperty,
	jobsOptions,
	receipts,
	refused,
	slots,
} from "./handler-properties.ts";

describe("handler transitions: faults, concurrency, variants, and retries", () => {
	test("handlerFaultProperty holds for createRuntime under crashes and service outages", async () => {
		await fc.assert(handlerFaultProperty(createRuntime), { numRuns: 15 });
	});

	test("handlerRaceProperty holds for createRuntime under concurrent arrivals and slot limits", async () => {
		await fc.assert(handlerRaceProperty(createRuntime), { numRuns: 15 });
	});

	test("routes done and refused variants to their respective output places and returns slots", async () => {
		const clock = createClock(10);
		const service = createService(() => disk.history());
		const runtime = createRuntime(jobsOptions(service, clock));
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await inst.deliver(firstEvents(["j1", "j3"]), context);
			await settle();
			const state = await inst.state(context);
			expect(state.marking[finished.id]).toStrictEqual(["j1"]);
			expect(state.marking[refused.id]).toStrictEqual(["j3"]);
			expect(state.marking[slots.id]).toStrictEqual(["slot", "slot"]);
			expect(state.marking[receipts.id]).toHaveLength(1);
			expect(await inst.inFlight(context)).toStrictEqual([]);
		});
	});
});
