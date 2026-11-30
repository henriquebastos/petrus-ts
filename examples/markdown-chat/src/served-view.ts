import { basename } from "node:path";
import type { Clock } from "@petrus/runtime";
import { followLog } from "@petrus/runtime-replay";
import type { HostNotes, Observation } from "./host.ts";
import { createLiveFeed } from "./live-feed.ts";
import type { AppFiles } from "./view-server.ts";
import { openViewServer } from "./view-server.ts";

export type ViewOptions = {
	/** The port on 127.0.0.1; with 0 the system chooses one. */
	readonly port: number;
	/** The built app that shows the net. */
	readonly app: AppFiles;
	/** The chat file, whose name is the title of the view. */
	readonly file: string;
	/**
	 * The path of the file that holds the state. With the time of the first entry of the instance's log it names the
	 * net instance.
	 */
	readonly statePath: string;
	readonly clock: Clock;
	/** Gets the error when the view cannot show the net instance as it is: see `followLog`. The host goes on. */
	readonly report: (error: unknown) => void;
};

/**
 * What one host serves of itself: a page on this machine that shows the net instance and follows its commits.
 * The page holds a `LiveView` of the view model, which is what a display has received of this feed.
 */
export type ServedView = {
	readonly url: string;
	/** A line that the host prints on the terminal, for the displays. It is no entry of the instance's log. */
	readonly note: (line: string) => void;
	/**
	 * Takes the notes that earlier runs of the host stored, and gives the lines of this run to be stored: see
	 * `LiveFeed.restoreNotes`.
	 */
	readonly restoreNotes: HostNotes["restore"];
	/**
	 * Starts to follow the log of the net instance. The host calls it once, and only once that log has its first
	 * entry: the time of that entry is part of the name of the instance, and a second call would leave the
	 * follower of the first one running. A log with no entry gives no name: the view reports it and follows
	 * nothing, so its displays still learn that the host is starting.
	 */
	readonly observe: (observation: Observation) => Promise<void>;
	readonly close: () => Promise<void>;
};

/**
 * A display that is more than this many bytes behind is dropped. The browser's EventSource then connects again
 * by itself, and the new connection starts with a snapshot.
 */
const maxBufferedBytes = 1_048_576;

/**
 * Listens, and serves the app and the feed. Until the host hands out its net instance, a display learns that the
 * host is starting. The view only reads: it gets the committed state after each commit and replays the new log
 * entries, so nothing it does changes the instance. Its notes are stored by the host, not by the view.
 */
export async function openView(options: ViewOptions): Promise<ServedView> {
	const feed = createLiveFeed(options.clock);
	const server = await openViewServer({ port: options.port, app: options.app, feed, maxBufferedBytes });
	let stopFollowing = (): void => undefined;
	return {
		url: `http://127.0.0.1:${String(server.port)}/`,
		note: feed.note,
		restoreNotes: feed.restoreNotes,
		observe: async ({ net, read, subscribe }) => {
			const first = (await read()).log[0];
			if (first === undefined) {
				options.report(new Error("The log of the net instance has no entry, so the view cannot name the instance"));
				return;
			}
			// The feed's `emit` goes to the follower before the feed has the follower's snapshot. No message can come
			// between the two: `followLog` reads for the first time in a microtask, and `setSnapshot` runs before that,
			// in this same turn.
			const follower = followLog({
				net,
				// A state keeps the time of its first entry over every run of the host, and another state has another.
				instance: `${options.statePath}@${String(first.at)}`,
				title: basename(options.file),
				source: `The running host of ${options.file}`,
				read,
				subscribe,
				emit: feed.emit,
				report: options.report,
			});
			feed.setSnapshot(follower.snapshot);
			stopFollowing = follower.stop;
		},
		close: async () => {
			stopFollowing();
			await server.close();
		},
	};
}
