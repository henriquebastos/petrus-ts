import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { LiveMessage, LiveView, Recording, ViewFrame, ViewInFlight, ViewMarking, ViewNote } from "../src/index.ts";
import { applyLive, readLiveMessage } from "../src/index.ts";

/** Values that JSON keeps as they are. */
const token = fc.oneof(
	fc.integer({ min: 0, max: 2 }),
	fc.constantFrom("a", "b", null, true),
	fc.constantFrom<unknown>({ x: 1, y: [2, null] }, []),
);
/** JSON gives plain objects back, so the generated ones are plain too. */
const plain = { noNullPrototype: true };
const marking: fc.Arbitrary<ViewMarking> = fc.dictionary(
	fc.constantFrom("p", "q"),
	fc.array(token, { maxLength: 3 }),
	plain,
);
const inFlightList: fc.Arbitrary<readonly ViewInFlight[]> = fc.array(
	fc.record(
		{
			opId: fc.constantFrom("read/1", "read/2"),
			transition: fc.constant("read"),
			binding: fc.dictionary(fc.constantFrom("save", "turn"), token, plain),
		},
		plain,
	),
	{ maxLength: 2 },
);
/** The fields that a frame of an entry of the log has, whatever its kind. */
const entryFields = {
	label: fc.constantFrom("save:1", "read"),
	at: fc.nat({ max: 9 }),
	marking,
	enabled: fc.array(fc.record({ transition: fc.constant("read"), binding: fc.constant({}) }, plain), {
		maxLength: 2,
	}),
	inFlight: inFlightList,
};
/** A frame of an entry of the log. */
const frame: fc.Arbitrary<ViewFrame> = fc.oneof(
	fc.record({ kind: fc.constant<"ingress">("ingress"), binding: fc.constant({}), ...entryFields }, plain),
	fc.record(
		{
			kind: fc.constant<"occurrence">("occurrence"),
			binding: fc.dictionary(fc.constantFrom("save", "turn"), token, plain),
			...entryFields,
		},
		plain,
	),
	fc.record(
		{
			kind: fc.constant<"reserve">("reserve"),
			opId: fc.constantFrom("read/1", "read/2"),
			binding: fc.dictionary(fc.constantFrom("save", "turn"), token, plain),
			...entryFields,
		},
		plain,
	),
	fc.record(
		{
			kind: fc.constant<"complete">("complete"),
			opId: fc.constantFrom("read/1", "read/2"),
			variant: fc.constantFrom("ok", "nothing"),
			value: token,
			binding: fc.dictionary(fc.constantFrom("save", "turn"), token, plain),
			...entryFields,
		},
		plain,
	),
);
const initial: ViewFrame = {
	kind: "initial",
	label: "Initial marking",
	at: null,
	binding: {},
	marking: {},
	enabled: [],
	inFlight: [],
};

function recordingOf(
	frames: readonly ViewFrame[],
	committedMarking: ViewMarking,
	committedInFlight: readonly ViewInFlight[] = [],
): Recording {
	return {
		format: "petrus-recording-2",
		title: "Chat",
		source: "test",
		nodes: [{ id: "place:p", kind: "place", name: "p", detail: "P" }],
		arcs: [],
		frames: [initial, ...frames],
		committedMarking,
		committedInFlight,
	};
}

const note: fc.Arbitrary<ViewNote> = fc.record(
	{
		position: fc.nat({ max: 9 }),
		at: fc.nat({ max: 9 }),
		source: fc.constant("host"),
		text: fc.constantFrom("block 1 written", "closed"),
	},
	plain,
);

/** A run as a host sends it: a snapshot of the first frames, then the rest in pieces, each with its committed state. */
const run = fc
	.record({
		start: fc.array(frame, { maxLength: 3 }),
		pieces: fc.array(
			fc.record(
				{ frames: fc.array(frame, { maxLength: 3 }), committedMarking: marking, committedInFlight: inFlightList },
				plain,
			),
			{ maxLength: 4 },
		),
		committedMarking: marking,
		committedInFlight: inFlightList,
	})
	.map(({ start, pieces, committedMarking, committedInFlight }) => {
		const messages: LiveMessage[] = [
			{ type: "recording", instance: "i", recording: recordingOf(start, committedMarking, committedInFlight) },
		];
		let frames = start;
		for (const piece of pieces) {
			messages.push({ type: "frames", from: frames.length + 1, ...piece });
			frames = [...frames, ...piece.frames];
		}
		const final = pieces.at(-1);
		const lastMarking = final === undefined ? committedMarking : final.committedMarking;
		const lastInFlight = final === undefined ? committedInFlight : final.committedInFlight;
		return { messages, whole: recordingOf(frames, lastMarking, lastInFlight) };
	});

const following = { type: "following" } as const;
const nothing: LiveView = { instance: null, recording: null, notes: [], status: following };

function applied(messages: readonly LiveMessage[], from: LiveView = nothing): LiveView {
	return messages.reduce((view, message) => {
		const next = applyLive(view, message);
		if (next === "resync") throw new Error(`resync at ${JSON.stringify(message)}`);
		return next;
	}, from);
}

describe("applyLive", () => {
	test.prop([run])("a snapshot and the frames after it, in any pieces, give the recording of one snapshot", (sent) => {
		expect(applied(sent.messages)).toStrictEqual({
			instance: "i",
			recording: sent.whole,
			notes: [],
			status: following,
		});
	});

	test.prop([run, fc.integer({ min: -3, max: 3 }), fc.array(frame, { maxLength: 2 }), marking])(
		"frames from another position than the number of frames held are a resync, and frames from that number are not",
		(sent, offset, frames, committedMarking) => {
			const view = applied(sent.messages);
			const from = sent.whole.frames.length + offset;
			fc.pre(from >= 0);
			const next = applyLive(view, { type: "frames", from, frames, committedMarking, committedInFlight: [] });
			expect(next === "resync").toBe(offset !== 0);
		},
	);

	test("frames before a snapshot, and frames after a failure, are a resync", () => {
		const frames: LiveMessage = { type: "frames", from: 1, frames: [], committedMarking: {}, committedInFlight: [] };
		expect(applyLive(null, frames)).toBe("resync");
		const failed = applied([
			{ type: "recording", instance: "i", recording: recordingOf([], {}) },
			{ type: "failed", message: "Replay differs from the committed marking" },
		]);
		expect(failed.status).toStrictEqual({ type: "failed", message: "Replay differs from the committed marking" });
		expect(failed.recording).toStrictEqual(recordingOf([], {}));
		expect(applyLive(failed, frames)).toBe("resync");
	});

	test("a failure before any snapshot is held with no recording, and the next snapshot clears it", () => {
		const failed = applied([{ type: "failed", message: "the storage is away" }]);
		expect(failed).toStrictEqual({
			instance: null,
			recording: null,
			notes: [],
			status: { type: "failed", message: "the storage is away" },
		});
		const snapshot: LiveMessage = { type: "recording", instance: "i", recording: recordingOf([], {}) };
		expect(applied([snapshot], failed)).toStrictEqual({
			instance: "i",
			recording: recordingOf([], {}),
			notes: [],
			status: following,
		});
	});

	test("a starting before any snapshot is held with no recording, and frames after a starting are a resync", () => {
		const frames: LiveMessage = { type: "frames", from: 1, frames: [], committedMarking: {}, committedInFlight: [] };
		const starting = applied([{ type: "starting" }]);
		expect(starting).toStrictEqual({ instance: null, recording: null, notes: [], status: { type: "starting" } });
		expect(applyLive(starting, frames)).toBe("resync");
		const restarted = applied([
			{ type: "recording", instance: "i", recording: recordingOf([], {}) },
			{ type: "starting" },
		]);
		expect(applyLive(restarted, frames)).toBe("resync");
	});

	test.prop([
		run,
		fc.array(note, { maxLength: 3 }),
		fc.option(fc.constantFrom("the storage is away"), { nil: undefined }),
		fc.constantFrom("i", "j"),
		run,
	])(
		"a starting keeps the recording and the notes and ends a failure, and the recording after it gives the view of that recording alone",
		(sent, notes, failure, instance, later) => {
			const lines: LiveMessage[] = notes.map((line, seq) => ({ type: "note", seq, note: line }));
			const failed: LiveMessage[] = failure === undefined ? [] : [{ type: "failed", message: failure }];
			const held = applied([...sent.messages, ...lines, ...failed]);
			const starting = applied([{ type: "starting" }], held);
			expect(starting).toStrictEqual({ ...held, status: { type: "starting" } });
			const snapshot: LiveMessage = { type: "recording", instance, recording: later.whole };
			expect(applied([snapshot], starting)).toStrictEqual(applied([snapshot], held));
			expect(applied([{ type: "starting" }, snapshot])).toStrictEqual(applied([snapshot]));
		},
	);

	test.prop([fc.array(note, { maxLength: 5 }), fc.nat({ max: 5 }), run])(
		"notes sent again after a snapshot of the same instance do not repeat",
		(notes, replayed, sent) => {
			const lines: LiveMessage[] = notes.map((line, seq) => ({ type: "note", seq, note: line }));
			const view = applied([...sent.messages, ...lines]);
			expect(view.notes).toStrictEqual(notes);
			const again = applied([...sent.messages.slice(0, 1), ...lines.slice(0, replayed)], view);
			expect(again.notes).toStrictEqual(notes);
		},
	);

	test("a snapshot keeps the notes that came before any snapshot, as from a host that is starting", () => {
		const line: ViewNote = { position: 0, at: 2, source: "host", text: "chat" };
		const later: ViewNote = { position: 1, at: 3, source: "host", text: "block 1 written" };
		const view = applied([
			{ type: "starting" },
			{ type: "note", seq: 0, note: line },
			{ type: "recording", instance: "i", recording: recordingOf([], {}) },
			{ type: "note", seq: 1, note: later },
		]);
		expect(view).toStrictEqual({
			instance: "i",
			recording: recordingOf([], {}),
			notes: [line, later],
			status: following,
		});
	});

	test("a snapshot of another instance drops the notes", () => {
		const line: ViewNote = { position: 1, at: 2, source: "host", text: "closed" };
		const view = applied([
			{ type: "recording", instance: "i", recording: recordingOf([], {}) },
			{ type: "note", seq: 0, note: line },
		]);
		expect(applied([{ type: "recording", instance: "j", recording: recordingOf([], {}) }], view).notes).toStrictEqual(
			[],
		);
	});

	test("another note at a seq that is held starts the log again from there, as after a restart of the host", () => {
		const line = (text: string, at: number): ViewNote => ({ position: 1, at, source: "host", text });
		const first = applied([
			{ type: "recording", instance: "i", recording: recordingOf([], {}) },
			{ type: "note", seq: 0, note: line("chat", 1) },
			{ type: "note", seq: 1, note: line("block 1 written", 2) },
			{ type: "note", seq: 2, note: line("closed", 3) },
		]);
		const restarted = applied(
			[
				{ type: "recording", instance: "i", recording: recordingOf([], {}) },
				{ type: "note", seq: 0, note: line("chat", 9) },
			],
			first,
		);
		expect(restarted.notes).toStrictEqual([line("chat", 9)]);
	});

	test("a note past the next seq is a resync", () => {
		const line: ViewNote = { position: 1, at: 2, source: "host", text: "closed" };
		expect(applyLive(null, { type: "note", seq: 1, note: line })).toBe("resync");
		expect(applyLive(null, { type: "note", seq: 0, note: line })).toStrictEqual({
			instance: null,
			recording: null,
			notes: [line],
			status: following,
		});
	});
});

describe("readLiveMessage", () => {
	const snapshot: fc.Arbitrary<LiveMessage> = fc
		.tuple(fc.array(frame, { maxLength: 3 }), marking)
		.map(([frames, committedMarking]) => ({
			type: "recording",
			instance: "i",
			recording: recordingOf(frames, committedMarking),
		}));
	const anyMessage: fc.Arbitrary<LiveMessage> = fc.oneof(
		snapshot,
		fc.record(
			{
				type: fc.constant<"frames">("frames"),
				from: fc.nat({ max: 4 }),
				frames: fc.array(frame, { maxLength: 2 }),
				committedMarking: marking,
				committedInFlight: inFlightList,
			},
			plain,
		),
		fc.record({ type: fc.constant<"note">("note"), seq: fc.nat({ max: 3 }), note }, plain),
		fc.record({ type: fc.constant<"starting">("starting") }, plain),
		fc.record({ type: fc.constant<"failed">("failed"), message: fc.string() }, plain),
	);

	test.prop([fc.array(anyMessage, { maxLength: 8 })])(
		"reads every message that applyLive accepts, after a trip through JSON",
		(messages) => {
			let view: LiveView | null = null;
			for (const message of messages) {
				const next = applyLive(view, message);
				if (next !== "resync") {
					view = next;
					expect(readLiveMessage(JSON.parse(JSON.stringify(message)))).toStrictEqual(message);
				}
			}
		},
	);

	test.each([
		["no type", { instance: "i" }],
		["an unknown type", { type: "reset" }],
		[
			"a recording with no frame",
			{ type: "recording", instance: "i", recording: { ...recordingOf([], {}), frames: [] } },
		],
		[
			"frames from a negative position",
			{ type: "frames", from: -1, frames: [], committedMarking: {}, committedInFlight: [] },
		],
		["a note with no text", { type: "note", seq: 0, note: { position: 0, at: 0, source: "host" } }],
		["a failure with no message", { type: "failed" }],
		[
			"a note with a field that a note does not have",
			{ type: "note", seq: 0, note: { position: 0, at: 0, source: "host", text: "t", colour: "red" } },
		],
	])("refuses %s", (_case, value) => {
		expect(() => readLiveMessage(value)).toThrow("The live message has an invalid format");
	});
});
