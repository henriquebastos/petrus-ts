import type { Marking, Net } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { LiveMessage, Recording, ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { projectNet } from "@petrus/net-view-model";
import type { NetInstanceState } from "@petrus/runtime";
import type { ReplayInFlight } from "./replay.ts";
import { replay, replayFrom } from "./replay.ts";

/** What a follower needs of the host of a running net instance. */
export type FollowOptions = {
	/** The net that the instance runs. The replay looks up in it the transition of each occurrence of the log. */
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

/**
 * `snapshot` is what a display gets first: the recording so far, or the failure. `stop` ends the following: a read
 * that still runs emits nothing and reports nothing, also when it rejects.
 */
export type Follower = { readonly snapshot: () => LiveMessage; readonly stop: () => void };

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * One text for a marking: the sorted keys of the tokens of each place that holds one. Two markings have the same
 * text when they are equal as multisets, whatever the order of their tokens.
 */
function multisetKey(marking: Marking): string {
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
 * The replay of a log that a read has checked. `frames` are those of `replay` for that log, so one more than its
 * entries, and `marking` is the replayed marking after the last. At that read it was the committed marking,
 * `committed`, as multisets.
 */
type CheckedReplay = {
	readonly frames: readonly ViewFrame[];
	readonly marking: Marking;
	readonly inFlight: readonly ReplayInFlight[];
	readonly committed: ViewMarking;
};

/**
 * Follows the log of a running net instance. Each wake asks for one read of the committed state; reads run one at
 * a time, after the wake has returned, and wakes during a read give one more read. A read replays only the log
 * entries after the ones that a read before it has checked, and emits their frames when the replayed marking is
 * the committed one.
 *
 * It emits no frame that it could not check, and it keeps none: a frame is kept, and reaches a display, only
 * from a read whose replay ended at the committed marking. The one frame that no read checks is the first: until
 * a read has agreed, `snapshot` gives the recording of an empty log, which is the frame of the empty marking
 * with an empty committed marking.
 *
 * When a read rejects, the replay throws, or the replayed marking differs from the committed one (as after an
 * edit of the net's code between two starts of its host), it emits `failed` once and reports the error. It
 * keeps nothing of that read: the next read replays again from the last one that agreed, and when it agrees it
 * emits a whole recording. After a read that rejected, that is the next read that succeeds. A replay that threw
 * throws again at the same entry, and one that differed differs again, while the log and the net stay as they
 * are: as a rule those two failures last until the host starts again. Nothing it does throws into the host, and
 * it leaves no rejection unhandled.
 */
export function followLog(options: FollowOptions): Follower {
	const { net } = options;
	const graph = projectNet(net);
	// Replaced only by a read that agreed. Until one has, it is the replay of an empty log, which no read checked.
	let checked: CheckedReplay = { frames: replay(net, []), marking: {}, inFlight: [], committed: {} };
	let failed: string | null = null;
	let pending = false;
	let reading = false;
	let stopped = false;

	/** The host's callbacks are not this module's code: a throw of one must not end the following. */
	function safely(call: () => void): void {
		try {
			call();
		} catch {
			// The throw is dropped, of `emit` as of `report`. It is an error of the host's code and no failure of
			// the replay, and for a throw of `report` no callback is left to tell it to.
		}
	}

	function recording(): Recording {
		return {
			format: "petrus-recording-2",
			title: options.title,
			source: options.source,
			...graph,
			frames: checked.frames,
			committedMarking: checked.committed,
			committedInFlight: checked.inFlight,
		};
	}

	function snapshot(): LiveMessage {
		return failed === null
			? { type: "recording", instance: options.instance, recording: recording() }
			: { type: "failed", message: failed };
	}

	/**
	 * The checked replay after one read of the committed state: the entries after the checked ones, replayed from
	 * the checked marking. It throws when the read cannot be checked or does not agree, and `checked` then stays.
	 */
	function checkedAfter(state: NetInstanceState): CheckedReplay {
		// The first frame is of no entry.
		const entries = checked.frames.length - 1;
		if (state.log.length < entries) throw new Error("The log is shorter than the part already replayed");
		const added = replayFrom(net, checked.marking, state.log.slice(entries), checked.inFlight, entries);
		if (multisetKey(added.marking) !== multisetKey(state.marking)) {
			throw new Error("Replay differs from the committed marking");
		}
		// `concat` and no call that takes the frames as arguments: one read may add more than a call takes.
		return {
			frames: checked.frames.concat(added.frames),
			marking: added.marking,
			inFlight: added.inFlight,
			committed: viewMarking(state.marking),
		};
	}

	/** A read that ends after `stop` is no failure: its host is closing, and nobody follows. */
	function fail(error: unknown): void {
		if (failed !== null || stopped) return;
		failed = messageOf(error);
		const update: LiveMessage = { type: "failed", message: failed };
		safely(() => {
			options.emit(update);
		});
		safely(() => {
			options.report(error);
		});
	}

	/**
	 * Ends a failure after a read that agrees. The displays hold no frame that they may show, so they get the whole
	 * recording.
	 */
	function recover(): LiveMessage {
		failed = null;
		return snapshot();
	}

	/** The frames that a read added, for displays that hold the ones before `from`. Nothing when it added none. */
	function framesMessage(from: number): LiveMessage | undefined {
		const added = checked.frames.slice(from);
		return added.length === 0
			? undefined
			: {
					type: "frames",
					from,
					frames: added,
					committedMarking: checked.committed,
					committedInFlight: checked.inFlight,
				};
	}

	/** Replays what one read of the committed state adds to the log, checks it, and emits it. */
	function replayRead(state: NetInstanceState): void {
		const from = checked.frames.length;
		checked = checkedAfter(state);
		const update = failed === null ? framesMessage(from) : recover();
		if (update !== undefined) {
			safely(() => {
				options.emit(update);
			});
		}
	}

	async function readOnce(): Promise<void> {
		try {
			const state = await options.read();
			if (!stopped) replayRead(state);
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
