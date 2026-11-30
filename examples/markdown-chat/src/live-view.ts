import { basename } from "node:path";
import type { Clock } from "@petrus/runtime";
import { followLog } from "@petrus/runtime-replay";
import type { Observation } from "./host.ts";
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
	/** The path of the state. With the time of the first log entry it names the net instance. */
	readonly state: string;
	readonly clock: Clock;
	/** Gets the error when the view cannot follow the net instance truly. The host goes on. */
	readonly report: (error: unknown) => void;
};

/** The live view of one host: a page on this machine that shows the net instance and follows its commits. */
export type View = {
	readonly url: string;
	/** A line of the host's log, for the displays. */
	readonly note: (line: string) => void;
	/** Starts to follow the net instance. The host calls it once its instance has its first token. */
	readonly observe: (observation: Observation) => Promise<void>;
	readonly close: () => Promise<void>;
};

/** A display that reads slower than this many bytes behind is dropped, and connects again for a snapshot. */
const maxBufferedBytes = 1_048_576;

/**
 * Listens, and serves the app and the feed. Until the host hands out its net instance, a display learns that the
 * host is starting. The view only reads: it gets the committed state after each commit and replays the new log
 * entries, so nothing it does changes the instance.
 */
export async function openView(options: ViewOptions): Promise<View> {
	const feed = createLiveFeed(options.clock);
	const server = await openViewServer({ port: options.port, app: options.app, feed, maxBufferedBytes });
	let stopFollowing = (): void => undefined;
	return {
		url: `http://127.0.0.1:${String(server.port)}/`,
		note: feed.note,
		observe: async ({ net, read, subscribe }) => {
			const { log } = await read();
			const follower = followLog({
				net,
				// A state keeps the time of its first entry over every start of the host, and another state has another.
				instance: `${options.state}@${String(log[0]?.at)}`,
				title: basename(options.file),
				source: `The running host of ${options.file}`,
				read,
				subscribe,
				emit: feed.emit,
				report: options.report,
			});
			feed.follow(follower.snapshot);
			stopFollowing = follower.stop;
		},
		close: async () => {
			stopFollowing();
			await server.close();
		},
	};
}
