import type { LiveMessage, ViewNote } from "@petrus/net-view-model";
import type { Clock } from "@petrus/runtime";

/**
 * The feed of one running host for the displays that follow it. A display is one connection of a page to the
 * feed: a browser tab that runs the built app of `viewer/`, whose `Viewer` component draws the net.
 */
export type LiveFeed = {
	/**
	 * What a display gets when it connects: the snapshot, then every note so far in `seq` order, those that earlier
	 * runs of the host stored first. The snapshot is one message: the recording so far, `starting` until the host
	 * has its net instance, or `failed` when there is no recording that the host could check.
	 */
	readonly opening: () => readonly LiveMessage[];
	/** Calls the listener with each message that comes after; the function it returns ends this. */
	readonly listen: (listener: (message: LiveMessage) => void) => () => void;
	/** A line that the host prints on the terminal, as a note for the displays. */
	readonly note: (text: string) => void;
	/**
	 * Puts the notes that earlier runs of the host stored before those of this run, and counts `seq` from 0 over
	 * all of them. A display that listens holds the notes of this run at the `seq` they had, so it gets every note
	 * again from `seq` 0: a note at a `seq` that a display holds replaces its notes from there on. From now on
	 * `store` gets each note of this run in the order of the lines, first the ones made before this call. The host
	 * calls it once, when it has read the stored notes.
	 */
	readonly restoreNotes: (stored: readonly ViewNote[], store: (note: ViewNote) => void) => void;
	/**
	 * Sends a message to every display that listens. The follower's messages come in here; the feed's own notes and
	 * snapshots go out the same way.
	 */
	readonly emit: (message: LiveMessage) => void;
	/**
	 * From now on `snapshot` gives the snapshot of the feed; the host passes the one of the follower of its net
	 * instance. The displays that are connected get a snapshot at once, without the notes, which they hold.
	 * Call it right after the follower is made, before the follower can emit.
	 */
	readonly setSnapshot: (snapshot: () => LiveMessage) => void;
};

type Anchor = Pick<ViewNote, "position" | "revisionSeq">;

function anchorAfter(message: LiveMessage): Anchor | undefined {
	if (message.type === "recording") return anchor(0, message.recording.frames);
	if (message.type === "frames" && message.frames.length > 0) return anchor(message.from, message.frames);
	return undefined;
}

function anchor(from: number, frames: readonly { readonly seq?: number }[]): Anchor {
	const revisionSeq = frames.at(-1)?.seq;
	const position = from + frames.length;
	return revisionSeq === undefined ? { position } : { position, revisionSeq };
}

/**
 * A feed with no follower yet: its snapshot is `starting`, so a display that connects now learns that the host
 * has not opened its net instance yet. The notes are kept for the life of the feed, so a display that connects
 * late still gets every line that this run of the host printed, and after `restoreNotes` those of the runs before.
 */
export function createLiveFeed(clock: Clock): LiveFeed {
	let snapshot = (): LiveMessage => ({ type: "starting" });
	let current: Anchor = { position: 0 };
	let notes: ViewNote[] = [];
	// Until the host has read the stored notes, the feed holds the notes of this run and nothing stores them.
	let store: (note: ViewNote) => void = () => undefined;
	const listeners = new Set<(message: LiveMessage) => void>();
	const emit = (message: LiveMessage): void => {
		current = anchorAfter(message) ?? current;
		for (const listener of listeners) listener(message);
	};
	const noteMessage = (note: ViewNote, seq: number): LiveMessage => ({ type: "note", seq, note });
	return {
		opening: () => [snapshot(), ...notes.map(noteMessage)],
		listen: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		note: (text) => {
			// The frame count stops increasing when the window slides. Keep the exact sequence too.
			const note = {
				...current,
				at: clock.now(),
				source: "host",
				text,
			};
			notes.push(note);
			emit(noteMessage(note, notes.length - 1));
			store(note);
		},
		restoreNotes: (stored, keep) => {
			const own = notes;
			notes = [...stored, ...own];
			for (const message of notes.map(noteMessage)) emit(message);
			store = keep;
			for (const note of own) keep(note);
		},
		emit,
		setSnapshot: (next) => {
			snapshot = next;
			emit(next());
		},
	};
}
