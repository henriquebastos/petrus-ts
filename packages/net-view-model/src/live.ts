import type { Recording, ViewFrame, ViewMarking, ViewNote } from "./model.ts";

/**
 * What a host sends to a display that follows a running net instance.
 * - `recording`: the whole recording so far. It always replaces the recording that the display has. The host
 *   supplies `instance`: it names one net instance over restarts of its host, and differs between instances.
 * - `frames`: the frames after the ones the display has. `from` is the position of `frames[0]`, so it is the number
 *   of frames the display must have.
 * - `note`: one line that the host prints as it works, which is no entry of the instance's log. `seq` counts
 *   from 0 in each feed.
 * - `failed`: the host cannot give a true picture, and says why. No unverified frame comes with it.
 *
 * A feed starts with its snapshot, which is one message: a `recording`, or `failed` when the host has none.
 */
export type LiveMessage =
	| { readonly type: "recording"; readonly instance: string; readonly recording: Recording }
	| {
			readonly type: "frames";
			readonly from: number;
			readonly frames: readonly ViewFrame[];
			readonly committedMarking: ViewMarking;
	  }
	| { readonly type: "note"; readonly seq: number; readonly note: ViewNote }
	| { readonly type: "failed"; readonly message: string };

/**
 * What a page holds of the net instance that it follows. The view outlives a connection: after a reconnect, and
 * after a restart of the host, the messages apply to what it holds. `recording` is null until the first
 * `recording` message. `failed` is the
 * reason of the last `failed` message, until a `recording` message ends it; the recording that was held when
 * it failed stays, and grows no more.
 */
export type LiveView = {
	readonly instance: string | null;
	readonly recording: Recording | null;
	readonly notes: readonly ViewNote[];
	readonly failed: string | null;
};

const nothing: LiveView = { instance: null, recording: null, notes: [], failed: null };

function sameNote(first: ViewNote | undefined, second: ViewNote): boolean {
	return (
		first?.position === second.position &&
		first.at === second.at &&
		first.source === second.source &&
		first.text === second.text
	);
}

/**
 * The frames go after the ones the view has. A view with no recording, a failed view, or another number of frames
 * than `from` cannot take them: the display missed a message.
 */
function withFrames(view: LiveView, update: Extract<LiveMessage, { type: "frames" }>): LiveView | "resync" {
	const held = view.recording;
	if (held === null || view.failed !== null || update.from !== held.frames.length) return "resync";
	return {
		...view,
		recording: { ...held, frames: [...held.frames, ...update.frames], committedMarking: update.committedMarking },
	};
}

/**
 * A feed sends all its notes again, after the snapshot, to each display that connects. A note that the view holds
 * at its `seq` changes nothing. Another note at a `seq` that the view holds comes from a new feed of the same
 * instance, after a restart of its host: the view drops its notes from that `seq` on and takes this one. A feed
 * counts from 0, so the first note of a new feed drops every note of the feed before it. A `seq` past the next
 * one means the display missed a note.
 */
function withNote(view: LiveView, { seq, note: line }: Extract<LiveMessage, { type: "note" }>): LiveView | "resync" {
	if (seq > view.notes.length) return "resync";
	if (sameNote(view.notes[seq], line)) return view;
	return { ...view, notes: [...view.notes.slice(0, seq), line] };
}

/**
 * A `recording` message replaces the recording and ends a failure. It drops the notes of another instance. It
 * keeps the notes of its own instance, which the next note of a new feed may still drop (see `withNote`), and
 * the notes that came before any recording: a feed can send lines of its host before the host has its net
 * instance.
 */
function withRecording(view: LiveView, { instance, recording }: Extract<LiveMessage, { type: "recording" }>): LiveView {
	const own = view.instance === null || view.instance === instance;
	return { instance, recording, notes: own ? view.notes : [], failed: null };
}

function applyTo(held: LiveView, update: LiveMessage): LiveView | "resync" {
	switch (update.type) {
		case "recording":
			return withRecording(held, update);
		case "frames":
			return withFrames(held, update);
		case "note":
			return withNote(held, update);
		case "failed":
			return { ...held, failed: update.message };
		default:
			return update satisfies never;
	}
}

/**
 * The view after one message, or `resync` when the message does not follow what the view holds: the display then
 * opens the feed again and applies its snapshot. A `recording` replaces the recording of the view; it keeps the
 * notes of its own instance, and those that came before any instance, and drops those of another. A `failed`
 * keeps all that the view holds and adds the reason. The first note of a new feed then replaces the notes of
 * the feed before it.
 */
export function applyLive(view: LiveView | null, update: LiveMessage): LiveView | "resync" {
	return applyTo(view ?? nothing, update);
}
