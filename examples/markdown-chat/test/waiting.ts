import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Watch } from "../src/directory-watch.ts";
import { watchDirectory } from "../src/directory-watch.ts";
import type { SetTimer } from "../src/save-reporter.ts";

/**
 * Waits until `holds` is true, and looks every few milliseconds. A test with real timers and real file events
 * waits on what it expects, never for a fixed time. At the deadline it throws, and names what did not come. The
 * deadline is shorter than Vitest's time for a test, so a wait that fails still lets the test clean up.
 */
export async function until(holds: () => boolean | Promise<boolean>, what: string, deadlineMs = 4_000): Promise<void> {
	const deadline = Date.now() + deadlineMs;
	while (!(await holds())) {
		if (Date.now() > deadline) {
			throw new Error(`waited ${String(deadlineMs)} ms for ${what}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** The timers of the process, as `src/main.ts` gives them to the host. */
export const processTimer: SetTimer = (callback, delayMs) => {
	const timer = setTimeout(callback, delayMs);
	return () => {
		clearTimeout(timer);
	};
};

/** The watch of the system over one directory, for a test that saves a file in it once. */
export type WatchedDirectory = {
	readonly watch: Watch;
	/** The names that the watch gave so far. */
	readonly names: () => readonly (string | null)[];
	/**
	 * Waits until the watch reports changes. The system arms a watch a moment after it starts, and a change before
	 * that is not reported (seen on macOS). So a test saves a file of its own again and again until the watch names
	 * it, and only then makes the one change that it expects the watch to see.
	 */
	readonly armed: () => Promise<void>;
};

export function watchedDirectory(): WatchedDirectory {
	const names: (string | null)[] = [];
	let watched = "";
	const probe = ".armed";
	return {
		watch: (directory, onChange, onError) => {
			watched = directory;
			return watchDirectory(
				directory,
				(name) => {
					names.push(name);
					onChange(name);
				},
				onError,
			);
		},
		names: () => names,
		armed: () =>
			until(() => {
				writeFileSync(join(watched, probe), "");
				return names.includes(probe);
			}, "the watch to report a change"),
	};
}
