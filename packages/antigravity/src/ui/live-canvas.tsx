import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveMessage, LiveView, NetLayout, Recording, ViewFrame } from "@petrus/net-view-model";
import { applyLive, emptyLiveView, readLiveMessage } from "@petrus/net-view-model";
import { layoutNet } from "@petrus/net-layout";
import type { ClockText, PendingOperation, PlayTimer, ViewerActions } from "@petrus/net-viewer-react";
import { Viewer } from "@petrus/net-viewer-react";
import { RevisionSeek } from "./revision-seek.tsx";
import type { ControlApi } from "./api.ts";
import { pendingOperationsOf, requiresValue, suggestedCeiling } from "./pending.ts";
import type { Bridge, OpenEvents } from "./seams.ts";
import type { Commands, FeedState } from "./use-panel-data.ts";
import type { WireFaultedOp, WireInstanceSnapshot } from "./wire.ts";

/** A text of the feed that is no live message ends the view as a failure of the feed, which the canvas shows. */
function liveMessageOf(data: string): LiveMessage {
	try {
		const message = readLiveMessage(JSON.parse(data));
		return isPlaceholder(message) ? { type: "starting" } : message;
	} catch (error) {
		return { type: "failed", message: String(error) };
	}
}

function isPlaceholder(message: LiveMessage): boolean {
	if (message.type !== "recording" || message.recording.frames.length !== 1) return false;
	const first = message.recording.frames[0];
	return first?.at === null && first.seq === undefined;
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

type Laid =
	| { readonly identity: string; readonly layout: NetLayout }
	| { readonly identity: string; readonly problem: string };

function useNetLayout(view: LiveView): Laid | undefined {
	const { recording } = view;
	const identity = recording === null ? null : JSON.stringify([view.instance, recording.nodes, recording.arcs]);
	const latest = useRef(recording);
	latest.current = recording;
	const [laid, setLaid] = useState<Laid>();
	useEffect(() => {
		const graph = latest.current;
		if (identity === null || graph === null) return undefined;
		let wanted = true;
		void layoutNet(graph).then(
			(layout) => {
				if (wanted) setLaid({ identity, layout });
			},
			(error: unknown) => {
				if (wanted) setLaid({ identity, problem: String(error) });
			},
		);
		return () => {
			wanted = false;
		};
	}, [identity]);
	return laid?.identity === identity ? laid : undefined;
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
};

function readyOf(view: LiveView, laid: Laid | undefined): ReadyView | null {
	if (view.recording === null || laid === undefined || !("layout" in laid)) return null;
	return { instance: view.instance, recording: view.recording, notes: view.notes, layout: laid.layout };
}

function pendingOf(input: CanvasInput, nodes: Recording["nodes"]): readonly PendingOperation[] {
	return input.snapshot === null ? [] : pendingOperationsOf(input.snapshot, input.faulted, nodes);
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
			const op = snapshot?.pendingOps.find((entry) => entry.operationId === operationId);
			if (op !== undefined && requiresValue(op, variant)) {
				input.report(`Choose ${variant} in Needs You to supply its JSON value.`);
				return;
			}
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
	readonly api: ControlApi;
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
	reconnect,
}: {
	readonly connection: FeedState;
	readonly view: LiveView;
	readonly problem: string | null;
	readonly reconnect: ReactElement;
}): ReactElement {
	return (
		<div className="canvas-wait">
			<h2>{problem === null ? waitHeading(connection, view) : "Cannot show this net"}</h2>
			{problem !== null && <p role="alert">{problem}</p>}
			{reconnect}
		</div>
	);
}

/** One instance's canvas. The panel mounts it anew for each instance, so no view of another instance leaks in. */
function InstanceCanvas(input: CanvasInput): ReactElement {
	const [selected, select] = useState<ViewFrame>();
	const feed = useLiveFeed(input.openEvents, `api/events/live/${String(input.instanceId)}`);
	const laid = useNetLayout(feed.view);
	const problem = problemOf(feed.view, laid);
	const ready = problem === null ? readyOf(feed.view, laid) : null;
	const reconnect = <ReconnectButton connection={feed.connection} reconnect={feed.reconnect} />;
	if (ready === null) {
		return <WaitScreen connection={feed.connection} view={feed.view} problem={problem} reconnect={reconnect} />;
	}
	const seek = (
		<RevisionSeek
			api={input.api}
			instanceId={input.instanceId}
			recording={ready.recording}
			selected={selected}
			select={select}
			report={input.report}
		/>
	);
	return (
		<CanvasViewer
			ready={ready}
			input={input}
			feed={feed}
			selected={selected}
			toolbar={
				<>
					{seek}
					{reconnect}
				</>
			}
		/>
	);
}

function displayedRecording(live: Recording, selected: ViewFrame | undefined): Recording {
	if (selected === undefined) return live;
	return { ...live, title: `${live.title} · revision ${String(selected.seq)}`, frames: [selected] };
}

function CanvasViewer({
	ready,
	input,
	feed,
	selected,
	toolbar,
}: {
	readonly ready: ReadyView;
	readonly input: CanvasInput;
	readonly feed: Feed;
	readonly selected: ViewFrame | undefined;
	readonly toolbar: ReactElement;
}): ReactElement {
	const historical = selected !== undefined;
	const recording = displayedRecording(ready.recording, selected);
	return (
		<Viewer
			key={historical ? "historical" : "live"}
			recording={recording}
			layout={ready.layout}
			timer={input.timer}
			feed={historical ? undefined : viewerFeed(feed)}
			notes={historical ? [] : ready.notes}
			clock={input.clock}
			toolbar={toolbar}
			{...(historical ? {} : { pending: pendingOf(input, recording.nodes), actions: viewerActions(input) })}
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
