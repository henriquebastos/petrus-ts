import { useCallback, useEffect, useState } from "react";
import type { ViewFrame } from "@petrus/net-view-model";

/** Calls `tick` every `milliseconds` until the returned function is called. A host passes the browser's interval. */
export type PlayTimer = (milliseconds: number, tick: () => void) => () => void;

/** Slower than a forward step's travel animation, 600 ms in `style.css`, so each step of a play is seen whole. */
const playInterval = 650;

/**
 * What the reader of the page last asked for, as the hook stores it; the cursor that the page shows is derived
 * from it. With `following`, the cursor of a running net instance is the last frame, and `settle` keeps `cursor`
 * there, so a host that ends the run leaves the reader at the frame shown.
 * The stored state of a recording may say `following` too, after it reached the end, and there it means nothing.
 */
type CursorState = { readonly cursor: number; readonly following: boolean; readonly playing: boolean };

/**
 * What the controls show and do. `cursor` and `last` are indexes of frames. `pulse` rises on each forward step
 * and is 0 after a jump. Only while it is not 0 does `since` mean something: the frames from `since` to `cursor`
 * are the ones that the step brought.
 *
 * `go` jumps to a frame and ends a play. A frame before the first is the first, and one past the last is the
 * last. A reader who arrives at the last frame follows it, so a jump to `last` is also the way back to a live run.
 * `go` is the same function at each render.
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

/** The index of the last frame, and 0 without a frame. */
export function lastOf(frames: readonly ViewFrame[]): number {
	return Math.max(0, frames.length - 1);
}

/**
 * A reader who may follow starts at the last frame and follows it. A reader of a recording starts at the first
 * frame whose kind is `ingress`, and at frame 0 when the recording has none.
 */
function start(frames: readonly ViewFrame[], canFollow: boolean): CursorState {
	const firstIngress = Math.max(
		0,
		frames.findIndex(({ kind }) => kind === "ingress"),
	);
	return { cursor: canFollow ? lastOf(frames) : firstIngress, following: canFollow, playing: false };
}

/** A reader who reaches the last frame, or asks for one past it, follows the last frame, and a play ends there. */
function arrive(state: CursorState, last: number): CursorState {
	if (state.cursor < last) return state;
	if (state.following && !state.playing) return state;
	return { cursor: last, following: true, playing: false };
}

/**
 * A reader who follows a running net instance is at the last frame, also after frames arrived or went. Any other
 * reader stays where they are until they arrive at the last frame.
 */
function settle(state: CursorState, last: number, canFollow: boolean): CursorState {
	if (!canFollow || !state.following) return arrive(state, last);
	return state.cursor === last ? state : { ...state, cursor: last };
}

/**
 * The cursor and the last frame of the render before, and what the move to them was: see `Navigation` for `pulse` and
 * `since`.
 */
/** Identifies a view projection so switching projections remaps the cursor without flashing travel. */
export type ProjectionNavigation = {
	readonly mode: string;
	readonly frameIndexes: readonly number[];
};

type Travel = {
	readonly cursor: number;
	readonly last: number;
	readonly pulse: number;
	readonly since: number;
	readonly mode: string | undefined;
};

function isForwardStep(before: Travel, cursor: number, last: number): boolean {
	if (cursor === before.cursor + 1) return true;
	return cursor > before.cursor && before.cursor === before.last && cursor === last;
}

/**
 * A step to the next frame travels. So does growth under a reader at the last frame: a commit appends several
 * frames at once, and `since` is the first of them. Any other move (or a projection switch) is a jump and does
 * not travel: its `pulse` is 0, and the `since` written with it is read by nobody.
 */
function nextTravel(before: Travel, cursor: number, last: number, mode: string | undefined): Travel {
	if (before.mode !== mode) return { cursor, last, pulse: 0, since: cursor, mode };
	if (cursor === before.cursor) return { ...before, last };
	const pulse = isForwardStep(before, cursor, last) ? before.pulse + 1 : 0;
	return { cursor, last, pulse, since: before.cursor + 1, mode };
}

function useTravel(cursor: number, last: number, mode: string | undefined): Travel {
	// No step has happened yet: `pulse` is 0, so the first `since` is read by nobody.
	const [travel, setTravel] = useState<Travel>({ cursor, last, pulse: 0, since: cursor, mode });
	if (travel.cursor === cursor && travel.last === last && travel.mode === mode) return travel;
	// Derived state, set during render: React renders again at once with `next`, and that render returns above,
	// because `next` holds this `cursor`, `last` and `mode`.
	const next = nextTravel(travel, cursor, last, mode);
	setTravel(next);
	return next;
}

function mapCursorIndex(cursor: number, fromIndexes: readonly number[], toIndexes: readonly number[]): number {
	const canonical = fromIndexes[Math.min(Math.max(0, cursor), Math.max(0, fromIndexes.length - 1))] ?? cursor;
	let best = 0;
	for (let index = 0; index < toIndexes.length; index += 1) {
		const candidate = toIndexes[index];
		if (candidate !== undefined && candidate <= canonical) best = index;
	}
	return best;
}

function remapCursorState(
	stored: CursorState,
	last: number,
	fromIndexes: readonly number[],
	toIndexes: readonly number[],
): CursorState {
	if (stored.following) return { cursor: last, following: true, playing: false };
	const mapped = mapCursorIndex(stored.cursor, fromIndexes, toIndexes);
	return { cursor: Math.min(mapped, last), following: false, playing: false };
}

function usePlay(active: boolean, timer: PlayTimer, step: () => void): void {
	useEffect(() => {
		if (!active) return undefined;
		return timer(playInterval, step);
	}, [active, timer, step]);
}

function stepForward(state: CursorState): CursorState {
	return { ...state, cursor: state.cursor + 1 };
}

function resolveNavigationState(
	stored: CursorState,
	last: number,
	canFollow: boolean,
	heldProjection: ProjectionNavigation | undefined,
	projection: ProjectionNavigation | undefined,
): CursorState {
	if (projection !== undefined && heldProjection !== undefined && projection.mode !== heldProjection.mode) {
		return remapCursorState(stored, last, heldProjection.frameIndexes, projection.frameIndexes);
	}
	return settle(stored, last, canFollow);
}

function useSettledCursor(
	frames: readonly ViewFrame[],
	last: number,
	canFollow: boolean,
	projection: ProjectionNavigation | undefined,
): readonly [CursorState, (next: CursorState | ((current: CursorState) => CursorState)) => void] {
	const [stored, setStored] = useState(() => start(frames, canFollow));
	const [heldProjection, setHeldProjection] = useState(projection);
	const settled = resolveNavigationState(stored, last, canFollow, heldProjection, projection);
	if (projection !== heldProjection) setHeldProjection(projection);
	if (settled !== stored) setStored(settled);
	return [settled, setStored];
}

/**
 * The cursor over frames that may grow between renders. `canFollow` is true for the frames of a running net
 * instance: only their reader follows the last frame. The stored state of a recording may say `following` too,
 * after it reached the end; `canFollow` masks it.
 */
export function useNavigation(
	frames: readonly ViewFrame[],
	canFollow: boolean,
	timer: PlayTimer,
	projection?: ProjectionNavigation,
): Navigation {
	const last = lastOf(frames);
	const [settled, setStored] = useSettledCursor(frames, last, canFollow, projection);
	const following = canFollow && settled.following;
	// The settled cursor of a reader who follows is the last frame. That of another reader may be past it, after
	// the frames became fewer.
	const cursor = Math.min(settled.cursor, last);
	const step = useCallback(() => {
		setStored(stepForward);
	}, []);
	// The same function at each render: the history passes it to every card, and a card that gets the props it
	// had is not rendered again.
	const go = useCallback((next: number) => {
		setStored({ cursor: Math.max(0, next), following: false, playing: false });
	}, []);
	usePlay(settled.playing && cursor < last, timer, step);
	const { pulse, since } = useTravel(cursor, last, projection?.mode);
	return {
		cursor,
		last,
		pulse,
		since,
		following,
		playing: settled.playing,
		go,
		togglePlay: () => {
			setStored({ cursor, following: false, playing: !settled.playing });
		},
	};
}
