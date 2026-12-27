import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { readLiveMessage, readRecording } from "../src/index.ts";

const plain = { noNullPrototype: true };
const time = fc.nat({ max: 9 });
const noTime = fc.constant(null);
const emptyBinding = fc.constant({});
const filledBinding = fc.dictionary(fc.constantFrom("x", "y"), fc.integer({ min: 0, max: 2 }), {
	...plain,
	minKeys: 1,
});
const anyBinding = fc.oneof(emptyBinding, filledBinding);

function frameOf(
	kind: "initial" | "external" | "reserve" | "complete" | "budget",
	at: fc.Arbitrary<number | null>,
	binding: fc.Arbitrary<Readonly<Record<string, unknown>>>,
): fc.Arbitrary<unknown> {
	const base = {
		kind: fc.constant(kind),
		label: fc.constantFrom("Initial marking", "arrive", "read"),
		at,
		binding,
		marking: fc.constantFrom({}, { p: [1, 1] }),
		enabled: fc.constantFrom([], [{ transition: "read", binding: { x: 1 } }]),
		inFlight: fc.constantFrom([], [{ opId: "read/1", transition: "read", binding: { x: 1 } }]),
	};
	if (kind === "reserve") {
		return fc.record({ ...base, opId: fc.constant("read/1") }, plain);
	}
	if (kind === "complete") {
		return fc.record(
			{ ...base, opId: fc.constant("read/1"), variant: fc.constant("ok"), value: fc.constantFrom(null, "done", 1) },
			plain,
		);
	}
	return fc.record(base, plain);
}

const initial = {
	kind: "initial",
	label: "Initial marking",
	at: null,
	binding: {},
	marking: {},
	enabled: [],
	inFlight: [],
};

function holdersOf(frame: unknown): {
	readonly recording: unknown;
	readonly snapshot: unknown;
	readonly frames: unknown;
} {
	const recording = {
		format: "petrus-recording-2",
		title: "Chat",
		source: "test",
		nodes: [],
		arcs: [],
		frames: [initial, frame],
		committedMarking: {},
		committedInFlight: [],
	};
	return {
		recording,
		snapshot: { type: "recording", instance: "i", recording },
		frames: { type: "frames", from: 1, frames: [frame], committedMarking: {}, committedInFlight: [] },
	};
}

describe("a frame whose time and binding are those of its kind is read, in a recording and in a live message", () => {
	const read: readonly (readonly [string, fc.Arbitrary<unknown>])[] = [
		["an initial frame with no time and an empty binding", frameOf("initial", noTime, emptyBinding)],
		["an initial frame with a time and an empty binding", frameOf("initial", time, emptyBinding)],
		["an external frame with a time and any binding", frameOf("external", time, anyBinding)],
		["a reserve with a time and any binding", frameOf("reserve", time, anyBinding)],
		["a complete with a time and any binding", frameOf("complete", time, anyBinding)],
		["a budget frame with a time and an empty binding", frameOf("budget", time, emptyBinding)],
	];
	for (const [name, frame] of read) {
		test.prop([frame])(name, (given) => {
			const { recording, snapshot, frames } = holdersOf(given);
			expect(readRecording(recording)).toStrictEqual(recording);
			expect(readLiveMessage(snapshot)).toStrictEqual(snapshot);
			expect(readLiveMessage(frames)).toStrictEqual(frames);
		});
	}
});

describe("a frame whose time or binding is not that of its kind is refused, in a recording and in a live message", () => {
	const refused: readonly (readonly [string, fc.Arbitrary<unknown>])[] = [
		["an initial frame with a value in its binding", frameOf("initial", noTime, filledBinding)],
		["an external frame with no time", frameOf("external", noTime, anyBinding)],
		["a reserve with no time", frameOf("reserve", noTime, anyBinding)],
		["a complete with no time", frameOf("complete", noTime, anyBinding)],
		["a budget frame with no time", frameOf("budget", noTime, emptyBinding)],
		["a budget frame with a value in its binding", frameOf("budget", time, filledBinding)],
	];
	for (const [name, frame] of refused) {
		test.prop([frame])(name, (given) => {
			const { recording, snapshot, frames } = holdersOf(given);
			expect(() => readRecording(recording)).toThrow(TypeError);
			expect(() => readLiveMessage(snapshot)).toThrow(TypeError);
			expect(() => readLiveMessage(frames)).toThrow(TypeError);
		});
	}
});
