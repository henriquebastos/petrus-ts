import { arr, compile, int, lit, map, nul, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { LiveMessage } from "./live.ts";
import type { Recording } from "./model.ts";

const node = obj({
	id: str(),
	kind: union([lit("place"), lit("transition")]),
	name: str(),
	detail: str(),
	variants: opt(arr(str())),
});
const arc = obj({
	id: str(),
	source: str(),
	target: str(),
	label: str(),
	variants: opt(arr(str())),
});
const marking = map(arr(unknown()));
const binding = map(unknown());
/** The binding of a frame that no occurrence made: an object without a key. */
const noBinding = obj({});
/** What a frame of every kind holds. */
const frameState = {
	label: str(),
	marking,
	busy: opt(marking),
	enabled: arr(obj({ transition: str(), binding })),
};
const occurrencePhase = union([lit("start"), lit("complete")]);
/** By kind, as `ViewFrame` says: only an entry of the log has a time, and only an occurrence has a binding. */
const frame = union([
	obj({ kind: lit("initial"), at: nul(), binding: noBinding, ...frameState }),
	obj({ kind: lit("ingress"), at: num(), binding: noBinding, ...frameState }),
	obj({
		kind: lit("occurrence"),
		at: num(),
		binding,
		phase: opt(occurrencePhase),
		variant: opt(str()),
		result: opt(unknown()),
		...frameState,
	}),
]);

const recording = obj({
	format: lit("petrus-recording-1"),
	title: str(),
	source: str(),
	nodes: arr(node),
	arcs: arr(arc),
	frames: arr(frame, { minItems: 1 }),
	committedMarking: marking,
});
const isRecording = compile(recording).check;

const nodeOptionalKeys = ["variants"] as const;
const arcOptionalKeys = ["variants"] as const;
const frameOptionalKeys = ["busy", "phase", "variant", "result"] as const;

function hasUndefinedKey(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
	return keys.some((key) => key in record && record[key] === undefined);
}

function hasUndefinedInFrames(frames: readonly Readonly<Record<string, unknown>>[]): boolean {
	return frames.some((entry) => hasUndefinedKey(entry, frameOptionalKeys));
}

function hasUndefinedInRecording(value: Recording): boolean {
	return (
		value.nodes.some((entry) => hasUndefinedKey(entry, nodeOptionalKeys)) ||
		value.arcs.some((entry) => hasUndefinedKey(entry, arcOptionalKeys)) ||
		hasUndefinedInFrames(value.frames)
	);
}

function hasUndefinedInMessage(value: LiveMessage): boolean {
	if (value.type === "recording") return hasUndefinedInRecording(value.recording);
	if (value.type === "frames") return hasUndefinedInFrames(value.frames);
	return false;
}

/** Validates untrusted display data before a host passes it to a viewer. */
export function readRecording(value: unknown): Recording {
	if (!isRecording(value) || hasUndefinedInRecording(value)) {
		throw new TypeError("The recording has an invalid format");
	}
	return value;
}

/** A number of frames or of notes: the `position` of a note, the `from` of new frames, the `seq` of a note. */
const count = int({ minimum: 0 });
const note = obj({ position: count, at: num(), source: str(), text: str() });
const liveMessage = union([
	obj({ type: lit("recording"), instance: str(), recording }),
	obj({ type: lit("frames"), from: count, frames: arr(frame), committedMarking: marking }),
	obj({ type: lit("note"), seq: count, note }),
	obj({ type: lit("starting") }),
	obj({ type: lit("failed"), message: str() }),
]);
const isLiveMessage = compile(liveMessage).check;

/** Validates an untrusted live message before a display applies it. Its schemas are the recording's, so it is here. */
export function readLiveMessage(value: unknown): LiveMessage {
	if (!isLiveMessage(value) || hasUndefinedInMessage(value)) {
		throw new TypeError("The live message has an invalid format");
	}
	return value;
}
