import type { Recording, ViewFrame, ViewInFlight, ViewMarking, ViewNote } from "./model.ts";
import { hasValidTestEvidence } from "./test-evidence.ts";

/**
 * What a host sends to a display that follows a running net instance.
 * - `recording`: the current recording window. It always replaces the recording that the display has. The host
 *   supplies `instance`: it names one net instance over restarts of its host, and differs between instances.
 * - `frames`: the frames after the ones the display has. `from` is the position of `frames[0]`, so it is the number
 *   of frames the display must have.
 * - `note`: one line that the host prints as it works, separate from the net revisions. `seq` counts
 *   from 0 in each feed.
 * - `starting`: the host has not opened its net instance yet, so it has no recording to give. Nothing is wrong.
 * - `failed`: the host cannot give a true picture: reading or validating a revision failed. `message` says which. No unverified frame comes with it.
 *
 * A feed starts with its snapshot, which is one message: a `recording`, or `starting` or `failed` when the host
 * has none.
 */
export type LiveMessage =
	| { readonly type: "recording"; readonly instance: string; readonly recording: Recording }
	| {
			readonly type: "frames";
			readonly from: number;
			readonly frames: readonly ViewFrame[];
			readonly committedMarking: ViewMarking;
			readonly committedInFlight: readonly ViewInFlight[];
	  }
	| { readonly type: "note"; readonly seq: number; readonly note: ViewNote }
	| { readonly type: "starting" }
	| { readonly type: "failed"; readonly message: string };

/**
 * What a page holds of the net instance that it follows. The view outlives a connection: after a reconnect, and
 * after a restart of the host, the messages apply to what it holds. `recording` is null until the first
 * `recording` message.
 *
 * `status` is `following` until a `starting` or a `failed` message. It is then what the host said last of the
 * two, with the `message` of a failure, until a `recording` message ends it. Meanwhile the view waits for that
 * recording: the one that it held stays, with its notes, and grows no more.
 */
export type LiveView = {
	readonly instance: string | null;
	readonly recording: Recording | null;
	readonly notes: readonly ViewNote[];
	readonly status:
		| { readonly type: "following" }
		| { readonly type: "starting" }
		| { readonly type: "failed"; readonly message: string };
};

/** What a page holds before the first message. `applyLive` starts from it when it gets `null`. */
export const emptyLiveView: LiveView = { instance: null, recording: null, notes: [], status: { type: "following" } };

function sameNote(first: ViewNote | undefined, second: ViewNote): boolean {
	return sameAnchor(first, second) && sameLine(first, second);
}
function sameAnchor(first: ViewNote | undefined, second: ViewNote): first is ViewNote {
	return first?.position === second.position && first.revisionSeq === second.revisionSeq;
}
function sameLine(first: ViewNote, second: ViewNote): boolean {
	return first.at === second.at && first.source === second.source && first.text === second.text;
}

/**
 * The frames go after the ones the view has. A view with no recording, a view that waits for a recording after a
 * `starting` or a `failed`, or another number of frames than `from` cannot take them: the display missed a message.
 */
function withFrames(view: LiveView, update: Extract<LiveMessage, { type: "frames" }>): LiveView | "resync" {
	const held = view.recording;
	if (held === null || view.status.type !== "following" || update.from !== held.frames.length) return "resync";
	if (!hasValidTestEvidence(update.frames, held, update.committedInFlight)) return "resync";
	return {
		...view,
		recording: {
			...held,
			frames: [...held.frames, ...update.frames],
			committedMarking: update.committedMarking,
			committedInFlight: update.committedInFlight,
		},
	};
}

/**
 * A feed sends all its notes again, after the snapshot, to each display that connects. A note that the view holds
 * at its `seq` changes nothing. Another note at a `seq` that the view holds starts the notes again from there: the
 * view drops its notes from that `seq` on and takes this one. It comes from a new feed of the same instance, after
 * a restart of its host, or from a feed that puts other notes before its own and sends them all again. A feed
 * counts from 0, so the first note of a new feed drops every note of the feed before it. A `seq` past the next
 * one means the display missed a note.
 */
function withNote(view: LiveView, { seq, note: line }: Extract<LiveMessage, { type: "note" }>): LiveView | "resync" {
	if (seq > view.notes.length) return "resync";
	if (sameNote(view.notes[seq], line)) return view;
	return { ...view, notes: [...view.notes.slice(0, seq), line] };
}

/**
 * A `recording` message replaces the recording and ends a `starting` or a `failed`. It drops the notes of another
 * instance. It keeps the notes of its own instance, which the next note of a new feed may still drop (see
 * `withNote`), and the notes that came before any recording: a feed can send lines of its host before the host
 * has its net instance.
 */
function withRecording(
	view: LiveView,
	{ instance, recording }: Extract<LiveMessage, { type: "recording" }>,
): LiveView | "resync" {
	if (!hasValidTestEvidence(recording.frames, recording, recording.committedInFlight)) return "resync";
	const own = view.instance === null || view.instance === instance;
	return { instance, recording, notes: own ? view.notes : [], status: { type: "following" } };
}

/** The messages that say why the host has no recording to give. Each has the shape of the status that it sets. */
type StatusMessage = Extract<LiveMessage, { type: "starting" | "failed" }>;

function applyTo(held: LiveView, update: Exclude<LiveMessage, StatusMessage>): LiveView | "resync" {
	switch (update.type) {
		case "recording":
			return withRecording(held, update);
		case "frames":
			return withFrames(held, update);
		case "note":
			return withNote(held, update);
		default:
			return update satisfies never;
	}
}

/**
 * The view after one message, or `resync` when the message does not follow what the view holds: the display then
 * opens the feed again and applies its snapshot. A `recording` replaces the recording of the view; it keeps the
 * notes of its own instance, and those that came before any instance, and drops those of another. A `starting`
 * and a `failed` keep the recording and the notes that the view holds, and set its status. The first note of a
 * new feed then replaces the notes of the feed before it.
 */
export function applyLive(view: LiveView | null, update: LiveMessage): LiveView | "resync" {
	const held = view ?? emptyLiveView;
	if (update.type === "starting" || update.type === "failed") return { ...held, status: update };
	return applyTo(held, update);
}
