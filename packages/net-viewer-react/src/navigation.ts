import { useCallback, useEffect, useState } from "react";

/** Calls `tick` every `milliseconds` until the returned function is called. A host passes the browser's interval. */
export type PlayTimer = (milliseconds: number, tick: () => void) => () => void;

/** Slower than a forward step's travel animation, so each step of a play is seen whole. */
const playInterval = 650;

/** While `following`, the reader is at the last frame, whatever `cursor` holds. */
type Position = { readonly cursor: number; readonly following: boolean; readonly playing: boolean };

/**
 * What the controls show and do. `pulse` rises on each forward step and is 0 after a jump;
 * the frames from `since` to `cursor` are the ones that the step brought.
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

/** A live reader starts at the last frame and follows it. A reader of a recording starts at the first ingress. */
function start(last: number, live: boolean): Position {
	return { cursor: live ? last : Math.min(1, last), following: live, playing: false };
}

/** A reader who reaches the last frame follows it, and a play ends there. */
function settle(position: Position, last: number): Position {
	if (position.cursor < last) return position;
	if (position.following && !position.playing) return position;
	return { cursor: last, following: true, playing: false };
}

type Seen = { readonly cursor: number; readonly last: number; readonly pulse: number; readonly since: number };

function wentForward(seen: Seen, cursor: number, last: number): boolean {
	if (cursor === seen.cursor + 1) return true;
	return cursor > seen.cursor && seen.cursor === seen.last && cursor === last;
}

/**
 * A step to the next frame travels. So does growth under a reader at the last frame: a commit appends several
 * frames at once, and `since` is the first of them. Any other move is a jump and does not travel.
 */
function travelled(seen: Seen, cursor: number, last: number): Seen {
	if (cursor === seen.cursor) return { ...seen, last };
	return { cursor, last, pulse: wentForward(seen, cursor, last) ? seen.pulse + 1 : 0, since: seen.cursor + 1 };
}

function useTravel(cursor: number, last: number): Seen {
	const [seen, setSeen] = useState<Seen>({ cursor, last, pulse: 0, since: cursor });
	if (seen.cursor === cursor && seen.last === last) return seen;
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

function stepForward(position: Position): Position {
	return { ...position, cursor: position.cursor + 1 };
}

/** The cursor over frames that may grow between renders. Only a live reader follows the last frame. */
export function useNavigation(last: number, live: boolean, timer: PlayTimer): Navigation {
	const [stored, setStored] = useState(() => start(last, live));
	const position = settle(stored, last);
	if (position !== stored) setStored(position);
	const following = live && position.following;
	const cursor = following ? last : Math.min(position.cursor, last);
	const step = useCallback(() => {
		setStored(stepForward);
	}, []);
	usePlay(position.playing && cursor < last, timer, step);
	const { pulse, since } = useTravel(cursor, last);
	return {
		cursor,
		last,
		pulse,
		since,
		following,
		playing: position.playing,
		go: (next) => {
			setStored({ cursor: Math.max(0, next), following: false, playing: false });
		},
		togglePlay: () => {
			setStored({ cursor, following: false, playing: !position.playing });
		},
	};
}
