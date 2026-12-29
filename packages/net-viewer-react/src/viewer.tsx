import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import type { NetLayout, Recording, ViewFrame, ViewNote } from "@petrus/net-view-model";
import type { NodeActionContext, PendingOperation, ViewerActions } from "./actions.tsx";
import { PendingOperationList, RailActionsBar } from "./actions.tsx";
import type { ClockText } from "./clock-text.ts";
import { tickText } from "./clock-text.ts";
import type { PulseEvent } from "./graph.tsx";
import { frameTransitions, NetCanvas, reservedFirings } from "./graph.tsx";
import { markingBefore, RunHistory } from "./history.tsx";
import type { KeyAction } from "./keys.ts";
import { useKeys } from "./keys.ts";
import { NoteLog } from "./log.tsx";
import type { Navigation, PlayTimer } from "./navigation.ts";
import { lastOf, useNavigation } from "./navigation.ts";
import { NodeInspector } from "./node-inspector.tsx";
import { StepInspector } from "./step-inspector.tsx";
import { ThemeToggle, useTheme } from "./theme.tsx";
import { Tape, Transport } from "./transport.tsx";

/** The feed of a running net instance, as the host sees it. `undefined` is a recording, which has no feed. */
type Feed = "live" | "offline" | undefined;
type RailTab = "history" | "log" | "node" | "pending";

// A frame shows one revision, which can contain several firings. A navigation step can cross several frames.

const tabs: readonly (readonly [RailTab, string])[] = [
	["history", "Run history"],
	["log", "Log"],
	["node", "Node"],
];
/** What the status line writes before the label of a frame. */
const statusPrefixes: Readonly<Record<ViewFrame["kind"], string>> = {
	initial: "",
	external: "source ",
	reserve: "reserved ",
	complete: "completed ",
	budget: "budget ",
};
/** Shown for a recording without frames, which `readRecording` of the view model rejects but a host may still pass. */
const noFrame: ViewFrame = {
	kind: "initial",
	label: "No frames",
	at: null,
	binding: {},
	marking: {},
	enabled: [],
	inFlight: [],
};
const noNotes: readonly ViewNote[] = [];

/** The source chip of the header. `kind` is its `data-kind`, which `style.css` selects, and `label` is its text. */
type Chip = { readonly kind: "recorded" | "live" | "behind" | "offline"; readonly label: string };

function chipOf(feed: Feed, following: boolean, behind: number): Chip {
	if (feed === undefined) return { kind: "recorded", label: "RECORDED" };
	if (feed === "offline") return { kind: "offline", label: "OFFLINE" };
	return following ? { kind: "live", label: "LIVE" } : { kind: "behind", label: `BEHIND ${String(behind)}` };
}

function Header({
	title,
	chip,
	children,
}: {
	readonly title: string;
	readonly chip: Chip;
	readonly children: ReactNode;
}): ReactElement {
	return (
		<header className="topbar">
			<div className="topbar-side">
				<span className="brand">petrus</span>
				<h1>{title}</h1>
			</div>
			<span className="chip" data-kind={chip.kind} title="Where these frames come from">
				{chip.label}
			</span>
			<div className="topbar-side topbar-end">{children}</div>
		</header>
	);
}

function Tabs({
	tab,
	onTab,
	pendingCount,
}: {
	readonly tab: RailTab;
	readonly onTab: (tab: RailTab) => void;
	/** Defined when the host supplies a `pending` list; `undefined` hides the Pending tab. */
	readonly pendingCount: number | undefined;
}): ReactElement {
	return (
		<div className="tabs" role="tablist" aria-label="Rail">
			{tabs.map(([id, label]) => (
				<button
					key={id}
					type="button"
					role="tab"
					aria-selected={tab === id}
					onClick={() => {
						onTab(id);
					}}
				>
					{label}
				</button>
			))}
			{pendingCount !== undefined && (
				<button
					type="button"
					role="tab"
					aria-selected={tab === "pending"}
					onClick={() => {
						onTab("pending");
					}}
				>
					Pending
					{pendingCount > 0 && <span className="tab-count">{pendingCount}</span>}
				</button>
			)}
		</div>
	);
}

type RailProps = {
	readonly recording: Recording;
	readonly frame: ViewFrame;
	readonly cursor: number;
	readonly notes: readonly ViewNote[];
	readonly clock: ClockText;
	readonly selected: string;
	readonly onSelect: (id: string) => void;
	readonly onSelectTarget: (target: string) => void;
	readonly onJump: (index: number) => void;
	readonly pending: readonly PendingOperation[] | undefined;
	readonly actions: ViewerActions | undefined;
	readonly railActions: ReactNode;
	readonly nodeActions: ((context: NodeActionContext) => ReactNode) | undefined;
};

type HostActions = Pick<RailProps, "actions" | "railActions" | "nodeActions">;

function visibleActions(embedded: boolean, feed: Feed, following: boolean, controls: HostActions): HostActions {
	if (!embedded || (feed === "live" && following)) return controls;
	return { actions: undefined, railActions: undefined, nodeActions: undefined };
}

function TabPanel({ tab, ...props }: RailProps & { readonly tab: RailTab }): ReactElement {
	if (tab === "history")
		return (
			<RunHistory frames={props.recording.frames} cursor={props.cursor} clock={props.clock} onJump={props.onJump} />
		);
	if (tab === "log")
		return <NoteLog seq={props.frame.seq} notes={props.notes} cursor={props.cursor} clock={props.clock} />;
	if (tab === "pending") {
		return (
			<PendingOperationList
				operations={props.pending ?? []}
				clock={props.clock}
				actions={props.actions}
				onSelectNode={props.onSelectTarget}
				label="Pending operations"
				emptyText="No pending operations."
			/>
		);
	}
	return (
		<NodeInspector
			recording={props.recording}
			frame={props.frame}
			selected={props.selected}
			onSelect={props.onSelect}
			pending={props.pending}
			actions={props.actions}
			clock={props.clock}
			nodeActions={props.nodeActions}
		/>
	);
}

/** The frame at the cursor above the tabs: the run history, the host's log, the selected node, and pending operations. */
function Rail({
	tab,
	onTab,
	...props
}: RailProps & { readonly tab: RailTab; readonly onTab: (tab: RailTab) => void }): ReactElement {
	const { recording, cursor } = props;
	const activeTab: RailTab = tab === "pending" && props.pending === undefined ? "history" : tab;
	return (
		<aside className="rail" aria-label="Observation rail">
			<StepInspector
				frame={props.frame}
				before={markingBefore(recording.frames, cursor)}
				cursor={cursor}
				last={lastOf(recording.frames)}
				clock={props.clock}
				onSelectNamed={(kind, name) => {
					// A frame names a place, transition, or handler; enabled bindings use "transition" for both plain transitions and handlers.
					const node = recording.nodes.find((candidate) => matchesNamedNode(candidate, kind, name));
					if (node) props.onSelect(node.id);
				}}
			/>
			<RailActionsBar railActions={props.railActions} onRaiseStartLimit={props.actions?.onRaiseStartLimit} />
			<Tabs tab={activeTab} onTab={onTab} pendingCount={props.pending?.length} />
			<div className="tab-panel" role="tabpanel">
				<TabPanel tab={activeTab} {...props} />
			</div>
		</aside>
	);
}

/**
 * What each key does now. A recording has no action for `live`, so its key is the browser's there. With a feed
 * the key is the viewer's, also for a reader who follows already and has nowhere to go.
 */
function keyActions(
	{ cursor, last, go, togglePlay }: Navigation,
	canFollow: boolean,
	goLive: (() => void) | undefined,
): Readonly<Record<KeyAction, (() => void) | undefined>> {
	return {
		back: () => {
			go(cursor - 1);
		},
		forward: () => {
			go(cursor + 1);
		},
		first: () => {
			go(0);
		},
		last: () => {
			go(last);
		},
		play: togglePlay,
		live: canFollow ? () => goLive?.() : undefined,
	};
}

/**
 * The notes and the clock of the rail. A host that passes no notes gets an empty log, which says so, and one that
 * passes `undefined` for its clock gets logical ticks.
 */
function notesAndClock(
	notes: readonly ViewNote[] | undefined,
	clock: ClockText | undefined,
): Pick<RailProps, "notes" | "clock"> {
	return { notes: notes ?? noNotes, clock: clock ?? tickText };
}

function matchesNamedNode(
	candidate: Recording["nodes"][number],
	kind: "place" | "transition" | "handler",
	name: string,
): boolean {
	if (candidate.name !== name) return false;
	return kind === "place" ? candidate.kind === "place" : candidate.kind !== "place";
}

function topologyKeyOf(recording: Recording): string {
	return recording.nodes.map((node) => node.id).join("\0");
}

function liveJumpOf(
	canFollow: boolean,
	following: boolean,
	last: number,
	go: (index: number) => void,
): (() => void) | undefined {
	if (!canFollow || following) return undefined;
	return () => {
		go(last);
	};
}

function isAnimatedFrame(frame: ViewFrame): frame is Extract<ViewFrame, { kind: "external" | "reserve" | "complete" }> {
	return frame.kind === "external" || frame.kind === "reserve" || frame.kind === "complete";
}

function pulseEventSince(
	nodes: Recording["nodes"],
	frames: readonly ViewFrame[],
	{ pulse, since, cursor }: Navigation,
): PulseEvent | null {
	if (pulse === 0) return null;
	const names = new Set(nodes.filter(({ kind }) => kind !== "place").map(({ name }) => name));
	const match = frames
		.slice(since, Math.min(cursor, frames.length - 1) + 1)
		.findLast((frame) => isAnimatedFrame(frame) && frameTransitions(frame).some((name) => names.has(name)));
	return match !== undefined && isAnimatedFrame(match) ? toPulseEvent(match) : null;
}

function toPulseEvent(frame: Extract<ViewFrame, { kind: "external" | "reserve" | "complete" }>): PulseEvent {
	const labels = frameTransitions(frame);
	if (frame.kind === "reserve") {
		const activeArcIds = reservedArcIds(frame);
		return activeArcIds !== undefined
			? { kind: "reserve", label: frame.label, labels, activeArcIds }
			: { kind: "reserve", label: frame.label, labels };
	}
	if (frame.completed !== undefined) {
		const activeArcIds = frame.completed.flatMap((firing) => firing.outputs.map(({ arcId }) => arcId));
		return { kind: frame.kind, label: frame.label, labels, activeArcIds };
	}
	return { kind: frame.kind, label: frame.label, labels };
}

function reservedArcIds(frame: Extract<ViewFrame, { kind: "reserve" }>): readonly string[] | undefined {
	const matching = reservedFirings(frame);
	if (matching.length === 0 || matching.every((item) => item.inputs === undefined)) {
		return undefined;
	}
	return matching.flatMap((item) => (item.inputs ?? []).map(({ arcId }) => arcId));
}

/**
 * Navigates frames without changing any execution state. `recording` carries the frames in every case, and
 * `feed` says where they come from. With `undefined` they are a finished recording, which has no feed. Otherwise
 * they are those of a running net instance, and the prop says whether its feed is connected, `"live"`, or lost,
 * `"offline"`: `recording.frames` may then grow between renders, and the reader follows the last frame until
 * they move back. The host mounts a new viewer, by `key`, when the instance or the topology changes: the canvas
 * takes the nodes once, at its mount. A new `layout` of the same topology needs no new mount: the nodes move to
 * its positions. `clock` writes the `at` of a frame or a note; with `undefined` the reading is a logical tick,
 * `t<at>`. A host whose clock counts milliseconds passes one that gives a time of day, and keeps it the same
 * function between renders.
 */
export function Viewer({
	embedded = false,
	recording,
	layout,
	timer,
	toolbar,
	feed,
	notes,
	clock,
	pending,
	actions,
	railActions,
	nodeActions,
}: {
	readonly recording: Recording;
	readonly layout: NetLayout;
	/** Leave document shortcuts and theme to the host. Offer actions only while following a live feed. */
	readonly embedded?: boolean;
	readonly timer: PlayTimer;
	readonly toolbar?: ReactNode;
	// `Feed`, spelled out: the API report prints the type of a prop, and `Feed` is not a public name.
	readonly feed: "live" | "offline" | undefined;
	readonly notes?: readonly ViewNote[] | undefined;
	readonly clock: ClockText | undefined;
	readonly pending?: readonly PendingOperation[] | undefined;
	readonly actions?: ViewerActions | undefined;
	readonly railActions?: ReactNode;
	readonly nodeActions?: ((context: NodeActionContext) => ReactNode) | undefined;
}): ReactElement {
	const { frames } = recording;
	// An offline feed is still that of a running net instance: its reader keeps following.
	const canFollow = feed !== undefined;
	const navigation = useNavigation(frames, canFollow, timer);
	const { cursor, last, following, go } = navigation;
	// The id of the selected node; the empty string while none is selected.
	const [selected, setSelected] = useState("");
	const [tab, setTab] = useState<RailTab>("history");
	const [theme, nextTheme] = useTheme(embedded);
	const frame = frames[cursor] ?? noFrame;
	// The way back to the last frame of a live run is a jump to it: a reader who arrives there follows it.
	const goLive = liveJumpOf(canFollow, following, last, go);
	const keyMap = keyActions(navigation, canFollow, goLive);
	useKeys((action) => keyMap[action], embedded);
	function select(id: string): void {
		setSelected(id);
		setTab("node");
	}
	function selectTarget(target: string): void {
		const found =
			recording.nodes.find(({ id }) => id === target) ?? recording.nodes.find(({ name }) => name === target);
		if (found !== undefined) select(found.id);
	}
	return (
		<main className="viewer">
			<Header title={recording.title} chip={chipOf(feed, following, last - cursor)}>
				{toolbar}
				{!embedded && <ThemeToggle theme={theme} onNext={nextTheme} />}
			</Header>
			<div className="workspace">
				<section className="canvas" aria-label="Net canvas">
					<NetCanvas
						key={topologyKeyOf(recording)}
						graph={recording}
						layout={layout}
						frame={frame}
						pulse={navigation.pulse}
						pulseEvent={pulseEventSince(recording.nodes, frames, navigation)}
						selected={selected}
						theme={theme}
						onSelect={select}
						pending={pending}
					/>
				</section>
				<Rail
					recording={recording}
					frame={frame}
					cursor={cursor}
					{...notesAndClock(notes, clock)}
					selected={selected}
					onSelect={select}
					onSelectTarget={selectTarget}
					onJump={go}
					tab={tab}
					onTab={setTab}
					pending={pending}
					{...visibleActions(embedded, feed, following, { actions, railActions, nodeActions })}
				/>
			</div>
			<Tape frames={frames} cursor={cursor} onJump={go} />
			<Transport navigation={navigation} goLive={goLive} />
			<footer className="statusbar">
				<span role="status">
					{statusPrefixes[frame.kind]}
					{frame.label}
				</span>
				<span className="statusbar-note">
					{recording.nodes.length} nodes · {recording.arcs.length} arcs · frames show revisions, not elapsed time
				</span>
			</footer>
		</main>
	);
}
