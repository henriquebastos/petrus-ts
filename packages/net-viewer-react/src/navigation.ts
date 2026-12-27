import { useCallback, useEffect, useRef, useState } from "react";
import type { ViewFrame } from "@petrus/net-view-model";

const playInterval = 650;

/** Schedule a playback tick and return the function that cancels it. */
export type PlayTimer = (milliseconds: number, tick: () => void) => () => void;

export type Navigation = {
	readonly cursor: number;
	readonly last: number;
	readonly pulse: number;
	readonly since: number;
	readonly following: boolean;
	readonly playing: boolean;
	readonly go: (index: number) => void;
	readonly togglePlay: () => void;
};

type CursorState = {
	readonly cursor: number;
	readonly pin: Position;
	readonly following: boolean;
	readonly playing: boolean;
};

export function lastOf(frames: readonly ViewFrame[]): number {
	return Math.max(0, frames.length - 1);
}

type Position = { readonly seq: number | undefined; readonly live: number | undefined } | undefined;

function positionOf(frame: ViewFrame | undefined): Position {
	if (frame?.seq === undefined && frame?.livePosition === undefined) return undefined;
	return { seq: frame.seq, live: frame.livePosition };
}

function comparePosition(before: Position, after: Position): number | undefined {
	if (before === undefined || after === undefined) return undefined;
	return difference(before.seq, after.seq) ?? difference(before.live, after.live);
}

function difference(before: number | undefined, after: number | undefined): number | undefined {
	return before === undefined || after === undefined ? undefined : after - before;
}

function samePosition(left: Position, right: Position): boolean {
	return left === right || comparePosition(left, right) === 0;
}

function sameKeys(left: Position, right: Position): boolean {
	if (left === undefined || right === undefined) return left === right;
	return left.seq === right.seq && left.live === right.live;
}

function advances(before: Position, after: Position): boolean {
	return (comparePosition(before, after) ?? 0) > 0;
}

function start(frames: readonly ViewFrame[], canFollow: boolean): CursorState {
	const firstArrival = Math.max(
		0,
		frames.findIndex(({ kind }) => kind === "external"),
	);
	const cursor = canFollow ? lastOf(frames) : firstArrival;
	return { cursor, pin: positionOf(frames[cursor]), following: canFollow, playing: false };
}

function arrive(state: CursorState, last: number): CursorState {
	if (state.cursor < last) return state;
	if (state.following && !state.playing) return state;
	return { cursor: last, pin: state.pin, following: true, playing: false };
}

function missingPinCursor(frames: readonly ViewFrame[], state: CursorState, last: number): number {
	// An exported recording can drop all live positions without dropping the frames themselves.
	if (frames.some((frame) => comparePosition(state.pin, positionOf(frame)) !== undefined)) return 0;
	return Math.min(state.cursor, last);
}

function relocatePinned(frames: readonly ViewFrame[], state: CursorState, last: number): CursorState {
	if (state.pin === undefined) return arrive(state, last);
	const found = frames.findIndex((frame) => samePosition(positionOf(frame), state.pin));
	const cursor = found >= 0 ? found : missingPinCursor(frames, state, last);
	return arrive(moveCursor(state, cursor, frames), last);
}

function moveCursor(state: CursorState, cursor: number, frames: readonly ViewFrame[]): CursorState {
	const pin = positionOf(frames[cursor]);
	return state.cursor === cursor && sameKeys(state.pin, pin) ? state : { ...state, cursor, pin };
}

function settle(frames: readonly ViewFrame[], state: CursorState, last: number, canFollow: boolean): CursorState {
	if (!canFollow || !state.following) return relocatePinned(frames, state, last);
	return moveCursor(state, last, frames);
}

type Travel = {
	readonly cursor: number;
	readonly last: number;
	readonly cursorPosition: Position;
	readonly lastPosition: Position;
	readonly pulse: number;
	readonly since: number;
};

function isWindowSlideAdvance(before: Travel, cursor: number, last: number, lastPosition: Position): boolean {
	return cursor === last && before.cursor === before.last && advances(before.lastPosition, lastPosition);
}

function isForwardStep(before: Travel, cursor: number, last: number, lastPosition: Position): boolean {
	if (cursor === before.cursor + 1) return true;
	if (cursor > before.cursor && before.cursor === before.last && cursor === last) return true;
	return isWindowSlideAdvance(before, cursor, last, lastPosition);
}

function sinceIndex(
	frames: readonly ViewFrame[],
	before: Travel,
	cursor: number,
	last: number,
	lastPosition: Position,
): number {
	if (!isWindowSlideAdvance(before, cursor, last, lastPosition)) {
		return before.cursor + 1;
	}
	const firstNew = frames.findIndex((frame) => advances(before.lastPosition, positionOf(frame)));
	return firstNew >= 0 ? firstNew : cursor;
}

function nextTravel(
	frames: readonly ViewFrame[],
	before: Travel,
	cursor: number,
	last: number,
	cursorPosition: Position,
	lastPosition: Position,
): Travel {
	if (
		samePosition(cursorPosition, before.cursorPosition) &&
		(cursorPosition !== undefined || cursor === before.cursor)
	) {
		return {
			...before,
			cursor,
			cursorPosition,
			last,
			lastPosition,
			since: Math.max(0, before.since + cursor - before.cursor),
		};
	}
	const pulse = isForwardStep(before, cursor, last, lastPosition) ? before.pulse + 1 : 0;
	return {
		cursor,
		last,
		cursorPosition,
		lastPosition,
		pulse,
		since: sinceIndex(frames, before, cursor, last, lastPosition),
	};
}

function sameTravel(
	travel: Travel,
	cursor: number,
	last: number,
	cursorPosition: Position,
	lastPosition: Position,
): boolean {
	return (
		travel.cursor === cursor &&
		travel.last === last &&
		sameKeys(travel.cursorPosition, cursorPosition) &&
		sameKeys(travel.lastPosition, lastPosition)
	);
}

function useTravel(frames: readonly ViewFrame[], cursor: number, last: number): Travel {
	const cursorPosition = positionOf(frames[cursor]);
	const lastPosition = positionOf(frames[last]);
	const [travel, setTravel] = useState<Travel>({
		cursor,
		last,
		cursorPosition,
		lastPosition,
		pulse: 0,
		since: cursor,
	});
	if (sameTravel(travel, cursor, last, cursorPosition, lastPosition)) return travel;
	const next = nextTravel(frames, travel, cursor, last, cursorPosition, lastPosition);
	setTravel(next);
	return next;
}

function usePlay(active: boolean, timer: PlayTimer, step: () => void): void {
	useEffect(() => {
		if (!active) return undefined;
		return timer(playInterval, step);
	}, [active, timer, step]);
}

function useSettledCursor(
	frames: readonly ViewFrame[],
	last: number,
	canFollow: boolean,
): readonly [CursorState, (next: CursorState | ((current: CursorState) => CursorState)) => void] {
	const [stored, setStored] = useState(() => start(frames, canFollow));
	const settled = settle(frames, stored, last, canFollow);
	if (settled !== stored) setStored(settled);
	return [settled, setStored];
}

export function useNavigation(frames: readonly ViewFrame[], canFollow: boolean, timer: PlayTimer): Navigation {
	const last = lastOf(frames);
	const framesRef = useRef(frames);
	framesRef.current = frames;
	const [settled, setStored] = useSettledCursor(frames, last, canFollow);
	const following = canFollow && settled.following;
	const cursor = Math.min(settled.cursor, last);
	const step = useCallback(() => {
		setStored((state) => {
			const next = state.cursor + 1;
			return { ...state, cursor: next, pin: positionOf(framesRef.current[next]) };
		});
	}, []);
	const go = useCallback((next: number) => {
		const clamped = Math.max(0, next);
		setStored({
			cursor: clamped,
			pin: positionOf(framesRef.current[clamped]),
			following: false,
			playing: false,
		});
	}, []);
	usePlay(settled.playing && cursor < last, timer, step);
	const { pulse, since } = useTravel(frames, cursor, last);
	return {
		cursor,
		last,
		pulse,
		since,
		following,
		playing: settled.playing,
		go,
		togglePlay: () => {
			setStored((state) => ({ ...state, playing: !state.playing }));
		},
	};
}
