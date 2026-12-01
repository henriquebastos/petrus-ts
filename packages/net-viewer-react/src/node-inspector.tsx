import type { ReactElement } from "react";
import type { ViewFrame, Recording } from "@petrus/net-view-model";
import { viewTokens } from "@petrus/net-view-model";

/**
 * The selected node at the frame of the cursor: every token of a place, duplicates included, or the enabled bindings of
 * a transition.
 */
export function NodeInspector({
	recording,
	frame,
	selected,
	onSelect,
}: {
	readonly recording: Recording;
	readonly frame: ViewFrame;
	readonly selected: string;
	readonly onSelect: (id: string) => void;
}): ReactElement {
	const node = recording.nodes.find(({ id }) => id === selected);
	return (
		<aside className="inspector" aria-label="Node inspector">
			<label htmlFor="node-choice">Selected node</label>
			<select
				id="node-choice"
				value={node?.id ?? ""}
				onChange={(event) => {
					onSelect(event.target.value);
				}}
			>
				{node === undefined && <option value="">Choose a node, or click one on the canvas</option>}
				{recording.nodes.map((entry) => (
					<option key={entry.id} value={entry.id}>
						{entry.name} · {entry.kind}
					</option>
				))}
			</select>
			{node && <NodeDetails node={node} frame={frame} />}
			<details className="provenance">
				<summary>About this recording</summary>
				<p className="muted">
					The host supplies the marking and enabled bindings. A frame does not identify a concurrent step or commit
					boundary.
				</p>
				<code>{recording.source}</code>
				<h3 id="committed-marking">Committed marking</h3>
				<figure aria-labelledby="committed-marking">
					<pre>{JSON.stringify(recording.committedMarking, null, 2)}</pre>
				</figure>
			</details>
		</aside>
	);
}

function NodeDetails({
	node,
	frame,
}: {
	readonly node: Recording["nodes"][number];
	readonly frame: ViewFrame;
}): ReactElement {
	return (
		<>
			<h2>{node.name}</h2>
			<p className="muted">
				{node.kind === "place" ? "Colour set" : "Variables"}: {node.detail || "none"}
			</p>
			{node.kind === "place" ? (
				<TokenList tokens={viewTokens(frame.marking, node.name)} />
			) : (
				<>
					<h3>Enabled bindings</h3>
					<p className="muted">Computed by Petrus TS at this frame. Enabled does not mean selected to fire.</p>
					<pre className="json">
						{JSON.stringify(
							frame.enabled.filter(({ transition }) => transition === node.name).map(({ binding }) => binding),
							null,
							2,
						)}
					</pre>
					<p className="muted">Guards and arc expressions remain executable TypeScript.</p>
				</>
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
