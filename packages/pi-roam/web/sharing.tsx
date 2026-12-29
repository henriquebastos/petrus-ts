import type { SessionId, Static, ThingListRow, Workspace, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { idOf, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Held, Result } from "@earendil-works/pi-roam/v1/web";
import { useAction, useThing, useThings, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import type { ReactElement } from "react";
import type { Link } from "../sharing.ts";
import { SharedRun } from "../sharing.ts";
import { InspectionRow, ShareForm, canShare, ProjectSection } from "./share-controls.tsx";

type Props = { readonly session: SessionId; readonly run: string | undefined };
type Arrival = NonNullable<Static<typeof Link>["arrival"]>;
type ProjectHold = Held<typeof Workspace, readonly ["children", "makes"]>;

function Publish({
	session,
	run,
	project,
	rows,
}: {
	readonly session: SessionId;
	readonly run: string;
	readonly project: ProjectHold;
	readonly rows: ProjectHold["data"]["children"]["rows"];
}): ReactElement | null {
	const action = useAction(project);

	const make = project.can.make;
	if (!make) return null;
	const publish = async (name: string, input: Static<typeof Link>): Promise<boolean> => {
		const result = await action.run((ctx) => make.makeThing({ kind: SharedRun.name, name, input }, ctx));
		return result.kind === "done";
	};
	return (
		<ShareForm
			session={session}
			run={run}
			rows={rows}
			publish={publish}
			pending={action.pending}
			error={action.error}
		/>
	);
}

function answer<T>(result: Result<T>, fallback: T): T {
	return result.kind === "done" ? result.value : fallback;
}
function Inspect({
	held,
	name,
	run,
}: {
	readonly held: Held<typeof SharedRun.contract>;
	readonly name: string;
	readonly run: string | undefined;
}): ReactElement | null {
	const reads = useAction(held);
	const writes = useAction(held);
	const read = held.can.read;
	const send = held.can.send;

	const inspect = async (signal: AbortSignal): Promise<string> => {
		if (!read) return "null";
		const result = await reads.overlap((ctx) => read.inspect({}, withAbortSignal(signal, ctx)));
		return JSON.stringify(answer(result, null));
	};
	const report = async (arrival: Arrival): Promise<string> => {
		if (!send) return "Arrival unavailable.";
		const result = await writes.run((ctx) => send.signal(arrival, ctx));
		return answer(result, "Arrival unavailable.");
	};
	return (
		<InspectionRow
			key={String(Boolean(send))}
			name={name}
			run={run}
			read={inspect}
			send={send ? report : undefined}
			pending={writes.pending}
		/>
	);
}
function Row({ row, session, run }: Props & { readonly row: ThingListRow }): ReactElement | null {
	const hold = useThing(SharedRun, session, idOf(SharedRun, row), []);
	if (hold.kind !== "ready") return null;
	return <Inspect held={hold.held} name={row.name} run={run} />;
}

function useParent(session: SessionId): WorkspaceId | null {
	const local = useWorkspace(session, ["info"]);
	return local.kind === "ready" ? local.held.data.info.parent : null;
}
/** Use the project above this session. Do not open a worker just to list shared runs. */
export function Sharing(props: Props): ReactElement | null {
	const project = useParent(props.session);
	return project ? <ProjectRuns key={project} project={project} {...props} /> : null;
}

type InProject = Props & { readonly project: WorkspaceId };
function ProjectRuns(props: InProject): ReactElement | null {
	const hold = useWorkspace(props.project, ["info"]);
	if (hold.kind !== "ready") return null;
	return (
		<ProjectSection kind={hold.held.data.info.kind}>
			<Rows {...props} />
		</ProjectSection>
	);
}
function Rows({ session, run, project }: InProject): ReactElement {
	const things = useThings(session, { kind: SharedRun, from: "above" });
	const rows = things.kind === "ready" ? things.rows : [];
	return (
		<>
			{rows.map((row) => (
				<Row key={row.thing} session={session} run={run} row={row} />
			))}
			<Options session={session} run={run} project={project} />
		</>
	);
}
function Options({ session, run, project }: InProject): ReactElement | null {
	const hold = useWorkspace(project, ["children", "makes"]);
	if (hold.kind !== "ready") return null;
	return <Offered key={run} project={hold.held} session={session} run={run} />;
}
function Offered({ session, run, project }: Props & { readonly project: ProjectHold }): ReactElement | null {
	const { children, makes } = project.data;
	if (!canShare(run, makes.includes(SharedRun.name))) return null;
	return <Publish session={session} run={run} project={project} rows={children.rows} />;
}
