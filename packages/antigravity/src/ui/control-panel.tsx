import type { ReactElement } from "react";
import { useState } from "react";
import type { ClockText, PlayTimer } from "@petrus/net-viewer-react";
import type { ControlApi } from "./api.ts";
import type { CardContext } from "./inbox-view.tsx";
import { InboxView, inboxCount } from "./inbox-view.tsx";
import { InstancesView } from "./instances-view.tsx";
import { LiveCanvas } from "./live-canvas.tsx";
import { ThemeSelect, usePanelTheme } from "./panel-theme.tsx";
import type { Bridge, OpenEvents } from "./seams.ts";
import type { FeedState, PanelData } from "./use-panel-data.ts";
import { useInstanceSnapshot, usePanelData } from "./use-panel-data.ts";
import type { WireInstanceSnapshot } from "./wire.ts";

/** The seams of the panel: the host's client and feeds, Antigravity's bridge, and the viewer's timer and clock. */
export type ControlPanelProps = {
	readonly api: ControlApi;
	readonly openEvents: OpenEvents;
	readonly bridge: Bridge;
	/** The interval of the canvas's play control. */
	readonly timer: PlayTimer;
	/** Writes a time of the host's clock, which counts milliseconds. */
	readonly clock: ClockText;
};

type Tab = "inbox" | "instances" | "canvas";

const feedLabels: Readonly<Record<FeedState, string>> = {
	connecting: "Connecting…",
	live: "Live",
	offline: "Offline",
};

function TabButton({
	tab,
	current,
	label,
	onTab,
}: {
	readonly tab: Tab;
	readonly current: Tab;
	readonly label: string;
	readonly onTab: (tab: Tab) => void;
}): ReactElement {
	return (
		<button
			type="button"
			role="tab"
			aria-selected={tab === current}
			onClick={() => {
				onTab(tab);
			}}
		>
			{label}
		</button>
	);
}

function ErrorBanner({
	error,
	report,
}: {
	readonly error: string | null;
	readonly report: (error: string | null) => void;
}): ReactElement | null {
	if (error === null) return null;
	return (
		<div className="error-banner" role="alert">
			<span>{error}</span>
			<button
				type="button"
				className="action-button"
				onClick={() => {
					report(null);
				}}
			>
				Dismiss
			</button>
		</div>
	);
}

type BodyInput = ControlPanelProps & {
	readonly tab: Tab;
	readonly data: PanelData;
	readonly selected: number | null;
	readonly snapshot: WireInstanceSnapshot | null;
	readonly onSelect: (instanceId: number | null) => void;
	readonly onTab: (tab: Tab) => void;
};

function TabBody(input: BodyInput): ReactElement {
	const { data, bridge, clock } = input;
	const context: CardContext = { commands: data.commands, bridge, clock, report: data.report };
	switch (input.tab) {
		case "inbox":
			return <InboxView inbox={data.inbox} alerts={data.alerts} context={context} />;
		case "instances":
			return (
				<InstancesView
					instances={data.instances}
					selected={input.selected}
					snapshot={input.snapshot}
					bridge={bridge}
					commands={data.commands}
					clock={clock}
					onSelect={input.onSelect}
					onOpenCanvas={() => {
						input.onTab("canvas");
					}}
				/>
			);
		case "canvas":
			return (
				<div className="panel-canvas">
					<LiveCanvas
						api={input.api}
						instanceId={input.selected}
						openEvents={input.openEvents}
						snapshot={input.snapshot}
						faulted={data.inbox.faultedOps}
						commands={data.commands}
						bridge={bridge}
						timer={input.timer}
						clock={clock}
						report={data.report}
					/>
				</div>
			);
	}
}

/**
 * The Petrus control panel: Needs You (what waits for the operator), Instances (the running net instances), and
 * Live Canvas (the net of the selected instance). It follows the host's inbox feed, and refreshes on each push.
 * Inside Antigravity the bridge opens agent chats and `.pnet` files; standalone, those buttons are hidden.
 */
export function ControlPanel(props: ControlPanelProps): ReactElement {
	const data = usePanelData(props.api, props.openEvents);
	const { theme, hostScheme, setTheme } = usePanelTheme();
	const [tab, setTab] = useState<Tab>("inbox");
	const [selected, setSelected] = useState<number | null>(null);
	const snapshot = useInstanceSnapshot(props.api, selected, data.version, data.report);
	return (
		<div className="control-panel" data-tab={tab} data-panel-theme={theme} data-host-scheme={hostScheme}>
			<header className="panel-header">
				<strong className="panel-title">Petrus</strong>
				<nav className="panel-tabs" role="tablist" aria-label="Control panel">
					<TabButton
						tab="inbox"
						current={tab}
						label={`Needs You (${String(inboxCount(data.inbox, data.alerts))})`}
						onTab={setTab}
					/>
					<TabButton
						tab="instances"
						current={tab}
						label={`Instances (${String(data.instances.length)})`}
						onTab={setTab}
					/>
					<TabButton tab="canvas" current={tab} label="Live Canvas" onTab={setTab} />
				</nav>
				<ThemeSelect theme={theme} onTheme={setTheme} />
				<span className="feed-chip" data-feed={data.feed} title="Inbox feed">
					{feedLabels[data.feed]}
				</span>
			</header>
			<ErrorBanner error={data.error} report={data.report} />
			<div className="panel-body">
				<TabBody
					{...props}
					tab={tab}
					data={data}
					selected={selected}
					snapshot={snapshot}
					onSelect={setSelected}
					onTab={setTab}
				/>
			</div>
		</div>
	);
}
