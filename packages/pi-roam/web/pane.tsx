import { layoutNet } from "@petrus/net-layout";
import type { NetLayout, Recording } from "@petrus/net-view-model";
import type { PlayTimer, ViewerActions } from "@petrus/net-viewer-react";
import { Viewer } from "@petrus/net-viewer-react";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useState } from "react";
import { failureMessage, usePoll } from "./poll.ts";
import { Shadow } from "./shadow.tsx";
import type { Snapshot } from "./snapshot.ts";
import { readRuns, readSnapshot } from "./snapshot.ts";

export type Request = {
	readonly run: string;
	readonly operation: string;
} & (
	| { readonly action: "abort" | "grant" }
	| { readonly action: "decide"; readonly variant: string; readonly note?: string }
);

export type RunPort = {
	readonly list: (signal: AbortSignal) => Promise<string>;
	readonly inspect: (run: string, signal: AbortSignal) => Promise<string>;
	readonly send: ((request: Request) => Promise<string>) | undefined;
};
type Props = { readonly port: RunPort; readonly sharing: (run: string | undefined) => ReactNode };
type RunProps = Props & { readonly run: string };
type Submit = (request: Request) => void;

const timer: PlayTimer = (ms, tick) => {
	const interval = window.setInterval(tick, ms);
	return () => {
		window.clearInterval(interval);
	};
};

function Reports({ artifacts }: Pick<Snapshot, "artifacts">): ReactElement | null {
	if (artifacts.length === 0) return null;
	return (
		<details className="reports" aria-label="Reports">
			<summary>Reports and artifacts ({artifacts.length})</summary>
			{artifacts.map(({ operation, reference, summary }, index) => (
				<article key={index}>
					<strong>{operation}</strong>
					{summary && <pre>{summary}</pre>}
					{reference && <code>{reference}</code>}
				</article>
			))}
		</details>
	);
}

function Scripts({
	pending,
	run,
	submit,
}: Pick<Snapshot, "pending"> & { readonly run: string; readonly submit: Submit | undefined }): ReactElement | null {
	const scripts = pending.flatMap(({ id, node, conversationId, script }) =>
		script ? [{ id, node, conversationId, script }] : [],
	);
	if (scripts.length === 0) return null;
	return (
		<section className="scripts" aria-label="Script requests">
			{scripts.map(({ id, node, conversationId, script }) => (
				<article key={id} aria-label={`Operation ${id}`}>
					<strong>
						{node} · {script.state}
					</strong>
					<p>
						Target conversation: <code>{conversationId}</code>
					</p>
					<p>
						Allowed tools: {script.allowedTools.join(", ") || "none"} · Timeout: {script.timeoutMs} ms
					</p>
					<p>
						Operation: <code>{id}</code>
					</p>
					<p>
						Binding: <code className="binding">{script.input}</code>
					</p>
					<pre>{script.code}</pre>
					<p>The target agent must invoke this script. A grant does not start it.</p>
					{submit && script.state === "waiting" && (
						<button
							className="action-button action-primary"
							type="button"
							onClick={() => {
								submit({ run, operation: id, action: "grant" });
							}}
						>
							Grant
						</button>
					)}
				</article>
			))}
		</section>
	);
}

function controls(run: string, submit: Submit | undefined): ViewerActions | undefined {
	if (!submit) return undefined;
	return {
		onAbort: (operation) => {
			submit({ run, operation, action: "abort" });
		},
		onDecide: ({ operationId, variant, note }) => {
			submit({ run, operation: operationId, action: "decide", variant, ...(note === undefined ? {} : { note }) });
		},
	};
}

type Drawing = { readonly layout: NetLayout } | { readonly error: string };

function useDrawing(recording: Recording): Drawing | undefined {
	// A run pins one graph. A new snapshot changes the frames, not the layout.
	const [graph] = useState(() => ({ nodes: recording.nodes, arcs: recording.arcs }));
	const [drawing, setDrawing] = useState<Drawing>();
	useEffect(() => {
		let active = true;
		void layoutNet(graph).then(
			(layout) => {
				if (active) setDrawing({ layout });
			},
			(error: unknown) => {
				if (active) setDrawing({ error: String(error) });
			},
		);
		return () => {
			active = false;
		};
	}, [graph]);
	return drawing;
}

function LiveRun({
	run,
	sharing,
	snapshot,
	submit,
}: Pick<RunProps, "run" | "sharing"> & {
	readonly snapshot: Snapshot;
	readonly submit: Submit | undefined;
}): ReactElement {
	const { recording, pending } = snapshot;
	const drawing = useDrawing(recording);
	if (!drawing) return <p>Preparing net…</p>;
	if ("error" in drawing) return <p role="alert">{drawing.error}</p>;
	return (
		<>
			<div className="summary">
				<strong>Scheduler: {snapshot.status}</strong>
				<span>
					{snapshot.used} / {snapshot.limit} starts
				</span>
				<span>{pending.length} pending</span>
				<span>Live window only. History may have gaps.</span>
			</div>
			<Reports artifacts={snapshot.artifacts} />
			<Viewer
				embedded
				recording={recording}
				layout={drawing.layout}
				timer={timer}
				feed="live"
				clock={undefined}
				pending={pending}
				actions={controls(run, submit)}
				railActions={
					<>
						<Scripts pending={pending} run={run} submit={submit} />
						{sharing(run)}
					</>
				}
			/>
		</>
	);
}

function inspectDelay({ status, pending }: Snapshot): number {
	// The scheduler can be idle while an operator handles a pending decision.
	return status === "idle" && pending.length === 0 ? 4000 : 1000;
}

type Submission = "sending" | "accepted" | { readonly error: string } | undefined;

function Feedback({ state }: { readonly state: Submission }): ReactElement | null {
	if (state === undefined) return null;
	if (typeof state === "object") return <p role="alert">{state.error}</p>;
	return <p role="status">{state === "sending" ? "Sending…" : "Request accepted. Waiting for the next update."}</p>;
}

function useSubmission(send: RunPort["send"]): {
	readonly state: Submission;
	readonly submit: Submit | undefined;
	readonly refreshed: () => void;
} {
	const [state, setState] = useState<Submission>();
	// A read that began before acceptance cannot make the controls available again.
	function refreshed(): void {
		if (state === "accepted") setState(undefined);
	}
	if (!send || typeof state === "string") return { state, submit: undefined, refreshed };
	const submit: Submit = (request) => {
		setState("sending");
		void send(request).then(
			(answer) => {
				setState(answer === "accepted" ? answer : { error: answer });
			},
			(error: unknown) => {
				setState({ error: failureMessage(error) });
			},
		);
	};
	return { state, submit, refreshed };
}

function Run({ run, port, sharing }: RunProps): ReactElement {
	const submission = useSubmission(port.send);
	const state = usePoll(
		async (signal) => {
			const text = await port.inspect(run, signal);
			if (!signal.aborted) submission.refreshed();
			return text;
		},
		readSnapshot,
		inspectDelay,
	);
	if (state.kind === "loading") return <p>Reading run…</p>;
	if (state.kind === "failed") return <p role="alert">{state.error}</p>;
	return (
		<>
			{!port.send && <p>Read only. You need Send permission to act.</p>}
			<Feedback state={submission.state} />
			<LiveRun run={run} sharing={sharing} snapshot={state.value} submit={submission.submit} />
		</>
	);
}

type Choices = Props & { readonly runs: ReturnType<typeof readRuns> };

function Runs({ port, sharing, runs, first }: Choices & { readonly first: string }): ReactElement {
	const [run, select] = useState(first);
	const available = runs.find((item) => item.run === run);
	return (
		<>
			<div className="summary">
				<label htmlFor="run">Run</label>
				<select
					id="run"
					value={run}
					onChange={(event) => {
						select(event.target.value);
					}}
				>
					{!available && (
						<option value={run} disabled>
							{run} · unavailable
						</option>
					)}
					{runs.map((item) => (
						<option value={item.run} key={item.run}>
							{item.title} · {item.run}
						</option>
					))}
				</select>
			</div>
			{available && <Selected key={run} port={port} sharing={sharing} item={available} />}
			{!available && <p role="alert">Run unavailable.</p>}
		</>
	);
}

function Selected({ port, sharing, item }: Props & { readonly item: Choices["runs"][number] }): ReactElement {
	if (item.incompatibleVersion !== undefined)
		return (
			<p role="alert">
				This run needs execution version {item.incompatibleVersion}. Ask the agent to define the workflow again and
				start a new run.
			</p>
		);
	return <Run port={port} run={item.run} sharing={sharing} />;
}

function listDelay(): number {
	return 4000;
}

function SessionRuns(props: Props): ReactElement {
	const state = usePoll(props.port.list, readRuns, listDelay);
	if (state.kind === "loading") return <p>Reading runs…</p>;
	if (state.kind === "failed") return <p role="alert">{state.error}</p>;
	const first = state.value[0];
	if (!first)
		return (
			<>
				<p>Start a workflow from chat.</p>
				{props.sharing(undefined)}
			</>
		);
	return <Runs {...props} runs={state.value} first={first.run} />;
}

/** Show one run at a time and release its poller on a run or session change. */
export function Pane(props: Props): ReactElement {
	return (
		<Shadow>
			<SessionRuns {...props} />
		</Shadow>
	);
}
