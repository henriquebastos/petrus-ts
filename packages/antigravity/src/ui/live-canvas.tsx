import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	AuthoredFold,
	AuthoredProjector,
	LiveMessage,
	LiveView,
	NetLayout,
	Recording,
} from "@petrus/net-view-model";
import {
	applyLive,
	createAuthoredProjector,
	emptyLiveView,
	readLiveMessage,
	remapAuthoredNotes,
} from "@petrus/net-view-model";
import { layoutNet } from "@petrus/net-layout";
import type {
	ClockText,
	PendingOperation,
	PlayTimer,
	ProjectionNavigation,
	ViewerActions,
} from "@petrus/net-viewer-react";
import { Viewer } from "@petrus/net-viewer-react";
import { pendingOperationsOf, suggestedCeiling } from "./pending.ts";
import type { Bridge, OpenEvents } from "./seams.ts";
import type { Commands, FeedState } from "./use-panel-data.ts";
import type { WireFaultedOp, WireInstanceSnapshot } from "./wire.ts";

type ViewMode = "authored" | "runtime";

/** A text of the feed that is no live message ends the view as a failure of the feed, which the canvas shows. */
function liveMessageOf(data: string): LiveMessage {
	try {
		return readLiveMessage(JSON.parse(data));
	} catch (error) {
		return { type: "failed", message: String(error) };
	}
}

type Feed = { readonly view: LiveView; readonly connection: FeedState };

/**
 * Follows the live feed at `path`. A message that does not follow the held view (`resync`) opens the feed anew,
 * and so does `reconnect`; neither empties the view, so the new feed's snapshot applies to what it holds.
 */
function useLiveFeed(openEvents: OpenEvents, path: string): Feed & { readonly reconnect: () => void } {
	// The listener applies each message to the one before, also when two arrive between renders: it reads a ref.
	const held = useRef(emptyLiveView);
	const [feed, setFeed] = useState<Feed>({ view: emptyLiveView, connection: "connecting" });
	const [attempt, setAttempt] = useState(0);
	const reconnect = useCallback((): void => {
		setFeed((before) => ({ ...before, connection: "connecting" }));
		setAttempt((made) => made + 1);
	}, []);
	useEffect(
		() =>
			openEvents(path, {
				message: (data) => {
					const next = applyLive(held.current, liveMessageOf(data));
					if (next === "resync") {
						reconnect();
						return;
					}
					held.current = next;
					setFeed({ view: next, connection: "live" });
				},
				error: () => {
					setFeed((before) => ({ ...before, connection: "offline" }));
				},
			}),
		[openEvents, path, attempt, reconnect],
	);
	return { ...feed, reconnect };
}

type FoldCache = {
	readonly topologyKey: string;
	readonly projector: AuthoredProjector;
	readonly fold: AuthoredFold;
	readonly sourceFrames: Recording["frames"];
};

function canAppendFrames(cache: FoldCache, topologyKey: string, frames: Recording["frames"]): boolean {
	if (cache.topologyKey !== topologyKey) return false;
	const processed = cache.fold.counts.length - 1;
	if (frames.length < processed) return false;
	return processed === 0 || frames[processed - 1] === cache.sourceFrames[processed - 1];
}

function advanceFoldCache(cache: FoldCache | null, recording: Recording): FoldCache {
	const topologyKey = JSON.stringify([recording.nodes, recording.arcs]);
	if (cache !== null && canAppendFrames(cache, topologyKey, recording.frames)) {
		const processed = cache.fold.counts.length - 1;
		const fold = cache.projector.foldFrames(cache.fold, recording.frames.slice(processed));
		return { ...cache, fold, sourceFrames: recording.frames };
	}
	const projector = createAuthoredProjector(recording);
	const fold = projector.foldFrames(projector.initial, recording.frames);
	return { topologyKey, projector, fold, sourceFrames: recording.frames };
}

type AuthoredResult = {
	readonly view: LiveView;
	readonly runtimeIndexes: readonly number[];
};

/** Memoized incremental authored projection: recomputes only when recording or notes change. */
function useAuthoredView(runtimeView: LiveView): AuthoredResult {
	const cache = useRef<FoldCache | null>(null);
	const { recording, notes } = runtimeView;
	const folded = useMemo(() => {
		if (recording === null) return null;
		const next = advanceFoldCache(cache.current, recording);
		cache.current = next;
		return next;
	}, [recording]);
	const remappedNotes = useMemo(
		() => (folded === null ? notes : remapAuthoredNotes(notes, folded.fold.counts)),
		[folded, notes],
	);
	return useMemo(() => {
		if (recording === null || folded === null) return { view: runtimeView, runtimeIndexes: [] };
		return {
			view: {
				...runtimeView,
				recording: {
					...recording,
					nodes: folded.projector.graph.nodes,
					arcs: folded.projector.graph.arcs,
					frames: folded.fold.frames,
					committedMarking: folded.projector.filterMarking(recording.committedMarking),
				},
				notes: remappedNotes,
			},
			runtimeIndexes: folded.fold.runtimeIndexes,
		};
	}, [runtimeView, recording, folded, remappedNotes]);
}

type Laid =
	| { readonly identity: string; readonly layout: NetLayout }
	| { readonly identity: string; readonly problem: string };

/** Lays out each topology once and caches it per identity so toggling Authored/Runtime is instant. */
function useNetLayout(view: LiveView): Laid | undefined {
	const { recording } = view;
	const identity = recording === null ? null : JSON.stringify([view.instance, recording.nodes, recording.arcs]);
	const latest = useRef<Recording | null>(recording);
	latest.current = recording;
	const cache = useRef(new Map<string, Laid>());
	const [, setRevision] = useState(0);
	useEffect(() => {
		const graph = latest.current;
		if (identity === null || graph === null || cache.current.has(identity)) return undefined;
		let wanted = true;
		layoutNet(graph).then(
			(layout) => {
				cache.current.set(identity, { identity, layout });
				if (wanted) setRevision((count) => count + 1);
			},
			(error: unknown) => {
				cache.current.set(identity, { identity, problem: String(error) });
				if (wanted) setRevision((count) => count + 1);
			},
		);
		return () => {
			wanted = false;
		};
	}, [identity]);
	return identity === null ? undefined : cache.current.get(identity);
}

/** Why the canvas shows no net: a failure of the feed, or of the layout; `null` when there is none. */
function problemOf(view: LiveView, laid: Laid | undefined): string | null {
	if (view.status.type === "failed") return view.status.message;
	return laid !== undefined && "problem" in laid ? laid.problem : null;
}

type ReadyView = {
	readonly instance: string | null;
	readonly recording: Recording;
	readonly notes: LiveView["notes"];
	readonly layout: NetLayout;
	readonly projection: ProjectionNavigation;
};

function runtimeIndexesFor(recording: Recording): readonly number[] {
	return recording.frames.map((_, index) => index);
}

function readyOf(view: LiveView, laid: Laid | undefined, projection: ProjectionNavigation): ReadyView | null {
	if (view.recording === null || laid === undefined || !("layout" in laid)) return null;
	return { instance: view.instance, recording: view.recording, notes: view.notes, layout: laid.layout, projection };
}

function pendingOf(input: CanvasInput): readonly PendingOperation[] {
	return input.snapshot === null ? [] : pendingOperationsOf(input.snapshot, input.faulted);
}

function waitHeading(connection: FeedState, view: LiveView): string {
	if (connection === "offline") return "The live feed does not answer";
	if (view.status.type === "starting") return "The host is starting…";
	return view.recording === null ? "Waiting for the net…" : "Laying out the net…";
}

function ReconnectButton({
	connection,
	reconnect,
}: {
	readonly connection: FeedState;
	readonly reconnect: () => void;
}): ReactElement | null {
	if (connection !== "offline") return null;
	return (
		<button type="button" className="header-button action-button" onClick={reconnect}>
			Reconnect
		</button>
	);
}

function ViewModeToggle({
	mode,
	onChange,
}: {
	readonly mode: ViewMode;
	readonly onChange: (next: ViewMode) => void;
}): ReactElement {
	return (
		<div className="view-mode-toggle" role="group" aria-label="Canvas projection">
			<button
				type="button"
				className="header-button"
				aria-pressed={mode === "authored"}
				onClick={() => {
					onChange("authored");
				}}
			>
				Authored
			</button>
			<button
				type="button"
				className="header-button"
				aria-pressed={mode === "runtime"}
				onClick={() => {
					onChange("runtime");
				}}
			>
				Runtime
			</button>
		</div>
	);
}

/** The viewer's header chip is live only while messages come and the host follows the instance. */
function viewerFeed(feed: Feed): "live" | "offline" {
	return feed.connection === "live" && feed.view.status.type === "following" ? "live" : "offline";
}

/** The canvas's controls send the operator's commands for this instance. */
function viewerActions(input: {
	readonly instanceId: number;
	readonly snapshot: WireInstanceSnapshot | null;
	readonly commands: Commands;
	readonly bridge: Bridge;
	readonly report: (error: string) => void;
}): ViewerActions {
	const { instanceId, snapshot, commands, bridge } = input;
	return {
		onDecide: ({ operationId, variant, note }) => {
			commands.decide({ instanceId, operationId, decision: { variant, note } });
		},
		onAbort: (operationId) => {
			commands.abort({ instanceId, operationId });
		},
		onResolve: ({ operationId, variant }) => {
			if (variant === undefined) input.report(`Resolve ${operationId} in Needs You: it needs a variant.`);
			else commands.resolve({ instanceId, operationId, result: { variant, value: null } });
		},
		onRaiseStartLimit:
			snapshot?.budget.paused === true
				? () => {
						commands.raiseStartLimit({ instanceId, ceiling: suggestedCeiling(snapshot.budget) });
					}
				: undefined,
		onOpenConversation:
			bridge.toggleConversation === undefined
				? undefined
				: (conversationId) => {
						bridge.toggleConversation?.(conversationId);
					},
	};
}

/** What the canvas of one instance needs besides the feed. */
type CanvasInput = {
	readonly instanceId: number;
	readonly openEvents: OpenEvents;
	readonly snapshot: WireInstanceSnapshot | null;
	readonly faulted: readonly WireFaultedOp[];
	readonly commands: Commands;
	readonly bridge: Bridge;
	readonly timer: PlayTimer;
	readonly clock: ClockText;
	readonly report: (error: string) => void;
};

function WaitScreen({
	connection,
	view,
	problem,
	toggle,
	reconnect,
}: {
	readonly connection: FeedState;
	readonly view: LiveView;
	readonly problem: string | null;
	readonly toggle: ReactElement;
	readonly reconnect: ReactElement;
}): ReactElement {
	return (
		<div className="canvas-wait">
			<h2>{problem === null ? waitHeading(connection, view) : "Cannot show this net"}</h2>
			{problem !== null && <p role="alert">{problem}</p>}
			{view.recording !== null && toggle}
			{reconnect}
		</div>
	);
}

/** Retains the last ready view of the same instance while another projection's layout finishes computing. */
function useStableReady(
	problem: string | null,
	nextReady: ReadyView | null,
	instance: string | null,
): ReadyView | null {
	const held = useRef<ReadyView | null>(null);
	if (problem !== null) {
		held.current = null;
		return null;
	}
	if (nextReady !== null) {
		held.current = nextReady;
		return nextReady;
	}
	return held.current?.instance === instance ? held.current : null;
}

function projectionOf(mode: ViewMode, view: LiveView, authoredIndexes: readonly number[]): ProjectionNavigation {
	const frameIndexes =
		mode === "authored" ? authoredIndexes : view.recording === null ? [] : runtimeIndexesFor(view.recording);
	return { mode, frameIndexes };
}

/** One instance's canvas. The panel mounts it anew for each instance, so no view of another instance leaks in. */
function InstanceCanvas(input: CanvasInput): ReactElement {
	const feed = useLiveFeed(input.openEvents, `api/events/live/${String(input.instanceId)}`);
	const [viewMode, setViewMode] = useState<ViewMode>("authored");
	const authored = useAuthoredView(feed.view);
	const displayedView = viewMode === "authored" ? authored.view : feed.view;
	const projection = useMemo(
		() => projectionOf(viewMode, displayedView, authored.runtimeIndexes),
		[viewMode, displayedView, authored.runtimeIndexes],
	);
	const laid = useNetLayout(displayedView);
	const problem = problemOf(displayedView, laid);
	const ready = useStableReady(problem, readyOf(displayedView, laid, projection), displayedView.instance);
	const reconnect = <ReconnectButton connection={feed.connection} reconnect={feed.reconnect} />;
	const toggle = <ViewModeToggle mode={viewMode} onChange={setViewMode} />;
	if (ready === null) {
		return (
			<WaitScreen
				connection={feed.connection}
				view={displayedView}
				problem={problem}
				toggle={toggle}
				reconnect={reconnect}
			/>
		);
	}
	return (
		<Viewer
			key={ready.instance ?? "live"}
			recording={ready.recording}
			layout={ready.layout}
			timer={input.timer}
			feed={viewerFeed(feed)}
			notes={ready.notes}
			clock={input.clock}
			projection={ready.projection}
			toolbar={
				<>
					{toggle}
					{reconnect}
				</>
			}
			pending={pendingOf(input)}
			actions={viewerActions(input)}
		/>
	);
}

/** Live Canvas: the net of the selected instance, following its commits, with the operator's controls on it. */
export function LiveCanvas(
	input: Omit<CanvasInput, "instanceId"> & { readonly instanceId: number | null },
): ReactElement {
	if (input.instanceId === null) {
		return <p className="empty">Select an instance in Instances to follow its net.</p>;
	}
	return <InstanceCanvas key={input.instanceId} {...input} instanceId={input.instanceId} />;
}
