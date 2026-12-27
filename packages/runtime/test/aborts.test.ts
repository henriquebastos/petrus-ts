import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { BrokenNetInstance, createRuntime } from "../src/index.ts";
import {
	abortFaultProperty,
	cancelled,
	jobsEvents,
	sleepingAbortProperty,
	workHandler,
	workOptions,
} from "./abort-properties.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { slots } from "./handler-properties.ts";

describe("host aborts into declared aborted variant", () => {
	test("sleepingAbortProperty holds for createRuntime", async () => {
		await fc.assert(sleepingAbortProperty(createRuntime), { numRuns: 10 });
	});

	test("abortFaultProperty holds for createRuntime under crashes and interleavings", async () => {
		await fc.assert(abortFaultProperty(createRuntime), { numRuns: 12 });
	});

	test("rejects abort on unknown firing ID and routes aborted sleeping work to cancelled", async () => {
		const clock = createClock(0);
		const handler = workHandler(() => Promise.resolve(), new Map([["j1", 30]]));
		const runtime = createRuntime(workOptions(handler, clock));
		const disk = createDisk([runtime.extension], clock);

		await inProcess(disk, {}, async ({ harness, runReady, settle }) => {
			const cid = (await harness.root(context)).id;
			const inst = runtime.instance(harness, cid);
			await expect(inst.abort("work/999", context)).rejects.toThrow(BrokenNetInstance);

			await inst.deliver(jobsEvents(["j1"], 1), context);
			await runReady();
			const [active] = await inst.inFlight(context);
			expect(active).toBeDefined();
			if (active === undefined) throw new Error("expected active firing");

			expect(await inst.abort(active.id, context)).toBe("marked");
			await settle();
			const finalState = await inst.state(context);
			expect(finalState.marking[cancelled.id]).toStrictEqual(["j1"]);
			expect(finalState.marking[slots.id]).toStrictEqual(["slot"]);
			expect(await inst.inFlight(context)).toStrictEqual([]);
		});
	});
});
