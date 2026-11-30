import type { Marking, Net } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { LiveMessage, Recording, ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { inspectMarking, projectNet } from "@petrus/net-view-model";
import type { NetInstanceState } from "@petrus/runtime";
import { replayEntry } from "./replay.ts";

/** What a follower needs of the host of a running net instance. */
export type FollowOptions = {
	/** The executable net: `runtime.net`, which the log names. */
	readonly net: Net;
	/** Names the net instance over restarts of its host, and differs between instances. */
	readonly instance: string;
	readonly title: string;
	readonly source: string;
	/** The committed state of the instance. */
	readonly read: () => Promise<NetInstanceState>;
	/**
	 * Calls `wake` after each commit that can have changed the instance, and returns the function that ends this.
	 * The host may call `wake` where it must not block or read, as inside the commit itself.
	 */
	readonly subscribe: (wake: () => void) => () => void;
	/** Gets each message for the displays that follow now. */
	readonly emit: (message: LiveMessage) => void;
	/** Gets the error of each failure, once. */
	readonly report: (error: unknown) => void;
};

/** `snapshot` is what a display gets first: the recording so far, or the failure. `stop` ends the following. */
export type Follower = { readonly snapshot: () => LiveMessage; readonly stop: () => void };

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The keys of the tokens of each place that holds one, sorted: equal for markings that are equal as multisets. */
function multisets(marking: Marking): string {
	const places = Object.entries(marking)
		.filter(([, tokens]) => tokens.length > 0)
		.map(([place, tokens]) => [place, tokens.map(tokenKey).sort()] as const)
		.sort(([first], [second]) => (first < second ? -1 : 1));
	return JSON.stringify(places);
}

function viewMarking(marking: Marking): ViewMarking {
	return Object.fromEntries(Object.entries(marking).map(([place, tokens]) => [place, [...tokens]]));
}

/**
 * Follows the log of a running net instance. Each wake asks for one read of the committed state; reads run one at
 * a time, after the wake has returned, and wakes during a read give one more read. A read replays only the log
 * entries it has not seen, and emits their frames when the replayed marking is the committed one.
 *
 * It emits no frame that it could not check. When a read rejects, the replay throws, or the replayed marking
 * differs from the committed one (as after an edit of the net's code between two starts of its host), it emits
 * `failed` once and reports the error. The next read that agrees emits a whole recording. Nothing it does throws
 * into the host, and it leaves no rejection unhandled.
 */
export function followLog(options: FollowOptions): Follower {
	const { net } = options;
	const graph = projectNet(net);
	const frames: ViewFrame[] = [inspectMarking(net, {})];
	let marking: Marking = {};
	let seen = 0;
	let committed: ViewMarking = {};
	let failed: string | null = null;
	let pending = false;
	let reading = false;
	let stopped = false;

	/** The host's callbacks are not this module's code: a throw of one must not end the following. */
	function safely(call: () => void): void {
		try {
			call();
		} catch {
			// Nothing is left to tell: the callback that would report it is the one that threw.
		}
	}

	function recording(): Recording {
		return {
			format: "petrus-recording-1",
			title: options.title,
			source: options.source,
			...graph,
			frames: [...frames],
			committedMarking: committed,
		};
	}

	function snapshot(): LiveMessage {
		return failed === null
			? { type: "recording", instance: options.instance, recording: recording() }
			: { type: "failed", message: failed };
	}

	/** Replays the entries after the ones seen. A throw leaves the frames and the marking as they were. */
	function advance(state: NetInstanceState): readonly ViewFrame[] {
		if (state.log.length < seen) throw new Error("The log is shorter than the part already replayed");
		let next = marking;
		const added = state.log.slice(seen).map((entry) => {
			const replayed = replayEntry(net, next, entry);
			next = replayed.marking;
			return replayed.frame;
		});
		frames.push(...added);
		marking = next;
		seen = state.log.length;
		return added;
	}

	function fail(error: unknown): void {
		if (failed !== null) return;
		failed = messageOf(error);
		const update: LiveMessage = { type: "failed", message: failed };
		safely(() => {
			options.emit(update);
		});
		safely(() => {
			options.report(error);
		});
	}

	/** What the displays get after a read that agrees: the whole recording after a failure, else the new frames. */
	function agreed(from: number, added: readonly ViewFrame[]): LiveMessage | undefined {
		if (failed !== null) {
			failed = null;
			return snapshot();
		}
		return added.length === 0 ? undefined : { type: "frames", from, frames: added, committedMarking: committed };
	}

	function follow(state: NetInstanceState): void {
		const from = frames.length;
		const added = advance(state);
		if (multisets(marking) !== multisets(state.marking)) {
			throw new Error("Replay differs from the committed marking");
		}
		committed = viewMarking(state.marking);
		const update = agreed(from, added);
		if (update !== undefined) {
			safely(() => {
				options.emit(update);
			});
		}
	}

	async function readOnce(): Promise<void> {
		try {
			const state = await options.read();
			if (!stopped) follow(state);
		} catch (error) {
			fail(error);
		}
	}

	async function drain(): Promise<void> {
		while (pending && !stopped) {
			pending = false;
			await readOnce();
		}
		reading = false;
	}

	function wake(): void {
		pending = true;
		if (reading || stopped) return;
		reading = true;
		// The read starts in a microtask, after the caller of this wake has returned. `drain` cannot reject.
		void Promise.resolve().then(drain);
	}

	const unsubscribe = options.subscribe(wake);
	wake();
	return {
		snapshot,
		stop: () => {
			stopped = true;
			unsubscribe();
		},
	};
}
