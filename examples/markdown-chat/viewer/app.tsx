import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import type { LiveView, NetLayout, Recording, ViewNote } from "@petrus/net-view-model";
import { applyLive, readLiveMessage } from "@petrus/net-view-model";
import { layoutNet } from "@petrus/net-layout";
import { Viewer } from "@petrus/net-viewer-react";

/**
 * Opens the feed of the host: `message` gets the text of each message, and `error` is called when the connection
 * is lost or refused. The function it returns closes the feed.
 */
export type LiveSource = (listener: {
	readonly message: (data: string) => void;
	readonly error: () => void;
}) => () => void;

/**
 * Calls `tick` every so many milliseconds until the function it returns is called. The page's entry makes it from
 * the browser's timer. `Viewer` will export this type as `PlayTimer`, for its play control.
 */
export type PlayTimer = (milliseconds: number, tick: () => void) => () => void;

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

function Reconnect({ reconnect }: { readonly reconnect: () => void }): ReactElement {
	return (
		<button type="button" onClick={reconnect}>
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
			{connection === "offline" && <Reconnect reconnect={reconnect} />}
		</main>
	);
}

/** The lines of the host's terminal, oldest first, each at the replay position it was written at. */
function HostLog({ notes }: { readonly notes: readonly ViewNote[] }): ReactElement {
	return (
		<aside className="host-log" aria-label="Host log">
			<ol>
				{notes.map((note, index) => (
					<li key={index}>
						<small>{note.position}</small> {note.text}
					</li>
				))}
			</ol>
		</aside>
	);
}

function Status({
	connection,
	reconnect,
}: {
	readonly connection: Connection;
	readonly reconnect: () => void;
}): ReactElement {
	return (
		<>
			<span className="status" role="status" aria-label="Connection">
				{connection === "live" ? "Live" : "Offline"}
			</span>
			{connection === "offline" && <Reconnect reconnect={reconnect} />}
		</>
	);
}

/**
 * Shows the net of the running host and follows its commits. It shows only what the feed could check: a failure
 * of the feed replaces the net with its message. The page changes nothing in the host.
 */
export function App({ open, timer: _timer }: { readonly open: LiveSource; readonly timer: PlayTimer }): ReactElement {
	const { view, connection, reconnect } = useFeed(open);
	const laid = useLayout(view.instance, view.recording);
	const problem = view.failed ?? laid.problem;
	if (view.recording === null || laid.layout === null || problem !== null) {
		return <Screen connection={connection} problem={problem} reconnect={reconnect} />;
	}
	return (
		<>
			{/* When Viewer takes them, `timer`, `live` (from `connection`) and `notes` go here: HostLog below goes away. */}
			<Viewer
				key={laid.identity}
				recording={view.recording}
				layout={laid.layout}
				toolbar={<Status connection={connection} reconnect={reconnect} />}
			/>
			<HostLog notes={view.notes} />
		</>
	);
}
