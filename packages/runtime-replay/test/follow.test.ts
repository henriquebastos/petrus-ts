import type { Marking, Net, Place, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { LiveMessage, LiveView } from "@petrus/net-view-model";
import { applyLive } from "@petrus/net-view-model";
import type { LogEntry, NetInstanceState } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { Follower } from "../src/index.ts";
import { followLog, replay, replayEntry } from "../src/index.ts";

const item = { name: "Item", contains: (token: unknown): boolean => typeof token === "string" };
const todo: Place = { id: placeId("todo"), colourSet: item };
const done: Place = { id: placeId("done"), colourSet: item };
const work: Transition<"i"> = {
	id: transitionId("work"),
	variables: { i: item },
	guard: () => true,
	inputs: [{ place: todo, variables: ["i"] }],
	outputs: [{ place: done, expression: ({ i }) => [i] }],
};
const net: Net = { places: [todo, done], transitions: [work] };

function ingress(requestId: string, tokens: readonly string[]): LogEntry {
	return { kind: "ingress", requestId, tokens: { [todo.id]: tokens }, at: 0 };
}

function worked(token: string): LogEntry {
	return { kind: "occurrence", transition: work.id, binding: { i: token }, at: 1 };
}

/** The state after a log, as the runtime would have committed it. */
function committed(log: readonly LogEntry[]): NetInstanceState {
	const marking = log.reduce<Marking>(
		(before, entry, index) => replayEntry(net, before, entry, [], index).marking,
		{},
	);
	return { marking, log };
}

/** Lets the promises that are settled run their continuations. No test here arms a timer. */
async function flush(): Promise<void> {
	for (let turn = 0; turn < 50; turn += 1) {
		await Promise.resolve();
	}
}

/**
 * A host with one net instance. `commit` sets the committed state and wakes the subscribers from inside the commit,
 * where a read is forbidden: `readsInsideCommit` counts the reads that started there.
 */
function fakeHost(first: NetInstanceState = committed([])): {
	readonly follower: Follower;
	readonly commit: (state: NetInstanceState) => void;
	/** The next read waits until the function it returns is called. */
	readonly holdRead: () => () => void;
	/** The next read rejects with this error. */
	readonly failRead: (error: Error) => void;
	readonly emitted: LiveMessage[];
	readonly reported: unknown[];
	readonly reads: () => number;
	readonly readsInsideCommit: () => number;
	readonly subscribers: () => number;
} {
	let state = first;
	let insideCommit = false;
	let reads = 0;
	let readsInsideCommit = 0;
	let hold: Promise<void> | undefined;
	let failure: Error | undefined;
	const wakes = new Set<() => void>();
	const emitted: LiveMessage[] = [];
	const reported: unknown[] = [];
	const read = async (): Promise<NetInstanceState> => {
		reads += 1;
		readsInsideCommit += insideCommit ? 1 : 0;
		const read = state;
		const [held, rejected] = [hold, failure];
		hold = undefined;
		failure = undefined;
		await held;
		if (rejected !== undefined) throw rejected;
		return read;
	};
	const follower = followLog({
		net,
		instance: "instance",
		title: "Work",
		source: "test",
		read,
		subscribe: (wake) => {
			wakes.add(wake);
			return () => wakes.delete(wake);
		},
		emit: (message) => emitted.push(message),
		report: (error) => reported.push(error),
	});
	return {
		follower,
		commit: (next) => {
			state = next;
			insideCommit = true;
			for (const wake of wakes) wake();
			insideCommit = false;
		},
		holdRead: () => {
			const gate = Promise.withResolvers<undefined>();
			hold = gate.promise.then(() => undefined);
			return () => {
				gate.resolve(undefined);
			};
		},
		failRead: (error) => {
			failure = error;
		},
		emitted,
		reported,
		reads: () => reads,
		readsInsideCommit: () => readsInsideCommit,
		subscribers: () => wakes.size,
	};
}

function recordingOf(log: readonly LogEntry[]): LiveMessage {
	const state = committed(log);
	return {
		type: "recording",
		instance: "instance",
		recording: {
			format: "petrus-recording-2",
			title: "Work",
			source: "test",
			nodes: [
				{ id: "place:todo", kind: "place", name: "todo", detail: "Item" },
				{ id: "place:done", kind: "place", name: "done", detail: "Item" },
				{ id: "transition:work", kind: "transition", name: "work", detail: "i" },
			],
			arcs: [
				{ id: "work:input:0", source: "place:todo", target: "transition:work", label: "i" },
				{ id: "work:output:0", source: "transition:work", target: "place:done", label: "expression" },
			],
			frames: replay(net, log),
			committedMarking: state.marking,
			committedInFlight: [],
		},
	};
}

const log = [ingress("first", ["a", "b"]), worked("a"), worked("b")];

describe("replayEntry", () => {
	test("replay is the fold of replayEntry over the log, after the frame of the empty instance", () => {
		let marking: Marking = {};
		const frames = log.map((entry, index) => {
			const next = replayEntry(net, marking, entry, [], index);
			marking = next.marking;
			return next.frame;
		});
		expect(replay(net, log).slice(1)).toStrictEqual(frames);
		expect(marking).toStrictEqual({ [done.id]: ["a", "b"] });
		expect(() => replayEntry(net, {}, worked("a"), [], 0)).toThrow("Cannot replay work");
	});
});

describe("followLog", () => {
	test("a display that comes before the first read gets the empty instance, and the first read emits the frames of the log so far", async () => {
		const host = fakeHost(committed(log.slice(0, 2)));
		expect(host.follower.snapshot()).toStrictEqual(recordingOf([]));
		expect(host.reads()).toBe(0);
		await flush();
		expect(host.emitted).toStrictEqual([
			{
				type: "frames",
				from: 1,
				frames: replay(net, log.slice(0, 2)).slice(1),
				committedMarking: { [todo.id]: ["b"], [done.id]: ["a"] },
				committedInFlight: [],
			},
		]);
		expect(host.follower.snapshot()).toStrictEqual(recordingOf(log.slice(0, 2)));
		expect(host.reported).toStrictEqual([]);
	});

	test("a wake reads nothing itself: the read runs after it has returned, one at a time, and wakes during a read give one more read", async () => {
		const host = fakeHost();
		await flush();
		expect(host.reads()).toBe(1);
		const release = host.holdRead();
		host.commit(committed(log.slice(0, 1)));
		expect(host.reads()).toBe(1);
		await flush();
		expect(host.reads()).toBe(2);
		host.commit(committed(log.slice(0, 2)));
		host.commit(committed(log));
		host.commit(committed(log));
		await flush();
		expect(host.reads()).toBe(2);
		release();
		await flush();
		expect(host.reads()).toBe(3);
		expect(host.readsInsideCommit()).toBe(0);
		// The read that was held saw one entry, and the one more read saw the other two.
		expect(
			host.emitted.map((message) => (message.type === "frames" ? [message.from, message.frames.length] : message)),
		).toStrictEqual([
			[1, 1],
			[2, 2],
		]);
		expect(host.follower.snapshot()).toStrictEqual(recordingOf(log));
	});

	test("a read whose log is as long as the one already seen emits nothing, and a longer log emits only its new frames", async () => {
		const host = fakeHost(committed(log.slice(0, 2)));
		await flush();
		host.commit(committed(log.slice(0, 2)));
		await flush();
		expect(host.reads()).toBe(2);
		expect(host.emitted).toHaveLength(1);
		host.commit(committed(log));
		await flush();
		expect(host.emitted.slice(1)).toStrictEqual([
			{
				type: "frames",
				from: 3,
				frames: replay(net, log).slice(3),
				committedMarking: { [done.id]: ["a", "b"] },
				committedInFlight: [],
			},
		]);
	});

	test("a committed marking with the same tokens in another order, or with no entry for an empty place, agrees with the replay", async () => {
		const host = fakeHost({ marking: { [done.id]: ["b", "a"] }, log });
		await flush();
		expect(host.reported).toStrictEqual([]);
		expect(host.emitted.map(({ type }) => type)).toStrictEqual(["frames"]);
	});

	test("a replayed marking that differs from the committed one emits failed once, reports it, and emits no frames; the next read that agrees emits a whole recording", async () => {
		const host = fakeHost(committed(log.slice(0, 1)));
		await flush();
		const differs = new Error("Replay differs from the committed marking");
		host.commit({ marking: { [todo.id]: ["b"], [done.id]: ["a", "a"] }, log: log.slice(0, 2) });
		await flush();
		host.commit({ marking: { [todo.id]: ["b"], [done.id]: ["a", "a"] }, log: log.slice(0, 2) });
		await flush();
		expect(host.emitted.slice(1)).toStrictEqual([{ type: "failed", message: differs.message }]);
		expect(host.reported).toStrictEqual([differs]);
		expect(host.follower.snapshot()).toStrictEqual({ type: "failed", message: differs.message });
		host.commit(committed(log));
		await flush();
		expect(host.emitted.slice(2)).toStrictEqual([recordingOf(log)]);
		expect(host.follower.snapshot()).toStrictEqual(recordingOf(log));
		expect(host.reported).toHaveLength(1);
	});

	test.each([
		["another entry in the place of one of that read", [...log.slice(0, 1), ingress("second", ["c"]), worked("a")]],
		["other entries after the ones that agreed", log],
		["fewer entries than that read", log.slice(0, 1)],
	])(
		"after a read that disagrees, a later read that agrees emits a whole recording whose frames are the replay of the log as it then is: %s",
		async (_case, later) => {
			const host = fakeHost(committed(log.slice(0, 1)));
			await flush();
			// A read that is not to be trusted: its marking is not the one of its log, and no later log has its second entry.
			host.commit({ marking: {}, log: [...log.slice(0, 1), ingress("other", ["c"])] });
			await flush();
			expect(host.emitted.slice(1)).toStrictEqual([
				{ type: "failed", message: "Replay differs from the committed marking" },
			]);
			host.commit(committed(later));
			await flush();
			expect(host.emitted.slice(2)).toStrictEqual([recordingOf(later)]);
			expect(host.follower.snapshot()).toStrictEqual(recordingOf(later));
		},
	);

	test.each([
		[
			"a read that rejects",
			(host: ReturnType<typeof fakeHost>): void => {
				host.failRead(new Error("the storage is away"));
				host.commit(committed(log.slice(0, 1)));
			},
			"the storage is away",
		],
		[
			"a log that cannot be replayed",
			(host: ReturnType<typeof fakeHost>): void => {
				host.commit({ marking: {}, log: [...log.slice(0, 1), worked("c")] });
			},
			"Cannot replay work: ",
		],
		[
			"a log that is shorter than the part already replayed",
			(host: ReturnType<typeof fakeHost>): void => {
				host.commit(committed([]));
			},
			"The log is shorter than the part already replayed",
		],
	])(
		"%s emits failed once and reports it, and the next read that agrees emits a whole recording",
		async (_case, breakIt, message) => {
			const host = fakeHost(committed(log.slice(0, 1)));
			await flush();
			breakIt(host);
			await flush();
			breakIt(host);
			await flush();
			const failure = host.emitted[1];
			expect(host.emitted.slice(1)).toHaveLength(1);
			expect(failure?.type === "failed" && failure.message.startsWith(message)).toBe(true);
			expect(host.reported.map((error) => String(error).startsWith(`Error: ${message}`))).toStrictEqual([true]);
			expect(host.follower.snapshot()).toStrictEqual(failure);
			host.commit(committed(log));
			await flush();
			expect(host.emitted.slice(2)).toStrictEqual([recordingOf(log)]);
		},
	);

	test("the messages of a follower, applied in order after a snapshot taken at any time, give the recording of the log", async () => {
		const host = fakeHost();
		const snapshots = [host.follower.snapshot()];
		for (let length = 1; length <= log.length; length += 1) {
			host.commit(committed(log.slice(0, length)));
			await flush();
			snapshots.push(host.follower.snapshot());
		}
		expect(host.emitted).toHaveLength(log.length);
		for (const [taken, snapshot] of snapshots.entries()) {
			const view = [snapshot, ...host.emitted.slice(taken)].reduce<LiveView | "resync" | null>(
				(held, message) => (held === "resync" ? held : applyLive(held, message)),
				null,
			);
			expect(view).toStrictEqual(applyLive(null, recordingOf(log)));
		}
	});

	test("a throw of the host's emit or report does not end the following", async () => {
		const emitted: LiveMessage[] = [];
		let state = committed(log.slice(0, 1));
		let wake = (): void => undefined;
		followLog({
			net,
			instance: "instance",
			title: "Work",
			source: "test",
			read: () => Promise.resolve(state),
			subscribe: (woken) => {
				wake = woken;
				return () => undefined;
			},
			emit: (message) => {
				emitted.push(message);
				throw new Error("a display broke");
			},
			report: () => {
				throw new Error("the log broke");
			},
		});
		await flush();
		state = { marking: {}, log };
		wake();
		await flush();
		state = committed(log);
		wake();
		await flush();
		expect(emitted.map(({ type }) => type)).toStrictEqual(["frames", "failed", "recording"]);
	});

	test("stop ends the subscription, and a read that runs then emits nothing", async () => {
		const host = fakeHost();
		await flush();
		const release = host.holdRead();
		host.commit(committed(log));
		await flush();
		host.follower.stop();
		expect(host.subscribers()).toBe(0);
		release();
		await flush();
		expect(host.emitted).toStrictEqual([]);
		expect(host.reported).toStrictEqual([]);
	});

	test("one read of a log of 130,000 entries emits a frame for each, and no failure", async () => {
		// More entries than a function call takes arguments. An ingress with no token is the cheapest entry to replay.
		const entries = Array.from(
			{ length: 130_000 },
			(_, index): LogEntry => ({ kind: "ingress", requestId: `request ${String(index)}`, tokens: {}, at: 0 }),
		);
		const host = fakeHost({ marking: {}, log: entries });
		await flush();
		expect(host.reported).toStrictEqual([]);
		expect(
			host.emitted.map((message) =>
				message.type === "frames" ? [message.type, message.from, message.frames.length] : [message.type],
			),
		).toStrictEqual([["frames", 1, 130_000]]);
		const last = host.follower.snapshot();
		expect(last.type === "recording" ? last.recording.frames.length : last.type).toBe(130_001);
	});

	test("a read that rejects after stop emits no failure and reports nothing", async () => {
		const host = fakeHost();
		await flush();
		const release = host.holdRead();
		host.failRead(new Error("The session is closed"));
		host.commit(committed(log));
		await flush();
		host.follower.stop();
		release();
		await flush();
		expect(host.reads()).toBe(2);
		expect(host.emitted).toStrictEqual([]);
		expect(host.reported).toStrictEqual([]);
	});

	test("replays handler reserve and complete entries incrementally across followLog reads", async () => {
		const failed: Place = { id: placeId("failed"), colourSet: item };
		const handlerNet: Net = {
			places: [todo, done, failed],
			transitions: [],
			handlers: [
				{
					id: transitionId("review"),
					variables: { i: item },
					guard: () => true,
					inputs: [{ place: todo, variables: ["i"] }],
					variants: {
						ok: { value: item, outputs: [{ place: done, expression: ({ i }) => (i === undefined ? [] : [i]) }] },
						err: { value: item, outputs: [{ place: failed, expression: (_b, value) => [value] }] },
					},
				},
			],
		};
		const handlerLog: readonly LogEntry[] = [
			ingress("r1", ["pr-1"]),
			{ kind: "reserve", opId: "review/1", transition: transitionId("review"), binding: { i: "pr-1" }, at: 1 },
			{
				kind: "complete",
				opId: "review/1",
				transition: transitionId("review"),
				variant: "err",
				value: "lint",
				at: 2,
			},
		];
		let state: NetInstanceState = { marking: {}, log: handlerLog.slice(0, 2) };
		let wake = (): void => undefined;
		const emitted: LiveMessage[] = [];
		const reported: unknown[] = [];
		const follower = followLog({
			net: handlerNet,
			instance: "h1",
			title: "Review",
			source: "test",
			read: () => Promise.resolve(state),
			subscribe: (w) => {
				wake = w;
				return () => undefined;
			},
			emit: (message) => emitted.push(message),
			report: (error) => reported.push(error),
		});
		await flush();
		expect(reported).toStrictEqual([]);
		expect(emitted).toHaveLength(1);
		const firstSnap = follower.snapshot();
		expect(firstSnap.type === "recording" ? firstSnap.recording.committedInFlight : []).toStrictEqual([
			{ opId: "review/1", transition: "review", binding: { i: "pr-1" } },
		]);
		state = { marking: { [failed.id]: ["lint"] }, log: handlerLog };
		wake();
		await flush();
		expect(reported).toStrictEqual([]);
		expect(emitted).toHaveLength(2);
		const finalSnap = follower.snapshot();
		expect(finalSnap.type === "recording" ? finalSnap.recording.committedInFlight : null).toStrictEqual([]);
		expect(finalSnap.type === "recording" ? finalSnap.recording.frames.at(-1) : null).toMatchObject({
			kind: "complete",
			label: "review",
			opId: "review/1",
			variant: "err",
			value: "lint",
			binding: { i: "pr-1" },
			inFlight: [],
			marking: { failed: ["lint"] },
		});
		follower.stop();

		// Reusing an already-completed opId at a later log index must fail replay.
		expect(() =>
			replay(handlerNet, [
				ingress("r1", ["pr-1", "pr-2"]),
				{ kind: "reserve", opId: "review/1", transition: transitionId("review"), binding: { i: "pr-1" }, at: 1 },
				{
					kind: "complete",
					opId: "review/1",
					transition: transitionId("review"),
					variant: "ok",
					value: "ok",
					at: 2,
				},
				{ kind: "reserve", opId: "review/1", transition: transitionId("review"), binding: { i: "pr-2" }, at: 3 },
			]),
		).toThrow("Unexpected operation id review/1 at log index 3 (expected review/3)");
	});
});
