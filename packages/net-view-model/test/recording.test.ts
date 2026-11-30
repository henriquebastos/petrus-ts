import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { readLiveMessage, readRecording } from "../src/index.ts";

/** JSON gives plain objects back, so the generated ones are plain too. */
const plain = { noNullPrototype: true };
const time = fc.nat({ max: 9 });
const noTime = fc.constant(null);
const emptyBinding = fc.constant({});
const filledBinding = fc.dictionary(fc.constantFrom("x", "y"), fc.integer({ min: 0, max: 2 }), {
	...plain,
	minKeys: 1,
});
const anyBinding = fc.oneof(emptyBinding, filledBinding);

/** A frame as untrusted data: the readers must decide by its kind whether its time and its binding may be so. */
function frameOf(
	kind: "initial" | "ingress" | "occurrence",
	at: fc.Arbitrary<number | null>,
	binding: fc.Arbitrary<Readonly<Record<string, unknown>>>,
): fc.Arbitrary<unknown> {
	return fc.record(
		{
			kind: fc.constant(kind),
			label: fc.constantFrom("Initial marking", "save:1", "read"),
			at,
			binding,
			marking: fc.constantFrom({}, { p: [1, 1] }),
			enabled: fc.constantFrom([], [{ transition: "read", binding: { x: 1 } }]),
		},
		plain,
	);
}

const initial = { kind: "initial", label: "Initial marking", at: null, binding: {}, marking: {}, enabled: [] };

/** The three places where a reader meets a frame: a recording, a snapshot of a feed, and the frames after it. */
function holdersOf(frame: unknown): {
	readonly recording: unknown;
	readonly snapshot: unknown;
	readonly frames: unknown;
} {
	const recording = {
		format: "petrus-recording-1",
		title: "Chat",
		source: "test",
		nodes: [],
		arcs: [],
		frames: [initial, frame],
		committedMarking: {},
	};
	return {
		recording,
		snapshot: { type: "recording", instance: "i", recording },
		frames: { type: "frames", from: 1, frames: [frame], committedMarking: {} },
	};
}

describe("a frame whose time and binding are those of its kind is read, in a recording and in a live message", () => {
	const read: readonly (readonly [string, fc.Arbitrary<unknown>])[] = [
		["an initial frame with no time and an empty binding", frameOf("initial", noTime, emptyBinding)],
		["an ingress with a time and an empty binding", frameOf("ingress", time, emptyBinding)],
		["an occurrence with a time and any binding", frameOf("occurrence", time, anyBinding)],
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
		["an initial frame with a time", frameOf("initial", time, anyBinding)],
		["an initial frame with a value in its binding", frameOf("initial", noTime, filledBinding)],
		["an ingress with no time", frameOf("ingress", noTime, anyBinding)],
		["an ingress with a value in its binding", frameOf("ingress", time, filledBinding)],
		["an occurrence with no time", frameOf("occurrence", noTime, anyBinding)],
	];
	for (const [name, frame] of refused) {
		test.prop([frame])(name, (given) => {
			const { recording, snapshot, frames } = holdersOf(given);
			expect(() => readRecording(recording)).toThrow("The recording has an invalid format");
			expect(() => readLiveMessage(snapshot)).toThrow("The live message has an invalid format");
			expect(() => readLiveMessage(frames)).toThrow("The live message has an invalid format");
		});
	}
});
