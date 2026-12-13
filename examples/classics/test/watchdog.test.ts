import { randomUUID } from "node:crypto";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import type { Marking } from "@petrus/petri-net";
import { placeId, tokensAt, transitionId } from "@petrus/petri-net";
import type { Runtime } from "@petrus/runtime";
import { busyPlaceId, createRuntime } from "@petrus/runtime";
import fc from "fast-check";
import { describe, expect, onTestFinished, test } from "vitest";
import { parse } from "../src/parse.ts";
import { answerOnly, initialMarking, watchdog, watchdogHandlers } from "../src/watchdog.ts";
import { clock, context, createDisk, runToEnd } from "./disk.ts";

const tickMs = 10;
const ids = ["a", "b"];
const job = obj({ id: str(), deadline: int() });
const running = compile(job);
const held = compile(obj({ j: job }, { open: true }));
const expiry = compile(obj({ j: job, t: int() }));
const id = compile(str());

function runtimeOf(
	answers: readonly string[],
	receive: (jobId: string, operationId: string) => Promise<void>,
): Runtime {
	return createRuntime({
		name: "watchdog",
		nonce: randomUUID(),
		net: watchdog,
		policy: answerOnly(answers),
		clock,
		executions: watchdogHandlers(receive, tickMs),
		startLimit: 6,
	});
}

/** A job stays in the count while a task holds it. An answer token is not another job. */
function jobs(marking: Marking): readonly string[] {
	const inFlight = ["answer", "close", "expire"].flatMap((name) => tokensAt(marking, busyPlaceId(transitionId(name))));
	return [
		...tokensAt(marking, placeId("running")).map((token) => parse(running, token).id),
		...inFlight.map((token) => parse(held, token).j.id),
		...ends(marking, "closed"),
		...ends(marking, "expired"),
	].toSorted();
}

function ends(marking: Marking, place: string): readonly string[] {
	return tokensAt(marking, placeId(place))
		.map((token) => parse(id, token))
		.toSorted();
}

function checkCommit(marking: Marking, answers: readonly string[]): void {
	expect(jobs(marking)).toStrictEqual(ids);
	for (const token of tokensAt(marking, busyPlaceId(transitionId("expire")))) {
		const { j, t } = parse(expiry, token);
		expect(answers).not.toContain(j.id);
		expect(t).toBeGreaterThanOrEqual(j.deadline);
	}
}

describe("watchdog", () => {
	test("expires only jobs with no answer and ends each job once, under any order of work and a crash at any commit", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler(),
				fc.subarray(ids),
				fc.option(fc.nat({ max: 60 }), { nil: undefined }),
				async (scheduler, answers, crashAt) => {
					const disk = createDisk(() => scheduler.schedule(Promise.resolve(), "clock"));
					const calls = new Map<string, string>();
					const runtime = runtimeOf(answers, async (jobId, operationId) => {
						await scheduler.schedule(Promise.resolve(), jobId);
						calls.set(operationId, jobId);
					});
					await runToEnd(disk, runtime, initialMarking, crashAt, (settling) => scheduler.waitFor(settling));
					for (const marking of disk.history()) checkCommit(marking, answers);
					expect([...calls.values()].toSorted()).toStrictEqual(answers);
					expect(ends(disk.last(), "closed")).toStrictEqual(answers);
					expect(ends(disk.last(), "expired")).toStrictEqual(ids.filter((jobId) => !answers.includes(jobId)));
					expect(tokensAt(disk.last(), placeId("answered"))).toStrictEqual([]);
					expect(tokensAt(disk.last(), placeId("clock"))).toStrictEqual([2]);
				},
			),
		);
	});

	test("an expiry and the tick that takes its clock start in one commit, the expiry first", async () => {
		const disk = createDisk();
		const process = await disk.open(runtimeOf(["b"], () => Promise.resolve()));
		onTestFinished(() => process.close());
		const start = clock.now();
		// Both jobs are due. The answer for b prevents both a second answer and expiry for b alone.
		const tokens: Marking = {
			[placeId("clock")]: [1],
			[placeId("running")]: ids.map((jobId) => ({ id: jobId, deadline: 1 })),
			[placeId("answered")]: ["b"],
		};
		const { fired } = await process.instance.enqueue({ requestId: "due", tokens }, context);
		expect(fired.map(({ transition }) => transition)).toStrictEqual(["expire", "tick", "close"]);
		expect(fired[0]?.binding).toStrictEqual({ j: { id: "a", deadline: 1 }, t: 1 });
		expect(fired[1]?.binding).toStrictEqual({ t: 1 });
		await process.settle();
		expect(clock.now() - start).toBe(tickMs);
		expect(ends(disk.last(), "expired")).toStrictEqual(["a"]);
		expect(ends(disk.last(), "closed")).toStrictEqual(["b"]);
	});
});
