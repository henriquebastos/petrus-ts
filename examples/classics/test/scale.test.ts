import { tokenKey } from "@petrus/petri-net";
import { frameFromSnapshot } from "@petrus/runtime-replay";
import fc from "fast-check";
import { expect, test } from "vitest";
import type { ScaleNet, ScaleRun } from "./scale.ts";
import { runAtScale } from "./scale.ts";
import { countTokenKeys } from "./token-key-counter.ts";

/**
 * Budgets on counts, never on time, of the runs that `pnpm scale` times. The number of storage commits and the size
 * of each write depend on how Durable batches and stores its records, so these budgets only bound their growth from
 * N to 2N; the slack is for Durable's own records, which do not grow with N. Each internal start spends one credit.
 */
const size = 20;
const nets: readonly ScaleNet[] = ["philosophers", "orders"];

const runs = new Map<string, Promise<ScaleRun>>();

/** The run of `net` at `runSize`, once for all the tests in this file. */
function runOnce(net: ScaleNet, runSize: number): Promise<ScaleRun> {
	const key = `${net} ${String(runSize)}`;
	const run = runs.get(key) ?? measured(net, runSize);
	runs.set(key, run);
	return run;
}

async function measured(net: ScaleNet, runSize: number): Promise<ScaleRun> {
	const counter = countTokenKeys();
	try {
		// state() validates every busy token and calls guards, so hash capture must not enter the work budget.
		return await runAtScale(net, runSize, { takeTokenKeys: counter.take, recordStates: false });
	} finally {
		counter.close();
	}
}

/** A count of the run of `net` at `size` and at twice that size. */
async function atSizeAndDouble(net: ScaleNet, count: (run: ScaleRun) => number): Promise<readonly [number, number]> {
	return [count(await runOnce(net, size)), count(await runOnce(net, 2 * size))];
}

function largestWrite(run: ScaleRun): number {
	return run.writes.reduce((most, bytes) => Math.max(most, bytes), 0);
}

test("storage commits grow at most linearly: commits(2N) <= 2 commits(N) + 10, for both nets", async () => {
	for (const net of nets) {
		const [single, double] = await atSizeAndDouble(net, (run) => run.writes.length);
		expect(double, net).toBeLessThanOrEqual(2 * single + 10);
	}
});

test("the largest storage write grows at most linearly: largest(2N) <= 2 largest(N) + 1,000 bytes, for both nets", async () => {
	for (const net of nets) {
		const [single, double] = await atSizeAndDouble(net, largestWrite);
		expect(double, net).toBeLessThanOrEqual(2 * single + 1_000);
	}
});

test("N meals spend N starts and N orders spend 4N starts", async () => {
	for (const net of nets) {
		const starts = net === "philosophers" ? size : 4 * size;
		expect(await atSizeAndDouble(net, (run) => run.starts)).toStrictEqual([starts, 2 * starts]);
	}
});

test("the start counts hold for generated sizes from 2 to 30", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 30 }), async (n) => {
			expect((await runAtScale("philosophers", n)).starts).toBe(n);
			expect((await runAtScale("orders", n)).starts).toBe(4 * n);
		}),
		{ numRuns: 8, examples: [[2], [3], [4]] },
	);
});

test("the per-commit counters observe guards and token keys for both nets", async () => {
	for (const net of nets) {
		for (const n of [size, 2 * size]) {
			const run = await runOnce(net, n);
			expect(run.work.length).toBeGreaterThan(run.starts + 1);
			expect(run.work.length).toBeLessThanOrEqual(2 * run.starts + 1);
			expect(run.stateHashes).toStrictEqual([]);
			expect(run.work.slice(1).some((work) => work.guards > 0)).toBe(true);
			// Indexed reservations reuse token keys. Every completion still evaluates a result.
			expect(run.work.slice(1).filter((work) => work.tokenKeys > 0).length).toBeGreaterThanOrEqual(run.starts);
			expect(run.otherWork.some((work) => work.tokenKeys > 0)).toBe(true);
		}
	}
});

test("each start creates one coordinator and one worker in addition to scheduling tasks", async () => {
	for (const net of nets) {
		for (const n of [size, 2 * size]) {
			const run = await runOnce(net, n);
			expect(run.schedulerCount).toBeGreaterThan(0);
			expect(run.taskCount).toBe(2 * run.starts + run.schedulerCount);
		}
	}
});

test.each(nets)("captured states replay on the boundary net without a historical hash comparison: %s", async (net) => {
	const run = await runAtScale(net, 3, { takeTokenKeys: () => 0, recordStates: true });
	expect(run.states).toHaveLength(run.work.length);
	expect(run.states.flatMap((state) => state.lastChange?.completed ?? [])).toHaveLength(run.starts);
	expect(run.stateHashes).toHaveLength(run.states.length);
	for (const state of run.states) {
		expect(frameFromSnapshot(state).marking).toStrictEqual(state.marking);
	}
	expect(run.states.at(-1)).toStrictEqual(run.state);
});

test("the token-key counter counts calls once and resets after each measurement", () => {
	const counter = countTokenKeys();
	try {
		counter.take();
		tokenKey("one");
		tokenKey({ two: 2 });
		expect(counter.take()).toBe(2);
		expect(counter.take()).toBe(0);
	} finally {
		counter.close();
	}
});

function maximumWork(run: ScaleRun, field: "guards" | "tokenKeys"): number {
	return Math.max(...[...run.work.slice(1), ...run.otherWork].map((work) => work[field]));
}

test.each(nets)("guard calls per commit after the first stay constant from N to 2N: %s", async (net) => {
	const [single, double] = await atSizeAndDouble(net, (run) => maximumWork(run, "guards"));
	expect(double).toBeLessThanOrEqual(single + 4);
});

test.each(nets)("token-key calls per commit after the first stay constant from N to 2N: %s", async (net) => {
	const [single, double] = await atSizeAndDouble(net, (run) => maximumWork(run, "tokenKeys"));
	expect(double).toBeLessThanOrEqual(single + 16);
});
