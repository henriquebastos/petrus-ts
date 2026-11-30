import type { LiveMessage } from "@petrus/net-view-model";
import type { Clock } from "@petrus/runtime";

/**
 * The feed of one running host for the displays that follow it. A display is one connection of a page to the
 * feed: a browser tab that runs the built app of `viewer/`, whose `Viewer` component draws the net.
 */
export type LiveFeed = {
	/**
	 * What a display gets when it connects: the snapshot, then every note so far in `seq` order. The snapshot is
	 * one message: the recording so far, or `failed` when there is none that the host could check.
	 */
	readonly opening: () => readonly LiveMessage[];
	/** Calls the listener with each message that comes after; the function it returns ends this. */
	readonly listen: (listener: (message: LiveMessage) => void) => () => void;
	/** A line that the host prints on the terminal, as a note for the displays. It is no entry of the instance's log. */
	readonly note: (text: string) => void;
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

/** The number of frames that a display has after this message, when the message says so. */
function frameCountAfter(message: LiveMessage): number | undefined {
	if (message.type === "recording") return message.recording.frames.length;
	return message.type === "frames" ? message.from + message.frames.length : undefined;
}

/**
 * A feed with no follower yet: a display that connects now learns that the host is starting. It learns it from a
 * `failed` message, because the live messages have none for a host that is starting, and `failed` says what is
 * true of it: the host cannot give a picture of its net instance yet. A display shows the reason as it shows any
 * failure. The notes are kept for the life of the feed, so a display that connects late still gets every line
 * that this run of the host printed.
 */
export function createLiveFeed(clock: Clock): LiveFeed {
	let snapshot = (): LiveMessage => ({ type: "failed", message: "The host has not opened its net instance yet." });
	let frameCount = 0;
	const notes: LiveMessage[] = [];
	const listeners = new Set<(message: LiveMessage) => void>();
	const emit = (message: LiveMessage): void => {
		frameCount = frameCountAfter(message) ?? frameCount;
		for (const listener of listeners) listener(message);
	};
	return {
		opening: () => [snapshot(), ...notes],
		listen: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		note: (text) => {
			const note = { position: frameCount, at: clock.now(), source: "host", text };
			const message: LiveMessage = { type: "note", seq: notes.length, note };
			notes.push(message);
			emit(message);
		},
		emit,
		setSnapshot: (next) => {
			snapshot = next;
			emit(next());
		},
	};
}
