import { describe, expect, test } from "vitest";
import { createRuntime } from "../src/index.ts";
import { afterEnqueue, brokenRun, lostPlace, missingActiveFiring, otherNet } from "./broken-instance.ts";
import { jobsNet } from "./handler-properties.ts";

describe("broken net instance recovery", () => {
	test("faults the coordinator instead of retrying forever when stored net name mismatches", async () => {
		const run = await brokenRun(createRuntime, jobsNet, afterEnqueue(otherNet));
		expect(run.settled).toBe("settled");
		expect(run.idle).toBe(true);
		expect(run.task).toBe("faulted");
		expect(run.commits).toBe(0);
		expect(run.reports.length).toBeGreaterThan(0);
	});

	test("faults the coordinator when stored marking contains an unknown place", async () => {
		const run = await brokenRun(createRuntime, jobsNet, afterEnqueue(lostPlace));
		expect(run.settled).toBe("settled");
		expect(run.idle).toBe(true);
		expect(run.task).toBe("faulted");
		expect(run.commits).toBe(0);
	});

	test("faults the coordinator when active firing record was removed", async () => {
		const run = await brokenRun(createRuntime, jobsNet, afterEnqueue(missingActiveFiring));
		expect(run.settled).toBe("settled");
		expect(run.idle).toBe(true);
		expect(run.task).toBe("faulted");
		expect(run.commits).toBe(0);
	});
});
