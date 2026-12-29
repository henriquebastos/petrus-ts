import type { SessionId, Static, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { sessionOf } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { ReactElement } from "react";
import { useState } from "react";
import { compile } from "@earendil-works/pi-schema";
import type { Link } from "../sharing.ts";
import { Preview } from "../sharing.ts";
import { usePoll } from "./poll.ts";

/** Stop every row when the project section closes. */
export function ProjectSection({
	kind,
	children,
}: {
	readonly kind: string;
	readonly children: ReactElement;
}): ReactElement | null {
	const [open, setOpen] = useState(false);
	if (kind !== Project.name) return null;
	return (
		<details
			onToggle={(event) => {
				setOpen(event.currentTarget.open);
			}}
			style={{ maxWidth: 260, overflowWrap: "anywhere" }}
		>
			<summary>Project runs</summary>
			{open && children}
		</details>
	);
}

/** A project may not offer creation even if the caller has the make tick. */
export function canShare(run: string | undefined, offered: boolean): run is string {
	return Boolean(run) && offered;
}

type Progress = NonNullable<Static<typeof Preview>>;
type Arrival = NonNullable<Progress["arrival"]>;
type Peer = {
	readonly workspace: WorkspaceId;
	readonly name: string;
	readonly kind: string;
	readonly presence: { readonly kind: string };
};
/** A report always requires a separate opt-in. */
export function ShareForm({
	session,
	run,
	rows,
	publish,
	pending,
	error,
}: {
	readonly session: SessionId;
	readonly run: string;
	readonly rows: readonly Peer[];
	readonly publish: (name: string, input: Static<typeof Link>) => Promise<boolean>;
	readonly pending: boolean;
	readonly error: string | undefined | null;
}): ReactElement | null {
	const [peer, setPeer] = useState("");
	const [name, setName] = useState("");
	const [transition, setTransition] = useState("");
	const [sourceRun, setSourceRun] = useState("");
	const [allow, setAllow] = useState(false);
	const [shared, setShared] = useState(false);
	const sessions = rows.filter(
		(row) => row.kind === SessionWorkspace.name && row.workspace !== session && row.presence.kind === "present",
	);
	const selected = sessions.find((row) => row.workspace === peer);
	if (sessions.length === 0) return null;
	if (shared) return <p>Shared run {run} with the selected session.</p>;
	function submit(): void {
		if (!selected) return;
		const arrival = allow ? { sourceRun, transition } : null;
		const input: Static<typeof Link> = { owner: session, origin: sessionOf(selected.workspace), run, arrival };
		void publish(name, input).then(setShared);
	}
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
			style={{ display: "grid", gap: 6 }}
		>
			<strong>Share this run ({run})</strong>
			<label>
				Project label{" "}
				<input
					required
					value={name}
					maxLength={100}
					onChange={(e) => {
						setName(e.target.value);
					}}
				/>
			</label>
			<select
				aria-label="Collaborating session"
				required
				value={peer}
				onChange={(e) => {
					setPeer(e.target.value);
				}}
			>
				<option value="">Choose another session</option>
				{sessions.map((row) => (
					<option key={row.workspace} value={row.workspace}>
						{row.name}
					</option>
				))}
			</select>
			<p>People need access to both sessions. The label is visible in the project.</p>
			<label>
				<input
					type="checkbox"
					checked={allow}
					onChange={(e) => {
						setAllow(e.target.checked);
					}}
				/>{" "}
				Allow one source arrival
			</label>
			{allow && (
				<>
					<label>
						Other run ID{" "}
						<input
							required
							pattern="[1-9][0-9]*"
							maxLength={16}
							value={sourceRun}
							onChange={(e) => {
								setSourceRun(e.target.value);
							}}
						/>
					</label>
					<label>
						Source transition{" "}
						<input
							required
							maxLength={128}
							value={transition}
							onChange={(e) => {
								setTransition(e.target.value);
							}}
						/>
					</label>
					<span>Send done with a null value. Both runs must be open.</span>
				</>
			)}
			<button type="submit" className="action-button" disabled={pending}>
				Share run
			</button>
			{error && <p role="alert">{error}</p>}
		</form>
	);
}

const validator = compile(Preview);
function preview(text: string): Progress | null {
	const value: unknown = JSON.parse(text);
	if (!validator.check(value)) throw new Error("Invalid shared run.");
	return value;
}
function interval(): number {
	return 1000;
}

type Reader = {
	readonly read: (signal: AbortSignal) => Promise<string>;
	readonly run: string | undefined;
	readonly send: ((arrival: Arrival) => void) | undefined;
};
/** Replace both the last preview and its action if a fresh inspection fails. */
function SharedPreview({ read, run, send }: Reader): ReactElement {
	const state = usePoll(read, preview, interval);
	if (state.kind === "loading") return <p>Reading run…</p>;
	if (state.kind === "failed" || !state.value) return <p>Run unavailable.</p>;
	return <ProgressView snapshot={state.value} run={run} send={send} />;
}
function ProgressView({
	snapshot,
	run,
	send,
}: Pick<Reader, "run" | "send"> & { readonly snapshot: Progress }): ReactElement {
	const { owner, run: target, status, used, limit, arrival } = snapshot;
	return (
		<>
			<p>
				Last inspection: run {target} in {owner}. {status}, {used} / {limit} starts.
			</p>
			{send && arrival && arrival.sourceRun === run && (
				<button
					type="button"
					className="action-button"
					onClick={() => {
						send(arrival);
					}}
				>
					Send {arrival.transition} from run {run}
				</button>
			)}
		</>
	);
}

type Inspection = {
	readonly name: string;
	readonly run: string | undefined;
	readonly read: Reader["read"];
	readonly send: ((arrival: Arrival) => Promise<string>) | undefined;
	readonly pending: boolean;
};
/** Closing the row stops polling and discards the last preview. */
export function InspectionRow({ name, run, read, send, pending }: Inspection): ReactElement {
	const [open, setOpen] = useState(false);
	const [notice, setNotice] = useState("");
	const report =
		send &&
		((arrival: Arrival): void => {
			setOpen(false);
			void send(arrival).then(setNotice);
		});
	return (
		<section>
			<button
				type="button"
				className="action-button"
				disabled={pending}
				aria-expanded={open}
				onClick={() => {
					setOpen(!open);
					setNotice("");
				}}
			>
				{open ? "Close" : "Inspect"} {name}
			</button>
			{open && <SharedPreview key={run} read={read} run={run} send={report} />}
			<span role="status">{notice}</span>
		</section>
	);
}
