import { expect, test } from "vitest";
import type { FetchLike } from "../../src/ui/api.ts";
import type { ScheduleTimer } from "../../src/ui/poll-events.ts";
import { createPollingEvents } from "../../src/ui/poll-events.ts";

type PendingTimer = {
	readonly delayMs: number;
	readonly callback: () => void;
	cancelled: boolean;
};

function fakeTimers(): {
	readonly setTimer: ScheduleTimer;
	readonly timers: PendingTimer[];
	readonly fireLast: () => void;
} {
	const timers: PendingTimer[] = [];
	const setTimer: ScheduleTimer = (callback, delayMs) => {
		const entry: PendingTimer = { delayMs, callback, cancelled: false };
		timers.push(entry);
		return () => {
			entry.cancelled = true;
		};
	};
	return {
		setTimer,
		timers,
		fireLast: () => {
			const entry = timers.at(-1);
			if (entry === undefined || entry.cancelled) {
				throw new Error("expected an active timer");
			}
			entry.callback();
		},
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let step = 0; step < 5; step += 1) {
		await Promise.resolve();
	}
}

function scriptedFetcher(answers: readonly (() => Promise<unknown>)[]): {
	readonly fetcher: FetchLike;
	readonly urls: string[];
} {
	const urls: string[] = [];
	let index = 0;
	const fetcher: FetchLike = (url) => {
		urls.push(url);
		const next = answers[index];
		index += 1;
		if (next === undefined) {
			return Promise.reject(new Error(`unexpected fetch to ${url}`));
		}
		return next().then((body) => ({ json: () => Promise.resolve(body) }));
	};
	return { fetcher, urls };
}

test("inbox polling delivers on changes, skips unchanged ticks, and recovers after an error", async () => {
	const timers = fakeTimers();
	const inboxA = { pendingOps: [], faultedOps: [], pausedBudgets: [] };
	const inboxB = { pendingOps: [{ operationId: "op-1" }], faultedOps: [], pausedBudgets: [] };
	const { fetcher, urls } = scriptedFetcher([
		() => Promise.resolve({ ok: true, value: { version: 3, changed: true, inbox: inboxA } }),
		() => Promise.resolve({ ok: true, value: { version: 3, changed: false } }),
		() => Promise.reject(new Error("network down")),
		() => Promise.resolve({ ok: true, value: { version: 4, changed: true, inbox: inboxB } }),
	]);
	let hidden = false;
	const openEvents = createPollingEvents({
		fetcher,
		setTimer: timers.setTimer,
		isHidden: () => hidden,
		activeIntervalMs: 100,
		hiddenIntervalMs: 500,
	});
	const messages: string[] = [];
	let errors = 0;
	const close = openEvents("api/events/inbox", {
		message: (data) => {
			messages.push(data);
		},
		error: () => {
			errors += 1;
		},
	});

	await flushMicrotasks();
	expect(urls).toStrictEqual(["api/poll/inbox"]);
	expect(messages).toStrictEqual([JSON.stringify(inboxA)]);
	expect(timers.timers.at(-1)?.delayMs).toBe(100);

	hidden = true;
	timers.fireLast();
	await flushMicrotasks();
	expect(urls.at(-1)).toBe("api/poll/inbox?since=3");
	expect(messages).toHaveLength(1);
	expect(timers.timers.at(-1)?.delayMs).toBe(500);

	timers.fireLast();
	await flushMicrotasks();
	expect(errors).toBe(1);

	// After an error, `since` resets so recovery always fetches the full inbox and restores `live`.
	timers.fireLast();
	await flushMicrotasks();
	expect(urls.at(-1)).toBe("api/poll/inbox");
	expect(messages).toStrictEqual([JSON.stringify(inboxA), JSON.stringify(inboxB)]);

	close();
	expect(timers.timers.at(-1)?.cancelled).toBe(true);
});

test("live polling hydrates a cold 1-frame recording quickly, tracks cursors, and ignores in-flight results after close", async () => {
	const timers = fakeTimers();
	let resolveLate: ((value: unknown) => void) | undefined;
	const { fetcher, urls } = scriptedFetcher([
		() =>
			Promise.resolve({
				ok: true,
				value: { type: "recording", instance: "sync@1", recording: { frames: [{ at: 0, seq: 11 }] } },
			}),
		() =>
			Promise.resolve({
				ok: true,
				value: {
					type: "frames",
					from: 1,
					frames: [
						{ at: 1, seq: 24 },
						{ at: 2, seq: 35 },
					],
					committedMarking: {},
				},
			}),
		() => Promise.resolve({ ok: true, value: null }),
		() =>
			new Promise((resolve) => {
				resolveLate = resolve;
			}),
	]);
	const openEvents = createPollingEvents({
		fetcher,
		setTimer: timers.setTimer,
		activeIntervalMs: 1_000,
		hydrateIntervalMs: 150,
	});
	const messages: string[] = [];
	let errors = 0;
	const close = openEvents("api/events/live/313", {
		message: (data) => {
			messages.push(data);
		},
		error: () => {
			errors += 1;
		},
	});

	await flushMicrotasks();
	expect(urls).toStrictEqual(["api/poll/live/313"]);
	expect(messages).toHaveLength(1);
	expect(timers.timers.at(-1)?.delayMs).toBe(150);

	timers.fireLast();
	await flushMicrotasks();
	expect(urls.at(-1)).toBe("api/poll/live/313?instance=sync%401&from=1&seq=11");
	expect(messages).toHaveLength(2);
	expect(timers.timers.at(-1)?.delayMs).toBe(1_000);

	timers.fireLast();
	await flushMicrotasks();
	expect(urls.at(-1)).toBe("api/poll/live/313?instance=sync%401&from=3&seq=35");
	expect(messages).toHaveLength(2);

	// Close while a request is in flight: resolving later must not call listener or schedule another timer.
	const timerCountBeforeLate = timers.timers.length;
	timers.fireLast();
	close();
	resolveLate?.({ ok: true, value: { type: "failed", message: "late" } });
	await flushMicrotasks();
	expect(messages).toHaveLength(2);
	expect(errors).toBe(0);
	expect(timers.timers).toHaveLength(timerCountBeforeLate);
});

test("unknown event paths report an error immediately", () => {
	const timers = fakeTimers();
	const { fetcher } = scriptedFetcher([]);
	const openEvents = createPollingEvents({ fetcher, setTimer: timers.setTimer });
	let errors = 0;
	const close = openEvents("api/events/other", {
		message: () => undefined,
		error: () => {
			errors += 1;
		},
	});
	expect(errors).toBe(1);
	close();
});
