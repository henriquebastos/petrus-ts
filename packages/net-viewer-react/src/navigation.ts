import { useCallback, useEffect, useState } from "react";

/** Calls `tick` every `milliseconds` until the returned function is called. A host passes the browser's interval. */
export type PlayTimer = (milliseconds: number, tick: () => void) => () => void;

/** Slower than a forward step's travel animation, so each step of a play is seen whole. */
const playInterval = 650;

/** What the reader last asked for. While `following`, the reader is at the last frame, whatever `cursor` holds. */
type Reader = { readonly cursor: number; readonly following: boolean; readonly playing: boolean };

/**
 * What the controls show and do. `cursor` and `last` are indexes of frames. `pulse` rises on each forward step
 * and is 0 after a jump. Only while it is not 0 does `since` mean something: the frames from `since` to `cursor`
 * are the ones that the step brought.
 *
 * `go` jumps to a frame and ends a play. It stops at frame 0 itself; `settle` stops it at the last frame, and
 * makes a reader who arrives there follow it. So a jump to `last` is also the way back to a live run.
 */
export type Navigation = {
	readonly cursor: number;
	readonly last: number;
	readonly pulse: number;
	readonly since: number;
	readonly following: boolean;
	readonly playing: boolean;
	readonly go: (next: number) => void;
	readonly togglePlay: () => void;
};

/**
 * A reader who may follow starts at the last frame and follows it. A reader of a recording starts at frame 1,
 * the first after the initial marking and so most often the first ingress; nothing checks its kind. Without a
 * frame 1 the start is frame 0.
 */
function start(last: number, canFollow: boolean): Reader {
	return { cursor: canFollow ? last : Math.min(1, last), following: canFollow, playing: false };
}

/** A reader who reaches the last frame, or asks for one past it, follows the last frame, and a play ends there. */
function settle(reader: Reader, last: number): Reader {
	if (reader.cursor < last) return reader;
	if (reader.following && !reader.playing) return reader;
	return { cursor: last, following: true, playing: false };
}

type Seen = { readonly cursor: number; readonly last: number; readonly pulse: number; readonly since: number };

function wentForward(seen: Seen, cursor: number, last: number): boolean {
	if (cursor === seen.cursor + 1) return true;
	return cursor > seen.cursor && seen.cursor === seen.last && cursor === last;
}

/**
 * A step to the next frame travels. So does growth under a reader at the last frame: a commit appends several
 * frames at once, and `since` is the first of them. Any other move is a jump and does not travel: its `pulse`
 * is 0, and the `since` written with it is read by nobody.
 */
function travelled(seen: Seen, cursor: number, last: number): Seen {
	if (cursor === seen.cursor) return { ...seen, last };
	return { cursor, last, pulse: wentForward(seen, cursor, last) ? seen.pulse + 1 : 0, since: seen.cursor + 1 };
}

function useTravel(cursor: number, last: number): Seen {
	// No step has happened yet: `pulse` is 0, so the first `since` is read by nobody.
	const [seen, setSeen] = useState<Seen>({ cursor, last, pulse: 0, since: cursor });
	if (seen.cursor === cursor && seen.last === last) return seen;
	// Derived state, set during render: React renders again at once with `next`, and that render returns above,
	// because `next` holds this `cursor` and this `last`.
	const next = travelled(seen, cursor, last);
	setSeen(next);
	return next;
}

function usePlay(active: boolean, timer: PlayTimer, step: () => void): void {
	useEffect(() => {
		if (!active) return undefined;
		return timer(playInterval, step);
	}, [active, timer, step]);
}

function stepForward(reader: Reader): Reader {
	return { ...reader, cursor: reader.cursor + 1 };
}

/**
 * The cursor over frames that may grow between renders. `canFollow` is true for the frames of a running net
 * instance: only their reader follows the last frame. The stored reader of a recording may say `following` too,
 * after it reached the end; `canFollow` masks it.
 */
export function useNavigation(last: number, canFollow: boolean, timer: PlayTimer): Navigation {
	const [stored, setStored] = useState(() => start(last, canFollow));
	const reader = settle(stored, last);
	// Set during render: React renders again at once with the settled reader, and `settle` returns a settled
	// reader as it is, so that render sets nothing.
	if (reader !== stored) setStored(reader);
	const following = canFollow && reader.following;
	const cursor = following ? last : Math.min(reader.cursor, last);
	const step = useCallback(() => {
		setStored(stepForward);
	}, []);
	// The same function at each render: the history passes it to every card, and a card that gets the props it
	// had is not rendered again.
	const go = useCallback((next: number) => {
		setStored({ cursor: Math.max(0, next), following: false, playing: false });
	}, []);
	usePlay(reader.playing && cursor < last, timer, step);
	const { pulse, since } = useTravel(cursor, last);
	return {
		cursor,
		last,
		pulse,
		since,
		following,
		playing: reader.playing,
		go,
		togglePlay: () => {
			setStored({ cursor, following: false, playing: !reader.playing });
		},
	};
}
