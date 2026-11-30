import { Type } from "typebox";
import { Value } from "typebox/value";
import type { LiveMessage } from "./live.ts";
import type { Recording } from "./model.ts";

const node = Type.Object({
	id: Type.String(),
	kind: Type.Union([Type.Literal("place"), Type.Literal("transition")]),
	name: Type.String(),
	detail: Type.String(),
});
const arc = Type.Object({ id: Type.String(), source: Type.String(), target: Type.String(), label: Type.String() });
const marking = Type.Record(Type.String(), Type.Array(Type.Unknown()));
const binding = Type.Record(Type.String(), Type.Unknown());
/** The binding of a frame that no occurrence made: an object without a key. */
const noBinding = Type.Record(Type.String(), Type.Never());
/** What a frame of every kind holds. */
const frameState = {
	label: Type.String(),
	marking,
	enabled: Type.Array(Type.Object({ transition: Type.String(), binding })),
};
/** By kind, as `ViewFrame` says: only an entry of the log has a time, and only an occurrence has a binding. */
const frame = Type.Union([
	Type.Object({ kind: Type.Literal("initial"), at: Type.Null(), binding: noBinding, ...frameState }),
	Type.Object({ kind: Type.Literal("ingress"), at: Type.Number(), binding: noBinding, ...frameState }),
	Type.Object({ kind: Type.Literal("occurrence"), at: Type.Number(), binding, ...frameState }),
]);

const recording = Type.Object({
	format: Type.Literal("petrus-recording-1"),
	title: Type.String(),
	source: Type.String(),
	nodes: Type.Array(node),
	arcs: Type.Array(arc),
	frames: Type.Array(frame, { minItems: 1 }),
	committedMarking: marking,
});

/** Validates untrusted display data before a host passes it to a viewer. */
export function readRecording(value: unknown): Recording {
	if (!Value.Check(recording, value)) throw new TypeError("The recording has an invalid format");
	return value;
}

/** A number of frames or of notes: the `position` of a note, the `from` of new frames, the `seq` of a note. */
const count = Type.Integer({ minimum: 0 });
const note = Type.Object({ position: count, at: Type.Number(), source: Type.String(), text: Type.String() });
const liveMessage = Type.Union([
	Type.Object({ type: Type.Literal("recording"), instance: Type.String(), recording }),
	Type.Object({ type: Type.Literal("frames"), from: count, frames: Type.Array(frame), committedMarking: marking }),
	Type.Object({ type: Type.Literal("note"), seq: count, note }),
	Type.Object({ type: Type.Literal("starting") }),
	Type.Object({ type: Type.Literal("failed"), message: Type.String() }),
]);

/** Validates an untrusted live message before a display applies it. Its schemas are the recording's, so it is here. */
export function readLiveMessage(value: unknown): LiveMessage {
	if (!Value.Check(liveMessage, value)) throw new TypeError("The live message has an invalid format");
	return value;
}
