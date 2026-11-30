import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveView, NetLayout, Recording } from "@petrus/net-view-model";
import { applyLive, readLiveMessage } from "@petrus/net-view-model";
import { layoutNet } from "@petrus/net-layout";
import type { ClockText, PlayTimer } from "@petrus/net-viewer-react";
import { Viewer } from "@petrus/net-viewer-react";

/**
 * Opens the feed of the host: `message` gets the text of each message, and `error` is called when the connection
 * is lost or refused. The function it returns closes the feed.
 */
export type LiveSource = (listener: {
	readonly message: (data: string) => void;
	readonly error: () => void;
}) => () => void;

type Connection = "connecting" | "live" | "offline";

/**
 * What the page holds before the first message. `applyLive` starts from the same value when it gets `null`, but
 * the view model does not export it, and the page reads `view.recording` before any message.
 */
const nothing: LiveView = { instance: null, recording: null, notes: [], status: { type: "following" } };

/**
 * The view after the text of one message. A text that is no valid message is the page's own failure, and no
 * message of the host: the page holds it in the view as it holds a `failed` of the host, so that it is shown and
 * ended in the same way.
 */
function viewAfter(view: LiveView, data: string): LiveView | "resync" {
	try {
		return applyLive(view, readLiveMessage(JSON.parse(data)));
	} catch (error) {
		return applyLive(view, { type: "failed", message: String(error) });
	}
}

/**
 * Follows the feed. A message that does not follow what the view holds makes it open the feed again. A feed
 * starts with its snapshot: a `recording`, which replaces what the view holds, or `starting` or `failed`, which
 * keep it. A `failed` shows its reason in the place of the net; a `starting` leaves the net that the view has.
 *
 * Two things open a connection again. The browser does it by itself after a lost one: `error` then says
 * `offline`, and the first message of the new connection says `live` again, with no new source. `reconnect`
 * makes a new source: for a `resync`, and for the Reconnect button, which a reader needs when the browser has
 * given up. Neither empties the view, so the opening of the new connection is applied to what it holds.
 */
function useFeed(open: LiveSource): {
	readonly view: LiveView;
	readonly connection: Connection;
	readonly reconnect: () => void;
} {
	// The view is held twice. The state is what the page renders. The ref is what the listener of the feed reads:
	// it must apply each message to the view after the message before, also when two come between two renders,
	// and it must know at once whether the result is `resync`.
	const held = useRef(nothing);
	const [view, setView] = useState(nothing);
	const [connection, setConnection] = useState<Connection>("connecting");
	const [attempt, setAttempt] = useState(0);
	/** Opens the feed again: the effect below runs for each new `attempt`, and closes the feed of the one before. */
	const reconnect = useCallback((): void => {
		setConnection("connecting");
		setAttempt((made) => made + 1);
	}, []);
	useEffect(() => {
		return open({
			message: (data) => {
				const next = viewAfter(held.current, data);
				if (next === "resync") {
					reconnect();
					return;
				}
				held.current = next;
				setView(next);
				setConnection("live");
			},
			error: () => {
				setConnection("offline");
			},
		});
	}, [open, attempt, reconnect]);
	return { view, connection, reconnect };
}

/** Names the net instance and its topology. The layout and the viewer are made anew when it changes. */
function identityOf(instance: string | null, recording: Recording | null): string | null {
	return recording === null ? null : JSON.stringify([instance, recording.nodes, recording.arcs]);
}

/** The layout of one identity, or why there is none. Both are null while the layout is computed. */
type LayoutResult = {
	readonly identity: string | null;
	readonly layout: NetLayout | null;
	readonly problem: string | null;
};

const noLayout: LayoutResult = { identity: null, layout: null, problem: null };

/** The layout of the recording's net, computed once for each instance and topology. */
function useLayout(instance: string | null, recording: Recording | null): LayoutResult {
	const identity = identityOf(instance, recording);
	const [result, setResult] = useState(noLayout);
	// The effect reads the recording from a ref, so that it runs for a new identity only, and not for each
	// recording that only has more frames.
	const latestRecording = useRef(recording);
	latestRecording.current = recording;
	useEffect(() => {
		const toLayOut = latestRecording.current;
		if (toLayOut === null) return undefined;
		let current = true;
		const settle = (layout: NetLayout | null, problem: string | null): void => {
			if (current) setResult({ identity, layout, problem });
		};
		layoutNet(toLayOut).then(
			(layout) => {
				settle(layout, null);
			},
			(error: unknown) => {
				settle(null, String(error));
			},
		);
		return () => {
			current = false;
		};
	}, [identity]);
	return result.identity === identity ? result : noLayout;
}

/** Opens the feed again. In the viewer's header it takes the look of the header's own buttons. */
function Reconnect({
	reconnect,
	inHeader,
}: {
	readonly reconnect: () => void;
	readonly inHeader: boolean;
}): ReactElement {
	return (
		<button type="button" className={inHeader ? "header-button" : undefined} onClick={reconnect}>
			Reconnect
		</button>
	);
}

const waitHeadings = {
	connecting: "Connecting to the host…",
	starting: "The host is starting…",
	layingOut: "Laying out the net…",
	offline: "The host does not answer",
} as const;

/**
 * What the page waits for when it shows no problem. A feed starts with a snapshot, which is a recording, a
 * `starting` or a failure. So a page with a live feed and no problem waits for the host's net instance when it
 * has no recording, and only for the layout when it has one.
 */
function waitOf(connection: Connection, hasRecording: boolean): keyof typeof waitHeadings {
	if (connection !== "live") return connection;
	return hasRecording ? "layingOut" : "starting";
}

/** What the page shows while it has no net to show, or must not show one: what it waits for, or the problem. */
function WaitOrProblemScreen({
	connection,
	hasRecording,
	problem,
	reconnect,
}: {
	readonly connection: Connection;
	readonly hasRecording: boolean;
	readonly problem: string | null;
	readonly reconnect: () => void;
}): ReactElement {
	return (
		<main className="load-screen">
			<p className="eyebrow">PETRUS / MARKDOWN CHAT</p>
			<h1>{problem === null ? waitHeadings[waitOf(connection, hasRecording)] : "Cannot show this net"}</h1>
			{problem !== null && <p role="alert">{problem}</p>}
			{connection === "offline" && <Reconnect reconnect={reconnect} inHeader={false} />}
		</main>
	);
}

/**
 * The `live` prop of the viewer for each state of the connection. The frames are live only while messages
 * come, so a connection that is still being made counts as offline.
 */
const viewerLive: Readonly<Record<Connection, "live" | "offline">> = {
	connecting: "offline",
	live: "live",
	offline: "offline",
};

/** What the page adds to the viewer's header: the way to open a feed again that is lost. */
function HeaderTools({
	connection,
	reconnect,
}: {
	readonly connection: Connection;
	readonly reconnect: () => void;
}): ReactElement | null {
	return connection === "offline" ? <Reconnect reconnect={reconnect} inHeader /> : null;
}

/**
 * Shows the net of the running host and follows its commits. It shows only what the feed could check: a failure
 * of the feed replaces the net with its message. A host that is starting is no failure: the page waits, and
 * keeps the net that it has. The page changes nothing in the host.
 */
export function App({
	open,
	timer,
	clock,
}: {
	readonly open: LiveSource;
	/** The interval of the viewer's play control. */
	readonly timer: PlayTimer;
	/** Writes a time of the host's clock, which counts milliseconds. */
	readonly clock: ClockText;
}): ReactElement {
	const { view, connection, reconnect } = useFeed(open);
	const { identity, layout, problem: layoutProblem } = useLayout(view.instance, view.recording);
	const problem = view.status.type === "failed" ? view.status.message : layoutProblem;
	if (view.recording === null || layout === null || problem !== null) {
		return (
			<WaitOrProblemScreen
				connection={connection}
				hasRecording={view.recording !== null}
				problem={problem}
				reconnect={reconnect}
			/>
		);
	}
	return (
		<Viewer
			key={identity}
			recording={view.recording}
			layout={layout}
			timer={timer}
			live={viewerLive[connection]}
			notes={view.notes}
			clock={clock}
			toolbar={<HeaderTools connection={connection} reconnect={reconnect} />}
		/>
	);
}
