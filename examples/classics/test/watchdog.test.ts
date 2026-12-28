import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { Marking } from "@petrus/petri-net";
import { enabledAutomaticElements, placeId, tokensAt } from "@petrus/petri-net";
import type { ActiveFiring, CompletedFiring, Runtime } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import fc from "fast-check";
import { assert, describe, expect, test } from "vitest";
import { parse } from "../src/parse.ts";
import { answerOnly, watchdogHandlers } from "../src/watchdog.ts";
import type { CommittedSnapshot } from "./disk.ts";
import { clock, createDisk, runToEnd } from "./disk.ts";

const read = readNet(readFileSync(new URL("../nets/watchdog.pnet", import.meta.url), "utf8"));
if (!read.ok) throw new Error(read.error.map(({ message }) => message).join("\n"));
const { net, initial, handlers } = read.value;
const tickMs = 10;
const ids = ["a", "b"];
const job = obj({ id: str(), deadline: int() });
const running = compile(job);
const held = compile(obj({ j: job }, { open: true }));
const expiry = compile(obj({ j: job, t: int() }));
const id = compile(str());

function runtimeOf(answers: readonly string[], receive: (jobId: string, firingId: string) => Promise<void>): Runtime {
	return createRuntime({
		name: "watchdog",
		nonce: randomUUID(),
		net,
		policy: answerOnly(answers),
		clock,
		executions: watchdogHandlers(handlers, receive, tickMs),
		startLimit: 6,
	});
}

/** A job stays in the count while a firing holds it. An answer token is not another job. */
function jobs({ marking, inFlight }: CommittedSnapshot): readonly string[] {
	const active = inFlight.filter(({ transition }) => transition !== "tick");
	return [
		...tokensAt(marking, placeId("running")).map((token) => parse(running, token).id),
		...active.map(({ binding }) => parse(held, binding).j.id),
		...ends(marking, "closed"),
		...ends(marking, "expired"),
	].toSorted();
}

function ends(marking: Marking, place: string): readonly string[] {
	return tokensAt(marking, placeId(place))
		.map((token) => parse(id, token))
		.toSorted();
}

function checkEvidence(firing: ActiveFiring | CompletedFiring, answers: readonly string[]): void {
	const { transition, binding, tests } = firing;
	if (transition === "expire") {
		const { j, t } = parse(expiry, binding);
		expect(answers).not.toContain(j.id);
		expect(t).toBeGreaterThanOrEqual(j.deadline);
		expect(firing.inputs).toStrictEqual([{ arcId: "input:expire:0", place: "running", tokens: [j] }]);
		expect(tests).toStrictEqual([
			{ kind: "read", arcId: "read:expire:0", place: "clock", tokens: [t] },
			{ kind: "inhibitor", arcId: "inhibitor:expire:0", place: "answered", tokens: [j.id] },
		]);
	} else if (transition === "answer") {
		const { j } = parse(held, binding);
		expect(tests).toStrictEqual([
			{ kind: "inhibitor", arcId: "inhibitor:answer:0", place: "answered", tokens: [j.id] },
		]);
	} else {
		expect(tests).toStrictEqual([]);
	}
}

function checkCommit(snapshot: CommittedSnapshot, answers: readonly string[]): void {
	expect(jobs(snapshot)).toStrictEqual(ids);
	const timers = snapshot.inFlight.filter(({ transition }) => transition === "tick");
	expect(tokensAt(snapshot.marking, placeId("clock")).length + timers.length).toBe(1);
	for (const firing of [...snapshot.inFlight, ...(snapshot.lastChange?.completed ?? [])]) {
		checkEvidence(firing, answers);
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
					const runtime = runtimeOf(answers, async (jobId, firingId) => {
						await scheduler.schedule(Promise.resolve(), jobId);
						calls.set(firingId, jobId);
					});
					await runToEnd(disk, runtime, initial, crashAt, (settling) => scheduler.waitFor(settling));
					for (const snapshot of disk.snapshots()) checkCommit(snapshot, answers);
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
		const start = clock.now();
		// Both jobs are due. The answer for b prevents both a second answer and expiry for b alone.
		const tokens: Marking = {
			[placeId("clock")]: [1],
			[placeId("running")]: ids.map((jobId) => ({ id: jobId, deadline: 1 })),
			[placeId("answered")]: ["b"],
		};
		const offered = answerOnly(["b"])(enabledAutomaticElements(net, tokens));
		expect(offered.map(({ transition }) => transition)).toStrictEqual(["tick", "expire", "close"]);
		await runToEnd(
			disk,
			runtimeOf(["b"], () => Promise.resolve()),
			tokens,
			undefined,
		);
		const reserved = disk.snapshots().find(({ lastChange }) => lastChange?.kind === "reserve");
		assert.isDefined(reserved);
		expect(reserved.lastChange?.started).toStrictEqual(reserved.inFlight.map((firing) => firing.id));
		expect(reserved.inFlight.map(({ transition, binding }) => [transition, binding])).toStrictEqual([
			["expire", { j: { id: "a", deadline: 1 }, t: 1 }],
			["tick", { t: 1 }],
			["close", { j: { id: "b", deadline: 1 }, i: "b" }],
		]);
		expect(reserved.marking).toStrictEqual({});
		for (const snapshot of disk.snapshots()) checkCommit(snapshot, ["b"]);
		expect(clock.now() - start).toBe(tickMs);
		expect(ends(disk.last(), "expired")).toStrictEqual(["a"]);
		expect(ends(disk.last(), "closed")).toStrictEqual(["b"]);
	});
});
