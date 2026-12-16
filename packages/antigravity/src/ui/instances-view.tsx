import type { ReactElement } from "react";
import type { ClockText } from "@petrus/net-viewer-react";
import { OpenChatButton, OpenNetFileButton } from "./bridge-buttons.tsx";
import { netFileOf } from "./pending.ts";
import type { Bridge } from "./seams.ts";
import type { Commands } from "./use-panel-data.ts";
import type { WireInFlight, WireInstance, WireInstanceSnapshot } from "./wire.ts";

function InstanceRow({
	instance,
	selected,
	onSelect,
	clock,
}: {
	readonly instance: WireInstance;
	readonly selected: boolean;
	readonly onSelect: (instanceId: number) => void;
	readonly clock: ClockText;
}): ReactElement {
	return (
		<li className="instance-row" data-paused={instance.budget.paused}>
			<button
				type="button"
				aria-pressed={selected}
				onClick={() => {
					onSelect(instance.instanceId);
				}}
			>
				{instance.workflowId} #{instance.instanceId}
			</button>
			<span className="muted">
				{instance.inFlightCount} in flight · {instance.pendingCount} pending · {instance.budget.used}/
				{instance.budget.ceiling} starts · since {clock(instance.createdAt)}
			</span>
		</li>
	);
}

function InFlightRow({
	operation,
	snapshot,
	bridge,
}: {
	readonly operation: WireInFlight;
	readonly snapshot: WireInstanceSnapshot;
	readonly bridge: Bridge;
}): ReactElement {
	const pending = snapshot.pendingOps.find((candidate) => candidate.operationId === operation.id);
	return (
		<li className="card" aria-label={`In flight ${operation.id}`}>
			<header className="card-header">
				<strong>{operation.transition}</strong>
				<span className="tag">{pending?.kind ?? "handler"}</span>
			</header>
			<pre className="binding">{JSON.stringify(operation.binding)}</pre>
			<div className="actions">
				<OpenChatButton bridge={bridge} conversationId={pending?.conversationId} />
			</div>
		</li>
	);
}

function InFlightList({
	snapshot,
	bridge,
}: {
	readonly snapshot: WireInstanceSnapshot | null;
	readonly bridge: Bridge;
}): ReactElement {
	if (snapshot === null) return <p className="muted">Loading the instance…</p>;
	if (snapshot.inFlight.length === 0) return <p className="muted">No operation is in flight.</p>;
	return (
		<ul className="cards" aria-label="In-flight operations">
			{snapshot.inFlight.map((operation) => (
				<InFlightRow key={operation.id} operation={operation} snapshot={snapshot} bridge={bridge} />
			))}
		</ul>
	);
}

/** The selected instance: its in-flight operations, its `.pnet` file, its canvas, and archiving. */
function InstanceDetail({
	instanceId,
	instance,
	snapshot,
	bridge,
	commands,
	onSelect,
	onOpenCanvas,
}: {
	readonly instanceId: number;
	readonly instance: WireInstance | undefined;
	readonly snapshot: WireInstanceSnapshot | null;
	readonly bridge: Bridge;
	readonly commands: Commands;
	readonly onSelect: (instanceId: number | null) => void;
	readonly onOpenCanvas: () => void;
}): ReactElement {
	return (
		<section className="instance-detail" aria-label={`Instance #${String(instanceId)}`}>
			<h2>
				{instance?.workflowId} #{instanceId}
			</h2>
			<div className="actions">
				<button type="button" className="action-button action-primary" onClick={onOpenCanvas}>
					Open canvas
				</button>
				<OpenNetFileButton bridge={bridge} netFile={netFileOf(instance)} />
				<button
					type="button"
					className="action-button action-danger"
					onClick={() => {
						commands.archive({ instanceId });
						onSelect(null);
					}}
				>
					Archive
				</button>
			</div>
			<InFlightList snapshot={snapshot} bridge={bridge} />
		</section>
	);
}

/** Instances: the live list of net instances, and the detail of the selected one. */
export function InstancesView({
	instances,
	selected,
	snapshot,
	bridge,
	commands,
	clock,
	onSelect,
	onOpenCanvas,
}: {
	readonly instances: readonly WireInstance[];
	readonly selected: number | null;
	readonly snapshot: WireInstanceSnapshot | null;
	readonly bridge: Bridge;
	readonly commands: Commands;
	readonly clock: ClockText;
	readonly onSelect: (instanceId: number | null) => void;
	readonly onOpenCanvas: () => void;
}): ReactElement {
	return (
		<div className="instances">
			{instances.length === 0 ? (
				<p className="empty">No net instance runs.</p>
			) : (
				<ul className="instance-list" aria-label="Instances">
					{instances.map((instance) => (
						<InstanceRow
							key={instance.instanceId}
							instance={instance}
							selected={instance.instanceId === selected}
							onSelect={onSelect}
							clock={clock}
						/>
					))}
				</ul>
			)}
			{selected !== null && (
				<InstanceDetail
					instanceId={selected}
					instance={instances.find((instance) => instance.instanceId === selected)}
					snapshot={snapshot}
					bridge={bridge}
					commands={commands}
					onSelect={onSelect}
					onOpenCanvas={onOpenCanvas}
				/>
			)}
		</div>
	);
}
