import type { Net } from "@petrus/petri-net";
import type { LiveMessage, Recording, ViewFrame } from "@petrus/net-view-model";
import { projectNet } from "@petrus/net-view-model";
import type { SnapshotRevision } from "./replay.ts";
import { checkSnapshotGraphVersion, frameFromSnapshot } from "./replay.ts";

/** Default bounded live frame window kept in memory by a follower. */
export const DEFAULT_MAX_LIVE_FRAMES = 500;

/** What a follower needs of the host of a running net instance. */
export type FollowOptions = {
	readonly net: Net;
	readonly instance: string;
	readonly title: string;
	readonly source: string;
	readonly graphVersion?: string | undefined;
	/** Maximum number of frames retained in live memory. Defaults to 500. */
	readonly maxFrames?: number | undefined;
	/** Reads the latest committed snapshot (and optional exact revision sequence). */
	readonly read: () => Promise<SnapshotRevision>;
	/**
	 * Optional revision pager returning all persisted revisions strictly after `afterSeq` (or initial revisions when
	 * `afterSeq` is `undefined`). Every returned revision must carry a numeric `seq`.
	 */
	readonly readSince?:
		| ((afterSeq: number | undefined) => Promise<readonly (SnapshotRevision & { readonly seq: number })[]>)
		| undefined;
	/** Calls `wake` after each commit that may have changed the instance; returns unsubscribe. */
	readonly subscribe: (wake: () => void) => () => void;
	readonly emit: (message: LiveMessage) => void;
	readonly report: (error: unknown) => void;
};

/** Snapshot and lifecycle handle of a live instance follower. */
export type Follower = {
	readonly snapshot: () => LiveMessage;
	readonly refresh: () => void;
	readonly stop: () => void;
};

function makePlaceholderInitial(): ViewFrame {
	return {
		kind: "initial",
		label: "Initial marking",
		at: null,
		binding: {},
		marking: {},
		enabled: [],
		inFlight: [],
	};
}

function messageOf(error: unknown): string {
	try {
		if (error instanceof Error) {
			const msg: unknown = error.message;
			return typeof msg === "string" ? msg : "error without string message";
		}
		return typeof error === "string" ? error : String(error);
	} catch {
		return "unprintable error";
	}
}

function swallowRejectedThenable(outcome: unknown): void {
	if (outcome !== undefined) {
		Promise.resolve(outcome).then(
			() => undefined,
			() => undefined,
		);
	}
}

/**
 * Follows a running net instance using self-contained revision snapshots without replaying a log or calling net
 * expressions. Pages intervening revisions via `readSince` when supplied, verifies pinned `graphVersion`, keeps live
 * memory bounded to `maxFrames`, and resyncs via full `recording` messages after errors or window trimming.
 */
export function followInstance(options: FollowOptions): Follower {
	const graph = projectNet(options.net);
	const maxFrames = Math.max(1, options.maxFrames ?? DEFAULT_MAX_LIVE_FRAMES);
	let pinnedGraphVersion = options.graphVersion;
	let placeholder = true;
	let frames: ViewFrame[] = [makePlaceholderInitial()];
	let lastKey: string | undefined;
	let lastSeq: number | undefined;
	let livePosition = 0;
	let failed: string | null = null;
	let pending = false;
	let reading = false;
	let stopped = false;

	function invokeCallback<T>(fn: (arg: T) => unknown, arg: T): void {
		try {
			swallowRejectedThenable(fn(arg));
		} catch {
			// Host callback errors must not break the follower loop.
		}
	}

	function safely(call: () => unknown): void {
		try {
			swallowRejectedThenable(call());
		} catch {
			// Host callback errors must not break the follower loop.
		}
	}

	function recordingFor(window: readonly ViewFrame[], version: string | undefined): Recording {
		const last = window.at(-1) ?? makePlaceholderInitial();
		return {
			format: "petrus-recording-2",
			title: options.title,
			source: options.source,
			...(version === undefined ? {} : { graphVersion: version }),
			...graph,
			frames: window,
			committedMarking: last.marking,
			committedInFlight: last.inFlight,
		};
	}

	function fullRecording(window: readonly ViewFrame[], version: string | undefined): LiveMessage {
		return structuredClone({
			type: "recording",
			instance: options.instance,
			recording: recordingFor(window, version),
		});
	}

	function snapshot(): LiveMessage {
		return failed === null ? fullRecording(frames, pinnedGraphVersion) : { type: "failed", message: failed };
	}

	function recordFailure(error: unknown): void {
		const message = messageOf(error);
		if (failed === message) return;
		failed = message;
		invokeCallback(options.report, error);
		invokeCallback(options.emit, { type: "failed", message });
	}

	function validatePagedSeq(seq: number | undefined, prev: number): number {
		if (seq === undefined || !Number.isSafeInteger(seq) || seq < 1) {
			throw new Error(`readSince returned invalid revision seq ${String(seq)}`);
		}
		if (seq <= prev) {
			throw new Error(`readSince returned non-advancing revision seq ${String(seq)} after ${String(prev)}`);
		}
		return seq;
	}

	function nextPinnedVersion(current: string | undefined, rev: SnapshotRevision): string | undefined {
		checkSnapshotGraphVersion(rev.snapshot, current);
		return current === undefined && rev.snapshot.graphVersion !== "" ? rev.snapshot.graphVersion : current;
	}

	function validateBatch(batch: readonly SnapshotRevision[], requireSeq: boolean): string | undefined {
		let prev = lastSeq ?? 0;
		let candidateVersion = pinnedGraphVersion;
		for (const rev of batch) {
			if (requireSeq) {
				prev = validatePagedSeq(rev.seq, prev);
			}
			candidateVersion = nextPinnedVersion(candidateVersion, rev);
		}
		return candidateVersion;
	}

	function repeated(seq: number | undefined, key: string | undefined): boolean {
		if (key === undefined) return false;
		if (seq !== undefined && lastSeq !== undefined) return seq === lastSeq;
		return key === lastKey;
	}

	function applyRevisions(batch: readonly SnapshotRevision[], requireSeq: boolean): void {
		const nextVersion = validateBatch(batch, requireSeq);
		const newest = batch.at(-1);
		if (newest === undefined) {
			recoverWithoutNewFrame();
			return;
		}
		const key = requireSeq ? undefined : JSON.stringify(newest.snapshot);
		if (repeated(newest.seq, key)) {
			recoverWithoutNewFrame(newest.seq);
			return;
		}
		const added = batch.map(({ snapshot: snap, seq }, index) => {
			const frame = frameFromSnapshot(snap, seq);
			return requireSeq ? frame : { ...frame, livePosition: livePosition + index + 1 };
		});
		const window = nextWindow(added);
		// A subscriber copy can fail even for a valid frame. Publish the window and cursor together only after it succeeds.
		const message = prepareMessage(window, added, nextVersion);
		lastSeq = newest.seq;
		lastKey = key;
		livePosition += added.length;
		frames = window;
		placeholder = false;
		failed = null;
		pinnedGraphVersion = nextVersion;
		invokeCallback(options.emit, message);
	}

	function nextWindow(added: readonly ViewFrame[]): ViewFrame[] {
		return placeholder ? added.slice(-maxFrames) : [...frames, ...added].slice(-maxFrames);
	}

	function prepareMessage(
		window: readonly ViewFrame[],
		added: readonly ViewFrame[],
		version: string | undefined,
	): LiveMessage {
		const last = added.at(-1);
		if (placeholder || failed !== null || frames.length + added.length > maxFrames || last === undefined) {
			return fullRecording(window, version);
		}
		return structuredClone({
			type: "frames",
			from: frames.length,
			frames: added,
			committedMarking: last.marking,
			committedInFlight: last.inFlight,
		});
	}

	function withRecoveredSequence(seq: number | undefined): ViewFrame[] {
		const tail = frames.at(-1);
		if (seq === undefined || lastSeq !== undefined || tail === undefined) return frames;
		return [...frames.slice(0, -1), { ...tail, seq }];
	}

	function recoverWithoutNewFrame(seq?: number): void {
		const window = withRecoveredSequence(seq);
		if (window === frames && failed === null) return;
		const message = fullRecording(window, pinnedGraphVersion);
		frames = window;
		lastSeq = seq ?? lastSeq;
		failed = null;
		invokeCallback(options.emit, message);
	}

	function isStopped(): boolean {
		return stopped;
	}

	async function drainPagedRevisions(readSince: NonNullable<FollowOptions["readSince"]>): Promise<void> {
		while (!isStopped()) {
			const beforeSeq = lastSeq;
			const batch = await readSince(beforeSeq);
			if (isStopped()) return;
			applyRevisions(batch, true);
			if (batch.length === 0 || lastSeq === beforeSeq) return;
		}
	}

	async function readOnce(): Promise<void> {
		try {
			if (options.readSince !== undefined) {
				await drainPagedRevisions(options.readSince);
				return;
			}
			const revision = await options.read();
			if (!stopped) applyRevisions([revision], false);
		} catch (error) {
			if (!stopped) recordFailure(error);
		}
	}

	async function drain(): Promise<void> {
		reading = true;
		try {
			while (pending && !stopped) {
				pending = false;
				await readOnce();
			}
		} finally {
			reading = false;
		}
	}

	function wake(): void {
		if (stopped) return;
		pending = true;
		if (!reading) {
			queueMicrotask(() => {
				if (!stopped && pending && !reading) {
					void drain();
				}
			});
		}
	}

	const unsubscribe = options.subscribe(wake);
	wake();

	return {
		snapshot,
		refresh: () => {
			wake();
		},
		stop: () => {
			if (stopped) return;
			stopped = true;
			safely(unsubscribe);
		},
	};
}
