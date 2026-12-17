import { arr, compile, int, lit, map, nul, num, obj, str, union, unknown } from "@earendil-works/pi-schema";
import type { LiveMessage } from "./live.ts";
import type { Recording } from "./model.ts";

const node = obj({
	id: str(),
	kind: union([lit("place"), lit("transition"), lit("handler")]),
	name: str(),
	detail: str(),
});
const arc = obj({ id: str(), source: str(), target: str(), label: str() });
const marking = map(arr(unknown()));
const binding = map(unknown());
const inFlight = arr(obj({ opId: str(), transition: str(), binding }));
/** The binding of a frame that no transition or handler made: an object without a key. */
const noBinding = obj({});
/** What a frame of every kind holds. */
const frameState = {
	label: str(),
	marking,
	enabled: arr(obj({ transition: str(), binding })),
	inFlight,
};
/** By kind, as `ViewFrame` says: only log entries have a time, and only transition/handler frames have bindings. */
const frame = union([
	obj({ kind: lit("initial"), at: nul(), binding: noBinding, ...frameState }),
	obj({ kind: lit("ingress"), at: num(), binding: noBinding, ...frameState }),
	obj({ kind: lit("occurrence"), at: num(), binding, ...frameState }),
	obj({ kind: lit("reserve"), opId: str(), at: num(), binding, ...frameState }),
	obj({ kind: lit("complete"), opId: str(), variant: str(), value: unknown(), at: num(), binding, ...frameState }),
]);

const recording = obj({
	format: lit("petrus-recording-2"),
	title: str(),
	source: str(),
	nodes: arr(node),
	arcs: arr(arc),
	frames: arr(frame, { minItems: 1 }),
	committedMarking: marking,
	committedInFlight: inFlight,
});
const isRecording = compile(recording).check;

/** Validates untrusted display data before a host passes it to a viewer. */
export function readRecording(value: unknown): Recording {
	if (!isRecording(value)) throw new TypeError("The recording has an invalid format");
	return value;
}

/** A number of frames or of notes: the `position` of a note, the `from` of new frames, the `seq` of a note. */
const count = int({ minimum: 0 });
const note = obj({ position: count, at: num(), source: str(), text: str() });
const liveMessage = union([
	obj({ type: lit("recording"), instance: str(), recording }),
	obj({
		type: lit("frames"),
		from: count,
		frames: arr(frame),
		committedMarking: marking,
		committedInFlight: inFlight,
	}),
	obj({ type: lit("note"), seq: count, note }),
	obj({ type: lit("starting") }),
	obj({ type: lit("failed"), message: str() }),
]);
const isLiveMessage = compile(liveMessage).check;

/** Validates an untrusted live message before a display applies it. Its schemas are the recording's, so it is here. */
export function readLiveMessage(value: unknown): LiveMessage {
	if (!isLiveMessage(value)) throw new TypeError("The live message has an invalid format");
	return value;
}
