import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, lit, nullable, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { FetchLike } from "./api.ts";
import type { OpenEvents } from "./seams.ts";
import type { ApiResult } from "./wire.ts";
import { readEnvelope } from "./wire.ts";

/** Schedules a one-shot callback and returns its cancel function. */
export type ScheduleTimer = (callback: () => void, delayMs: number) => () => void;

/** Settings for the short-lived HTTP polling feed that replaces persistent HTTP/1.1 `EventSource` streams. */
export type PollingEventsOptions = {
	readonly fetcher: FetchLike;
	readonly setTimer: ScheduleTimer;
	readonly isHidden?: () => boolean;
	readonly activeIntervalMs?: number;
	readonly hiddenIntervalMs?: number;
	readonly hydrateIntervalMs?: number;
};

type Intervals = {
	readonly activeMs: number;
	readonly hiddenMs: number;
	readonly hydrateMs: number;
	readonly isHidden: () => boolean;
};

type Listener = Parameters<OpenEvents>[1];

type LiveCursor = {
	readonly instance: string;
	readonly from: number;
	readonly seq: number | undefined;
};

const open = { open: true } as const;

const pollInboxSchema = union([
	obj({ version: num(), changed: lit(false) }, open),
	obj({ version: num(), changed: lit(true), inbox: unknown() }, open),
]);

const cursorFrame = obj({ seq: opt(num()) }, open);
const liveRecordingCursorSchema = obj(
	{ type: lit("recording"), instance: str(), recording: obj({ frames: arr(cursorFrame) }, open) },
	open,
);
const liveFramesCursorSchema = obj({ type: lit("frames"), from: num(), frames: arr(cursorFrame) }, open);
const liveOtherCursorSchema = obj({ type: union([lit("starting"), lit("failed"), lit("note")]) }, open);
const pollLiveSchema = nullable(union([liveRecordingCursorSchema, liveFramesCursorSchema, liveOtherCursorSchema]));

type PollInboxValue = Static<typeof pollInboxSchema>;
type PollLiveValue = Static<typeof pollLiveSchema>;

const DEFAULT_ACTIVE_MS = 1_000;
const DEFAULT_HIDDEN_MS = 5_000;
const DEFAULT_HYDRATE_MS = 150;

function intervalsOf(options: PollingEventsOptions): Intervals {
	return {
		activeMs: options.activeIntervalMs ?? DEFAULT_ACTIVE_MS,
		hiddenMs: options.hiddenIntervalMs ?? DEFAULT_HIDDEN_MS,
		hydrateMs: options.hydrateIntervalMs ?? DEFAULT_HYDRATE_MS,
		isHidden: options.isHidden ?? (() => false),
	};
}

function nextDelay(intervals: Intervals, fastHydrate: boolean): number {
	if (fastHydrate) return intervals.hydrateMs;
	return intervals.isHidden() ? intervals.hiddenMs : intervals.activeMs;
}

async function fetchPoll<T>(fetcher: FetchLike, url: string, schema: Schema<T>): Promise<ApiResult<T>> {
	try {
		const response = await fetcher(url, undefined);
		return readEnvelope(schema, await response.json());
	} catch (error) {
		return { ok: false, error: String(error) };
	}
}

/** Runs `step` immediately and again after each returned delay, with at most one request in flight. */
function runPollLoop(setTimer: ScheduleTimer, step: (isClosed: () => boolean) => Promise<number>): () => void {
	let closed = false;
	let cancelTimer: (() => void) | undefined;
	const isClosed = (): boolean => closed;
	const tick = (): void => {
		cancelTimer = undefined;
		void step(isClosed).then((delayMs) => {
			if (!closed) {
				cancelTimer = setTimer(tick, delayMs);
			}
		});
	};
	tick();
	return () => {
		closed = true;
		cancelTimer?.();
	};
}

function inboxUrl(since: number | undefined): string {
	return since === undefined ? "api/poll/inbox" : `api/poll/inbox?since=${String(since)}`;
}

function handleInboxResult(
	result: ApiResult<PollInboxValue>,
	listener: Listener,
): { readonly nextSince: number | undefined } {
	if (!result.ok) {
		listener.error();
		return { nextSince: undefined };
	}
	if (result.value.changed) {
		listener.message(JSON.stringify(result.value.inbox));
	}
	return { nextSince: result.value.version };
}

function openInboxPoll(
	fetcher: FetchLike,
	setTimer: ScheduleTimer,
	intervals: Intervals,
	listener: Listener,
): () => void {
	let since: number | undefined;
	return runPollLoop(setTimer, async (isClosed) => {
		const result = await fetchPoll(fetcher, inboxUrl(since), pollInboxSchema);
		if (isClosed()) return 0;
		since = handleInboxResult(result, listener).nextSince;
		return nextDelay(intervals, false);
	});
}

function liveUrl(topic: string, cursor: LiveCursor | undefined): string {
	if (cursor === undefined) {
		return `api/poll/${topic}`;
	}
	const params = new URLSearchParams({ instance: cursor.instance, from: String(cursor.from) });
	if (cursor.seq !== undefined) params.set("seq", String(cursor.seq));
	return `api/poll/${topic}?${params.toString()}`;
}

function lastSeq(frames: readonly { readonly seq?: number }[]): number | undefined {
	return frames.at(-1)?.seq;
}

function nextLiveCursor(before: LiveCursor | undefined, message: PollLiveValue): LiveCursor | undefined {
	if (message === null) return before;
	if (message.type === "recording") {
		return {
			instance: message.instance,
			from: message.recording.frames.length,
			seq: lastSeq(message.recording.frames),
		};
	}
	if (message.type === "frames" && before !== undefined) {
		return { instance: before.instance, from: message.from + message.frames.length, seq: lastSeq(message.frames) };
	}
	return undefined;
}

function needsFastHydrate(message: PollLiveValue, hadInitial: boolean): boolean {
	return !hadInitial && message !== null && message.type === "recording" && message.recording.frames.length <= 1;
}

function openLivePoll(
	fetcher: FetchLike,
	setTimer: ScheduleTimer,
	intervals: Intervals,
	topic: string,
	listener: Listener,
): () => void {
	let cursor: LiveCursor | undefined;
	let hadInitial = false;
	return runPollLoop(setTimer, async (isClosed) => {
		const result = await fetchPoll(fetcher, liveUrl(topic, cursor), pollLiveSchema);
		if (isClosed()) return 0;
		if (!result.ok) {
			cursor = undefined;
			listener.error();
			return nextDelay(intervals, false);
		}
		const fast = needsFastHydrate(result.value, hadInitial);
		cursor = nextLiveCursor(cursor, result.value);
		if (result.value !== null) {
			hadInitial = true;
			listener.message(JSON.stringify(result.value));
		}
		return nextDelay(intervals, fast);
	});
}

/**
 * Builds an `OpenEvents` client over short-lived HTTP/1.1 cursor polls through `fetcher` (`window.sidecar.fetch` in
 * Antigravity). Unlike long-lived `EventSource` streams, polling never pins Chromium's 6-connection-per-origin pool
 * across cached Aux Pane iframes or reverse proxies.
 */
export function createPollingEvents(options: PollingEventsOptions): OpenEvents {
	const intervals = intervalsOf(options);
	return (path, listener) => {
		if (path === "api/events/inbox") {
			return openInboxPoll(options.fetcher, options.setTimer, intervals, listener);
		}
		if (path.startsWith("api/events/live/")) {
			return openLivePoll(options.fetcher, options.setTimer, intervals, path.slice("api/events/".length), listener);
		}
		listener.error();
		return () => undefined;
	};
}
