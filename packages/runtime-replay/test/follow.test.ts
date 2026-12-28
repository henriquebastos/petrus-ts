import { describe, expect, test } from "vitest";
import type { ColourSet, Net, Place, PlainTransition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { LiveMessage } from "@petrus/net-view-model";
import { applyLive, emptyLiveView, readLiveMessage } from "@petrus/net-view-model";
import type { NetInstanceSnapshot } from "@petrus/runtime";
import { followInstance } from "../src/index.ts";

const text: ColourSet = { name: "Text", contains: (v) => typeof v === "string" };
const todo: Place = { id: placeId("todo"), colourSet: text };
const done: Place = { id: placeId("done"), colourSet: text };
const work: PlainTransition<"i"> = {
	id: transitionId("work"),
	variables: { i: text },
	guard: () => true,
	inputs: [{ place: todo, variables: ["i"] }],
	outputs: [{ place: done, expression: ({ i }) => [i] }],
};
const net: Net = { places: [todo, done], transitions: [work] };

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

function makeSnapshot(seq: number, label: string): NetInstanceSnapshot {
	return {
		net: "demo",
		graphVersion: "v1",
		initialized: true,
		marking: { [done.id]: [label] },
		enabled: { kind: "ok", elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: seq, paused: false },
		lastChange: {
			kind: "external",
			at: seq * 10,
			started: [`ev/${String(seq)}`],
			completed: [
				{
					id: `ev/${String(seq)}`,
					transition: transitionId("ev"),
					binding: {},
					startedAt: seq * 10,
					completedAt: seq * 10,
					inputs: [],
					tests: [],
					variant: "ok",
					value: label,
					outputs: [{ arcId: "output:ev:ok:0", place: done.id, tokens: [label] }],
				},
			],
		},
	};
}

describe("followInstance", () => {
	test("retries a malformed page from the last displayed sequence", () =>
		checkPageRetry({
			...makeSnapshot(17, "third"),
			lastChange: { kind: "complete", at: 170, started: [], completed: [] },
		}));
	const tested: NetInstanceSnapshot = {
		...makeSnapshot(17, "third"),
		activeFirings: {
			"work/17": {
				id: "work/17",
				transition: work.id,
				binding: { i: "third" },
				startedAt: 170,
				inputs: [{ arcId: "input:work:0", place: todo.id, tokens: ["third"] }],
				tests: [{ arcId: "read:work:0", kind: "read", place: done.id, tokens: [] }],
				coordinatorTaskId: 1,
			},
		},
		lastChange: { kind: "reserve", at: 170, started: ["work/17"], completed: [] },
	};
	test("a reservation with an extra test arc does not advance the page", () => checkPageRetry(tested));
	test("a reservation missing a bound read token does not advance the page", () =>
		checkPageRetry(tested, {
			...net,
			transitions: [{ ...work, reads: [{ place: done, variables: ["i"] }] }],
		}));
	test("a frame that cannot be cloned for a subscriber does not advance the page", () =>
		checkPageRetry({ ...makeSnapshot(17, "third"), marking: { [done.id]: [new Proxy({ order: "third" }, {})] } }));
	async function checkPageRetry(bad: NetInstanceSnapshot, authored: Net = net): Promise<void> {
		const cursors: (number | undefined)[] = [];
		const first = { seq: 4, snapshot: makeSnapshot(4, "first") };
		const second = { seq: 9, snapshot: makeSnapshot(9, "second") };
		const third = makeSnapshot(17, "third");
		let latest = bad;
		const emitted: LiveMessage[] = [];
		const follower = followInstance({
			net: authored,
			instance: "orders",
			title: "Orders",
			source: "test",
			read: () => Promise.reject(new Error("expected a paged read")),
			readSince: (after) => {
				cursors.push(after);
				if (after === undefined) return Promise.resolve([first]);
				return Promise.resolve(after === 4 ? [second, { seq: 17, snapshot: latest }] : []);
			},
			subscribe: () => () => undefined,
			emit: (message) => emitted.push(message),
			report: () => undefined,
		});
		try {
			await flush();
			expect(emitted.map(({ type }) => type)).toStrictEqual(["recording", "failed"]);
			latest = third;
			follower.refresh();
			await flush();
			expect(cursors).toStrictEqual([undefined, 4, 4, 17]);
			expect(emitted.at(-1)).toMatchObject({
				type: "recording",
				recording: { frames: [{ seq: 4 }, { seq: 9 }, { seq: 17 }] },
			});
		} finally {
			follower.stop();
		}
	}

	test("emits incremental frames, bounds live window with resync recording, and recovers after read failures", async () => {
		let currentSeq = 1;
		let failNext = false;
		let wakeFn: (() => void) | undefined;
		const emitted: LiveMessage[] = [];
		const reported: unknown[] = [];

		const follower = followInstance({
			net,
			instance: "inst-1",
			title: "Demo",
			source: "test",
			graphVersion: "v1",
			maxFrames: 3,
			read: () => {
				if (failNext) {
					failNext = false;
					return Promise.reject(new Error("transient read error"));
				}
				return Promise.resolve({
					snapshot: makeSnapshot(currentSeq, `item-${String(currentSeq)}`),
					seq: currentSeq,
				});
			},
			subscribe: (wake) => {
				wakeFn = wake;
				return () => {
					wakeFn = undefined;
				};
			},
			emit: (msg) => emitted.push(readLiveMessage(JSON.parse(JSON.stringify(msg)))),
			report: (err) => reported.push(err),
		});

		const trigger = async (): Promise<void> => {
			wakeFn?.();
			await flush();
		};
		await flush();
		expect(emitted.at(-1)?.type).toBe("recording");

		const countAfterFirst = emitted.length;
		await trigger();
		expect(emitted.length).toBe(countAfterFirst);

		failNext = true;
		await trigger();
		expect(reported).toHaveLength(1);
		expect(emitted.at(-1)).toStrictEqual({ type: "failed", message: "transient read error" });

		currentSeq = 2;
		await trigger();
		expect(emitted.at(-1)?.type).toBe("recording");

		currentSeq = 3;
		await trigger();
		currentSeq = 4;
		await trigger();
		assertTrimmedSnapshot(follower.snapshot());
		follower.stop();
	});
});

function assertTrimmedSnapshot(latest: LiveMessage): void {
	expect(latest.type).toBe("recording");
	if (latest.type !== "recording") return;
	expect(latest.recording.frames).toHaveLength(3);
	expect(latest.recording.frames.map((frame) => frame.seq)).toStrictEqual([2, 3, 4]);
	const applied = applyLive(emptyLiveView, latest);
	expect(applied).not.toBe("resync");
	if (applied !== "resync") {
		expect(applied.recording?.frames).toHaveLength(3);
	}
}

test("a one-frame live window advances without inventing a persisted sequence", async () => {
	const emitted: LiveMessage[] = [];
	let snapshot = makeSnapshot(1, "first");
	let exact: { readonly seq?: number } = {};
	const follower = followInstance({
		net,
		instance: "chat",
		title: "chat",
		source: "test",
		maxFrames: 1,
		read: () => Promise.resolve({ snapshot, ...exact }),
		subscribe: () => () => undefined,
		emit: (msg) => emitted.push(readLiveMessage(JSON.parse(JSON.stringify(msg)))),
		report: () => undefined,
	});
	try {
		await flush();
		follower.refresh();
		await flush();
		snapshot = makeSnapshot(2, "second");
		exact = { seq: 13 };
		follower.refresh();
		await flush();
		snapshot = makeSnapshot(3, "third");
		exact = {};
		follower.refresh();
		await flush();
		expect(emitted).toHaveLength(3);
		for (const [index, message] of emitted.entries()) {
			if (message.type !== "recording") throw new Error("expected full window");
			expect(message.recording.frames).toHaveLength(1);
			const [frame] = message.recording.frames;
			if (frame === undefined) throw new Error("expected a frame");
			expect(frame.livePosition).toBe(index + 1);
			expect(frame.seq).toBe(index === 1 ? 13 : undefined);
		}
	} finally {
		follower.stop();
	}
});

test("losing and recovering a sequence never duplicates the same source firing", async () => {
	const emitted: LiveMessage[] = [];
	let exact: { seq?: number } = { seq: 13 };
	const follower = followInstance({
		net,
		instance: "orders",
		title: "Orders",
		source: "test",
		read: () => Promise.resolve({ snapshot: makeSnapshot(1, "first"), ...exact }),
		subscribe: () => () => undefined,
		emit: (message) => emitted.push(message),
		report: () => undefined,
	});
	try {
		await flush();
		for (const revision of [{}, { seq: 13 }, {}, { seq: 13 }]) {
			exact = revision;
			follower.refresh();
			await flush();
		}
		expect(emitted.map((m) => m.type)).toStrictEqual(["recording"]);
		exact = { seq: 16 };
		follower.refresh();
		await flush();
		expect(emitted.at(-1)).toMatchObject({ type: "frames", frames: [{ seq: 16, livePosition: 2 }] });
	} finally {
		follower.stop();
	}
});

test("recovering the exact sequence replaces the live tail without appending it", async () => {
	let revision: { seq?: number } = {};
	const messages: LiveMessage[] = [];
	const follower = followInstance({
		net,
		instance: "mixed",
		title: "Mixed",
		source: "test",
		read: () => Promise.resolve({ snapshot: makeSnapshot(2, "pay"), ...revision }),
		subscribe: () => () => undefined,
		emit: (message) => messages.push(message),
		report: () => undefined,
	});
	try {
		await flush();
		revision = { seq: 13 };
		follower.refresh();
		await flush();
		expect(messages.map((m) => m.type)).toStrictEqual(["recording", "recording"]);
		const exact = messages.at(-1);
		expect(exact).toMatchObject({ recording: { frames: [{ livePosition: 1, seq: 13 }] } });
		expect(follower.snapshot()).toStrictEqual(exact);
		revision = {};
		follower.refresh();
		await flush();
		expect(messages).toHaveLength(2);
		expect(follower.snapshot()).toStrictEqual(exact);
	} finally {
		follower.stop();
	}
});
