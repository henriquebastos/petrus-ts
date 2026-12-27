import type { ReactElement, ReactNode } from "react";
import type { ViewFrame, Recording } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";
import type { NodeActionContext, PendingOperation, ViewerActions } from "./actions.tsx";
import { pendingForNode, PendingOperationList, TokenInjectForm } from "./actions.tsx";
import type { ClockText } from "./clock-text.ts";
import { tickText } from "./clock-text.ts";

function NodeChoice({
	nodes,
	selectedId,
	onSelect,
}: {
	readonly nodes: Recording["nodes"];
	readonly selectedId: string;
	readonly onSelect: (id: string) => void;
}): ReactElement {
	return (
		<>
			<label htmlFor="node-choice">Selected node</label>
			<select
				id="node-choice"
				value={selectedId}
				onChange={(event) => {
					onSelect(event.target.value);
				}}
			>
				{selectedId === "" && <option value="">Choose a node, or click one on the canvas</option>}
				{nodes.map((entry) => (
					<option key={entry.id} value={entry.id}>
						{entry.name} · {entry.kind}
					</option>
				))}
			</select>
		</>
	);
}

/**
 * The selected node at the frame of the cursor: every token of a place, duplicates included, or the enabled bindings of
 * a transition, plus any pending operations or host action controls for that node.
 */
export function NodeInspector({
	recording,
	frame,
	selected,
	onSelect,
	pending,
	actions,
	clock = tickText,
	nodeActions,
}: {
	readonly recording: Recording;
	readonly frame: ViewFrame;
	readonly selected: string;
	readonly onSelect: (id: string) => void;
	readonly pending?: readonly PendingOperation[] | undefined;
	readonly actions?: ViewerActions | undefined;
	readonly clock?: ClockText | undefined;
	readonly nodeActions?: ((context: NodeActionContext) => ReactNode) | undefined;
}): ReactElement {
	const node = recording.nodes.find(({ id }) => id === selected);
	return (
		<aside className="inspector" aria-label="Node inspector">
			<NodeChoice nodes={recording.nodes} selectedId={node?.id ?? ""} onSelect={onSelect} />
			{node && (
				<NodeDetails
					node={node}
					frame={frame}
					pending={pendingForNode(pending, node, new Set(recording.nodes.map(({ id }) => id)))}
					actions={actions}
					clock={clock}
					nodeActions={nodeActions}
				/>
			)}
			<ProvenanceDetails recording={recording} />
		</aside>
	);
}

function ProvenanceDetails({ recording }: { readonly recording: Recording }): ReactElement {
	return (
		<details className="provenance">
			<summary>About this recording</summary>
			<p className="muted">
				The host supplies the marking and enabled bindings. Each frame shows one committed revision. A reservation
				can start several firings.
			</p>
			<code>{recording.source}</code>
			<h3 id="committed-marking">Committed marking</h3>
			<figure aria-labelledby="committed-marking">
				<pre>{JSON.stringify(recording.committedMarking, null, 2)}</pre>
			</figure>
			{recording.committedInFlight.length > 0 && (
				<>
					<h3 id="committed-in-flight">Committed in-flight</h3>
					<figure aria-labelledby="committed-in-flight">
						<pre>{JSON.stringify(recording.committedInFlight, null, 2)}</pre>
					</figure>
				</>
			)}
		</details>
	);
}

function NodePendingSection({
	nodeName,
	pending,
	actions,
	clock,
}: {
	readonly nodeName: string;
	readonly pending: readonly PendingOperation[];
	readonly actions: ViewerActions | undefined;
	readonly clock: ClockText;
}): ReactElement | null {
	if (pending.length === 0) return null;
	return (
		<section className="node-pending" aria-label={`Pending operations on ${nodeName}`}>
			<h3>
				Pending operations <span className="count">{pending.length}</span>
			</h3>
			<PendingOperationList
				operations={pending}
				clock={clock}
				actions={actions}
				label={`Pending operations on ${nodeName}`}
			/>
		</section>
	);
}

function NodeActionsSlot({
	context,
	nodeActions,
}: {
	readonly context: NodeActionContext;
	readonly nodeActions: ((context: NodeActionContext) => ReactNode) | undefined;
}): ReactElement | null {
	const content = nodeActions?.(context);
	if (content === undefined || content === null) return null;
	return (
		<section className="node-actions" aria-label={`Actions for ${context.node.name}`}>
			{content}
		</section>
	);
}

function PlaceBody({
	node,
	frame,
	onInject,
}: {
	readonly node: Recording["nodes"][number];
	readonly frame: ViewFrame;
	readonly onInject: ViewerActions["onInject"];
}): ReactElement {
	return (
		<>
			{onInject !== undefined && <TokenInjectForm key={node.id} place={node.name} onInject={onInject} />}
			<TokenList tokens={viewTokens(frame.marking, node.name)} />
		</>
	);
}

function VariantsSection({ variants }: { readonly variants: readonly string[] | undefined }): ReactElement | null {
	if (variants === undefined || variants.length === 0) return null;
	return (
		<>
			<h3>
				Variants <span className="count">{variants.length}</span>
			</h3>
			<div className="pills" aria-label="Declared variants">
				{variants.map((variant) => (
					<span key={variant} className="pill">
						{variant}
					</span>
				))}
			</div>
		</>
	);
}

function InFlightSection({ nodeName, frame }: { readonly nodeName: string; readonly frame: ViewFrame }): ReactElement {
	const active = frame.inFlight.filter(({ transition }) => transition === nodeName);
	return (
		<>
			<h3>
				In-flight activations <span className="count">{active.length}</span>
			</h3>
			{active.length === 0 ? (
				<p className="empty">No in-flight activations.</p>
			) : (
				<ol className="tokens" aria-label="In-flight activations">
					{active.map((op) => (
						<li key={op.opId}>
							<pre>{JSON.stringify({ opId: op.opId, binding: op.binding }, null, 2)}</pre>
						</li>
					))}
				</ol>
			)}
		</>
	);
}

function TransitionBody({
	node,
	frame,
}: {
	readonly node: Recording["nodes"][number];
	readonly frame: ViewFrame;
}): ReactElement {
	return (
		<>
			{node.source === true && <p className="muted">Environment transition (fired from outside the net).</p>}
			<VariantsSection variants={node.variants} />
			{node.source !== true && <InFlightSection nodeName={node.name} frame={frame} />}
			<h3>Enabled bindings</h3>
			<p className="muted">Computed by Petrus TS at this frame. Enabled does not mean selected to fire.</p>
			{frame.enabledError !== undefined ? (
				<p className="empty">{frame.enabledError}</p>
			) : (
				<pre className="json">
					{JSON.stringify(
						frame.enabled.filter(({ transition }) => transition === node.name).map(({ binding }) => binding),
						null,
						2,
					)}
				</pre>
			)}
			<p className="muted">Guards and arc expressions remain executable TypeScript.</p>
		</>
	);
}

function NodeDetails({
	node,
	frame,
	pending,
	actions,
	clock,
	nodeActions,
}: {
	readonly node: Recording["nodes"][number];
	readonly frame: ViewFrame;
	readonly pending: readonly PendingOperation[];
	readonly actions: ViewerActions | undefined;
	readonly clock: ClockText;
	readonly nodeActions: ((context: NodeActionContext) => ReactNode) | undefined;
}): ReactElement {
	return (
		<>
			<h2>{node.name}</h2>
			<p className="muted">
				{node.kind === "place" ? "Colour set" : "Variables"}: {node.detail || "none"}
			</p>
			<NodePendingSection nodeName={node.name} pending={pending} actions={actions} clock={clock} />
			<NodeActionsSlot context={{ node, frame, pending }} nodeActions={nodeActions} />
			{node.kind === "place" ? (
				<PlaceBody node={node} frame={frame} onInject={actions?.onInject} />
			) : (
				<TransitionBody node={node} frame={frame} />
			)}
		</>
	);
}

function TokenList({ tokens }: { readonly tokens: readonly unknown[] }): ReactElement {
	return (
		<>
			<h3>
				Tokens <span className="count">{tokens.length}</span>
			</h3>
			{tokens.length === 0 ? (
				<p className="empty">This place has no tokens.</p>
			) : (
				<ol className="tokens" aria-label="Token values">
					{tokens.map((token, index) => (
						<li key={index}>
							<pre>{JSON.stringify(token, null, 2)}</pre>
						</li>
					))}
				</ol>
			)}
		</>
	);
}
