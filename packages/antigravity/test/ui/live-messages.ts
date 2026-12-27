import type { LiveMessage, Recording, ViewFrame } from "@petrus/net-view-model";

const initial: ViewFrame = {
	kind: "initial",
	label: "Initial marking",
	at: null,
	binding: {},
	marking: {},
	enabled: [],
	inFlight: [],
};

function requestFrame(count: number): ViewFrame {
	const marking = { requests: Array.from({ length: count }, () => "pr") };
	return {
		kind: "external",
		label: `request:${String(count)}`,
		at: count,
		binding: {},
		marking,
		enabled: [],
		inFlight: [],
	};
}

/** A net with one place feeding the transitions `approve`, `build` and `draft`, after this many requests. */
export function recordingOf(requests: number): Recording {
	const frames = Array.from({ length: requests }, (_, index) => requestFrame(index + 1));
	return {
		format: "petrus-recording-2",
		title: "review.pnet",
		source: "test",
		nodes: [
			{ id: "place:requests", kind: "place", name: "requests", detail: "PR" },
			{ id: "transition:approve", kind: "transition", name: "approve", detail: "pr" },
			{ id: "transition:build", kind: "transition", name: "build", detail: "pr" },
			{ id: "transition:draft", kind: "transition", name: "draft", detail: "pr" },
		],
		arcs: [
			{ id: "approve:input:0", source: "place:requests", target: "transition:approve", label: "pr" },
			{ id: "build:input:0", source: "place:requests", target: "transition:build", label: "pr" },
			{ id: "draft:input:0", source: "place:requests", target: "transition:draft", label: "pr" },
		],
		frames: [initial, ...frames],
		committedMarking: frames.at(-1)?.marking ?? {},
		committedInFlight: [],
	};
}

/** The snapshot that opens a live feed. */
export function snapshotOf(requests: number): LiveMessage {
	return { type: "recording", instance: "review@1", recording: recordingOf(requests) };
}

/** The frames after `held` requests, up to `requests`. */
export function framesOf(held: number, requests: number): LiveMessage {
	const frames = Array.from({ length: requests - held }, (_, index) => requestFrame(held + index + 1));
	return {
		type: "frames",
		from: held + 1,
		frames,
		committedMarking: frames.at(-1)?.marking ?? {},
		committedInFlight: [],
	};
}
