import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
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

/** What the page holds before the first message. */
const nothing: LiveView = { instance: null, recording: null, notes: [], failed: null };

/** The view after the text of one message. A text that is no valid message is a failure of the feed. */
function received(view: LiveView, data: string): LiveView | "resync" {
	try {
		return applyLive(view, readLiveMessage(JSON.parse(data)));
	} catch (error) {
		return applyLive(view, { type: "failed", message: String(error) });
	}
}

/**
 * Follows the feed. A message that does not follow what the view holds makes it open the feed again: the snapshot
 * that every feed starts with replaces the view. `reconnect` opens the feed again on demand.
 */
function useFeed(open: LiveSource): {
	readonly view: LiveView;
	readonly connection: Connection;
	readonly reconnect: () => void;
} {
	const held = useRef(nothing);
	const [view, setView] = useState(nothing);
	const [connection, setConnection] = useState<Connection>("connecting");
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const reopen = (): void => {
			setConnection("connecting");
			setAttempt((made) => made + 1);
		};
		return open({
			message: (data) => {
				const next = received(held.current, data);
				if (next === "resync") {
					reopen();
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
	}, [open, attempt]);
	return {
		view,
		connection,
		reconnect: () => {
			setConnection("connecting");
			setAttempt(attempt + 1);
		},
	};
}

/** Names the net instance and its topology. The layout and the viewer are made anew when it changes. */
function identityOf(instance: string | null, recording: Recording | null): string | null {
	return recording === null ? null : JSON.stringify([instance, recording.nodes, recording.arcs]);
}

/** The layout of one identity, or why there is none. */
type Laid = { readonly identity: string | null; readonly layout: NetLayout | null; readonly problem: string | null };

const notLaid: Laid = { identity: null, layout: null, problem: null };

/** The layout of the recording's net, computed once for each instance and topology. */
function useLayout(instance: string | null, recording: Recording | null): Laid {
	const identity = identityOf(instance, recording);
	const [laid, setLaid] = useState(notLaid);
	const graph = useRef(recording);
	graph.current = recording;
	useEffect(() => {
		const net = graph.current;
		if (net === null) return undefined;
		let current = true;
		const settle = (layout: NetLayout | null, problem: string | null): void => {
			if (current) setLaid({ identity, layout, problem });
		};
		layoutNet(net).then(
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
	return laid.identity === identity ? laid : notLaid;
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

const headings: Readonly<Record<Connection, string>> = {
	connecting: "Connecting to the host…",
	live: "Laying out the net…",
	offline: "The host does not answer",
};

/** What the page shows while it has no net to show, or must not show one. */
function Screen({
	connection,
	problem,
	reconnect,
}: {
	readonly connection: Connection;
	readonly problem: string | null;
	readonly reconnect: () => void;
}): ReactElement {
	return (
		<main className="load-screen">
			<p className="eyebrow">PETRUS / MARKDOWN CHAT</p>
			<h1>{problem === null ? headings[connection] : "Cannot show this net"}</h1>
			{problem !== null && <p role="alert">{problem}</p>}
			{connection === "offline" && <Reconnect reconnect={reconnect} inHeader={false} />}
		</main>
	);
}

/** What the viewer's chip says of each state of the feed: the frames are live only while messages come. */
const chips: Readonly<Record<Connection, "live" | "offline">> = {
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
 * of the feed replaces the net with its message. The page changes nothing in the host.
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
	const laid = useLayout(view.instance, view.recording);
	const problem = view.failed ?? laid.problem;
	if (view.recording === null || laid.layout === null || problem !== null) {
		return <Screen connection={connection} problem={problem} reconnect={reconnect} />;
	}
	return (
		<Viewer
			key={laid.identity}
			recording={view.recording}
			layout={laid.layout}
			timer={timer}
			live={chips[connection]}
			notes={view.notes}
			clock={clock}
			toolbar={<HeaderTools connection={connection} reconnect={reconnect} />}
		/>
	);
}
