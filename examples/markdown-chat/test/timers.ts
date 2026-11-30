import type { SetTimer } from "../src/save-reporter.ts";

/** Timers that fire only when a test lets time pass. */
export type Timers = {
	readonly setTimer: SetTimer;
	/** Lets `ms` pass, and calls the timers that are due, in the order of their times. */
	readonly pass: (ms: number) => void;
	/** The delays of the timers that are armed now. */
	readonly armed: () => readonly number[];
};

export function createTimers(): Timers {
	let now = 0;
	let timers: readonly { readonly at: number; readonly callback: () => void }[] = [];
	return {
		setTimer: (callback, delayMs) => {
			const timer = { at: now + delayMs, callback };
			timers = [...timers, timer];
			return () => {
				timers = timers.filter((other) => other !== timer);
			};
		},
		pass: (ms) => {
			now += ms;
			const due = timers.filter((timer) => timer.at <= now).sort((first, second) => first.at - second.at);
			timers = timers.filter((timer) => timer.at > now);
			for (const timer of due) {
				timer.callback();
			}
		},
		armed: () => timers.map((timer) => timer.at - now),
	};
}
