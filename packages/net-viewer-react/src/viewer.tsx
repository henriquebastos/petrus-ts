import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import type { NetLayout, Recording, ViewFrame, ViewNote, ViewOccurrencePhase } from "@petrus/net-view-model";
import type { NodeActionContext, PendingOperation, ViewerActions } from "./actions.tsx";
import { PendingOperationList, RailActionsBar } from "./actions.tsx";
import type { ClockText } from "./clock-text.ts";
import { tickText } from "./clock-text.ts";
import { NetCanvas } from "./graph.tsx";
import { markingBefore, RunHistory } from "./history.tsx";
import type { KeyAction } from "./keys.ts";
import { useKeys } from "./keys.ts";
import { NoteLog } from "./log.tsx";
import type { Navigation, PlayTimer, ProjectionNavigation } from "./navigation.ts";
import { lastOf, useNavigation } from "./navigation.ts";
import { NodeInspector } from "./node-inspector.tsx";
import { StepInspector } from "./step-inspector.tsx";
import { ThemeToggle, useTheme } from "./theme.tsx";
import { Tape, Transport } from "./transport.tsx";

/** The feed of a running net instance, as the host sees it. `undefined` is a recording, which has no feed. */
type Feed = "live" | "offline" | undefined;
type RailTab = "history" | "log" | "node" | "pending";

// A "frame" is the marking after one entry of the runtime's log, at an index of `recording.frames`. The page
// calls it a frame too: `Frame n / last`, `f3`, "Go to frame n". Some names in the code still say step for a
// frame: `StepInspector`, `stepOf` and the `step-` classes of `style.css`. In the code, a "step" is also a
// move of the cursor: by one frame for `stepForward`, by one frame or to an end for a `StepButton`, and by every
// frame that arrived at once for the forward step of a reader who follows (see `Navigation`). It is never a step
// of the net: a frame does not say which occurrences happened together.

const tabs: readonly (readonly [RailTab, string])[] = [
	["history", "Run history"],
	["log", "Log"],
	["node", "Node"],
];
/** What the status line writes before the label of a frame. */
const statusPrefixes: Readonly<Record<ViewFrame["kind"], string>> = {
	initial: "",
	ingress: "ingress ",
	occurrence: "fired ",
};
/** Shown for a recording without frames, which `readRecording` of the view model rejects but a host may still pass. */
const noFrame: ViewFrame = { kind: "initial", label: "No frames", at: null, binding: {}, marking: {}, enabled: [] };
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

function TabPanel({ tab, ...props }: RailProps & { readonly tab: RailTab }): ReactElement {
	if (tab === "history")
		return (
			<RunHistory frames={props.recording.frames} cursor={props.cursor} clock={props.clock} onJump={props.onJump} />
		);
	if (tab === "log") return <NoteLog notes={props.notes} cursor={props.cursor} clock={props.clock} />;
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
					// A frame names a place or a transition; the selection is the id of its node.
					const node = recording.nodes.find((candidate) => candidate.kind === kind && candidate.name === name);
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

type FiredStep = {
	readonly transition: string;
	readonly phase: ViewOccurrencePhase | undefined;
	readonly variant: string | undefined;
};

/**
 * The transition and optional authored phase/variant of the last occurrence among the frames that a forward step
 * brought, if any.
 */
function firedSince(frames: readonly ViewFrame[], { pulse, since, cursor }: Navigation): FiredStep | null {
	if (pulse === 0) return null;
	const found = frames.slice(since, cursor + 1).findLast((item) => item.kind === "occurrence");
	if (found === undefined) return null;
	return { transition: found.label, phase: found.phase, variant: found.variant };
}

function firedProps(step: FiredStep | null): {
	readonly fired: string | null;
	readonly firedPhase: ViewOccurrencePhase | undefined;
	readonly firedVariant: string | undefined;
} {
	return { fired: step?.transition ?? null, firedPhase: step?.phase, firedVariant: step?.variant };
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
	projection,
}: {
	readonly recording: Recording;
	readonly layout: NetLayout;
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
	/** Optional projection identity and canonical frame indexes so mode toggles preserve cursor without travel. */
	readonly projection?: ProjectionNavigation | undefined;
}): ReactElement {
	const { frames } = recording;
	// An offline feed is still that of a running net instance: its reader keeps following.
	const canFollow = feed !== undefined;
	const navigation = useNavigation(frames, canFollow, timer, projection);
	const { cursor, last, following, go } = navigation;
	// The id of the selected node; the empty string while none is selected.
	const [selected, setSelected] = useState("");
	const [tab, setTab] = useState<RailTab>("history");
	const [theme, nextTheme] = useTheme();
	const frame = frames[cursor] ?? noFrame;
	// The way back to the last frame of a live run is a jump to it: a reader who arrives there follows it.
	const goLive = liveJumpOf(canFollow, following, last, go);
	const keyMap = keyActions(navigation, canFollow, goLive);
	useKeys((action) => keyMap[action]);
	function select(id: string): void {
		setSelected(id);
		setTab("node");
	}
	function selectTarget(target: string): void {
		const found = recording.nodes.find((candidate) => candidate.id === target || candidate.name === target);
		if (found !== undefined) select(found.id);
	}
	const firedStep = firedSince(frames, navigation);
	return (
		<main className="viewer">
			<Header title={recording.title} chip={chipOf(feed, following, last - cursor)}>
				{toolbar}
				<ThemeToggle theme={theme} onNext={nextTheme} />
			</Header>
			<div className="workspace">
				<section className="canvas" aria-label="Net canvas">
					<NetCanvas
						key={topologyKeyOf(recording)}
						graph={recording}
						layout={layout}
						frame={frame}
						pulse={navigation.pulse}
						{...firedProps(firedStep)}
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
					actions={actions}
					railActions={railActions}
					nodeActions={nodeActions}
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
					{recording.nodes.length} nodes · {recording.arcs.length} arcs · frames are log entries, not elapsed time
				</span>
			</footer>
		</main>
	);
}
