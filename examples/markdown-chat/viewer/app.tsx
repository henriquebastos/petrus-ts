import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveMessage, LiveView, NetLayout, Recording } from "@petrus/net-view-model";
import { applyLive, emptyLiveView, readLiveMessage } from "@petrus/net-view-model";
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
 * The message of one text of the feed. A text that is no valid message is the page's own failure, and no message
 * of the host: the page makes a `failed` of it, so that the view holds it, and a `recording` ends it, as for a
 * failure of the host. Only the reading is caught: a throw of `applyLive` would be a bug, and is not shown as a
 * failure of the feed.
 */
function messageOf(data: string): LiveMessage {
	try {
		return readLiveMessage(JSON.parse(data));
	} catch (error) {
		return { type: "failed", message: String(error) };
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
	const held = useRef(emptyLiveView);
	const [view, setView] = useState(emptyLiveView);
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
				const next = applyLive(held.current, messageOf(data));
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

/** The layout of the net of one identity, or why it has none; `computing` until one of the two is known. */
type LayoutResult =
	| { readonly state: "computing" }
	| { readonly state: "laidOut"; readonly identity: string; readonly layout: NetLayout }
	| { readonly state: "failed"; readonly identity: string; readonly problem: string };

const computing: LayoutResult = { state: "computing" };

/** The layout of the recording's net, computed once for each instance and topology. */
function useLayout(instance: string | null, recording: Recording | null): LayoutResult {
	const identity = identityOf(instance, recording);
	const [result, setResult] = useState(computing);
	// The effect reads the recording from a ref, so that it runs for a new identity only, and not for each
	// recording that only has more frames.
	const latestRecording = useRef(recording);
	latestRecording.current = recording;
	useEffect(() => {
		const toLayOut = latestRecording.current;
		// The two are null together: the identity is that of the recording.
		if (toLayOut === null || identity === null) return undefined;
		let current = true;
		const settle = (settled: LayoutResult): void => {
			if (current) setResult(settled);
		};
		layoutNet(toLayOut).then(
			(layout) => {
				settle({ state: "laidOut", identity, layout });
			},
			(error: unknown) => {
				settle({ state: "failed", identity, problem: String(error) });
			},
		);
		return () => {
			current = false;
		};
	}, [identity]);
	return result.state !== "computing" && result.identity === identity ? result : computing;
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
 * The `live` prop of the viewer. The frames are live only while messages come and the host follows its net
 * instance. So a connection that is lost or still being made counts as offline, and so does a view that keeps
 * its recording while the host is starting or has failed: that recording grows no more.
 */
function viewerLive(connection: Connection, status: LiveView["status"]["type"]): "live" | "offline" {
	return connection === "live" && status === "following" ? "live" : "offline";
}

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

/** Why the page must not show a net: the failure that the view holds, or else the one of the layout. */
function problemOf(view: LiveView, layout: LayoutResult): string | null {
	if (view.status.type === "failed") return view.status.message;
	return layout.state === "failed" ? layout.problem : null;
}

/**
 * Shows the net of the running host and follows its commits. It shows only what the feed could check: a failure
 * of the feed replaces the net with its message. A host that is starting is no failure: the page waits, and
 * keeps the net that it has, as one that is offline. The page changes nothing in the host.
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
	const layout = useLayout(view.instance, view.recording);
	const problem = problemOf(view, layout);
	if (view.recording === null || layout.state !== "laidOut" || problem !== null) {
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
			key={layout.identity}
			recording={view.recording}
			layout={layout.layout}
			timer={timer}
			live={viewerLive(connection, view.status.type)}
			notes={view.notes}
			clock={clock}
			toolbar={<HeaderTools connection={connection} reconnect={reconnect} />}
		/>
	);
}
