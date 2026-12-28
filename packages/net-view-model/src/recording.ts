import { arr, bool, compile, int, lit, map, nul, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { LiveMessage } from "./live.ts";
import type { Recording } from "./model.ts";
import { hasValidTestEvidence } from "./test-evidence.ts";

const node = obj({
	id: str(),
	kind: union([lit("place"), lit("transition"), lit("handler")]),
	name: str(),
	detail: str(),
	source: opt(bool()),
	variants: opt(arr(str())),
});

const arc = obj({
	id: str(),
	source: str(),
	target: str(),
	label: str(),
	kind: opt(union([lit("read"), lit("inhibitor")])),
	readVariables: opt(arr(str())),
	variants: opt(arr(str())),
	arcIds: opt(arr(str())),
});

const marking = map(arr(unknown()));
const binding = map(unknown());

const arcMovement = obj({
	arcId: str(),
	place: str(),
	tokens: arr(unknown()),
});

const testEvidence = obj({
	arcId: str(),
	kind: union([lit("read"), lit("inhibitor")]),
	place: str(),
	tokens: arr(unknown()),
});

const inFlight = arr(
	obj({
		opId: str(),
		transition: str(),
		binding,
		startedAt: opt(num()),
		inputs: opt(arr(arcMovement)),
		tests: opt(arr(testEvidence)),
	}),
);

const completedFiring = obj({
	id: str(),
	transition: str(),
	binding,
	startedAt: num(),
	completedAt: num(),
	inputs: arr(arcMovement),
	tests: arr(testEvidence),
	variant: str(),
	value: unknown(),
	outputs: arr(arcMovement),
});

const noBinding = obj({});

const frameState = {
	label: str(),
	marking,
	enabled: arr(obj({ transition: str(), binding })),
	enabledError: opt(str()),
	inFlight,
	started: opt(arr(str())),
	completed: opt(arr(completedFiring)),
	seq: opt(int()),
	livePosition: opt(int({ minimum: 1 })),
	graphVersion: opt(str()),
};

const frame = union([
	obj({ kind: lit("initial"), at: union([num(), nul()]), binding: noBinding, ...frameState }),
	obj({ kind: lit("external"), at: num(), binding, ...frameState }),
	obj({ kind: lit("reserve"), opId: str(), at: num(), binding, ...frameState }),
	obj({ kind: lit("complete"), opId: str(), variant: str(), value: unknown(), at: num(), binding, ...frameState }),
	obj({ kind: lit("budget"), at: num(), binding: noBinding, ...frameState }),
]);

const recordingSchema = obj({
	format: lit("petrus-recording-2"),
	title: str(),
	source: str(),
	graphVersion: opt(str()),
	nodes: arr(node),
	arcs: arr(arc),
	frames: arr(frame, { minItems: 1 }),
	committedMarking: marking,
	committedInFlight: inFlight,
});
const isRecording = compile(recordingSchema).check;

const viewNote = obj({
	position: int({ minimum: 0 }),
	revisionSeq: opt(int({ minimum: 1 })),
	at: num(),
	source: str(),
	text: str(),
});

const liveMessageSchema = union([
	obj({ type: lit("recording"), instance: str(), recording: recordingSchema }),
	obj({
		type: lit("frames"),
		from: int({ minimum: 0 }),
		frames: arr(frame),
		committedMarking: marking,
		committedInFlight: inFlight,
	}),
	obj({ type: lit("note"), seq: int({ minimum: 0 }), note: viewNote }),
	obj({ type: lit("starting") }),
	obj({ type: lit("failed"), message: str() }),
]);
const isLiveMessage = compile(liveMessageSchema).check;

const nodeOptionalKeys = ["source", "variants"] as const;
const arcOptionalKeys = ["kind", "readVariables", "variants", "arcIds"] as const;
const frameOptionalKeys = ["enabledError", "started", "completed", "seq", "graphVersion"] as const;

function hasUndefinedKey(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
	return keys.some((key) => key in record && record[key] === undefined);
}

function hasUndefinedInFrames(frames: readonly Readonly<Record<string, unknown>>[]): boolean {
	return frames.some((entry) => hasUndefinedKey(entry, frameOptionalKeys));
}

function hasUndefinedInRecording(value: Recording): boolean {
	return (
		hasUndefinedKey(value, ["graphVersion"]) ||
		value.nodes.some((entry) => hasUndefinedKey(entry, nodeOptionalKeys)) ||
		value.arcs.some((entry) => hasUndefinedKey(entry, arcOptionalKeys)) ||
		hasUndefinedInFrames(value.frames)
	);
}

function validRecording(value: Recording): boolean {
	return !hasUndefinedInRecording(value) && hasValidTestEvidence(value.frames, value, value.committedInFlight);
}

function validMessage(value: LiveMessage): boolean {
	if (value.type === "recording") return validRecording(value.recording);
	if (value.type !== "frames") return true;
	return !hasUndefinedInFrames(value.frames) && hasValidTestEvidence(value.frames, undefined, value.committedInFlight);
}

/** Validates a parsed JSON value as a `Recording`, throwing a `TypeError` on schema violation. */
export function readRecording(value: unknown): Recording {
	if (!isRecording(value) || !validRecording(value)) {
		throw new TypeError("The recording has an invalid format");
	}
	return value;
}

/** Validates a parsed JSON value as a `LiveMessage`, throwing a `TypeError` on schema violation. */
export function readLiveMessage(value: unknown): LiveMessage {
	if (!isLiveMessage(value) || !validMessage(value)) {
		throw new TypeError("The live message has an invalid format");
	}
	return value;
}
