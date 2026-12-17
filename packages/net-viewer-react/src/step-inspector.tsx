import type { ReactElement } from "react";
import type { ViewBusy, ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { markingChange } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

/**
 * Selects the node of a place or a transition that a frame names. A frame knows names and the selection is the
 * id of a node, so the viewer looks the node up.
 */
type SelectNamed = (kind: "place" | "transition", name: string) => void;

const labelCaptions: Readonly<Record<ViewFrame["kind"], string>> = {
	initial: "Label",
	ingress: "Label",
	occurrence: "Fired",
};

/** The longest JSON text that the rail shows on one line. */
const lineLimit = 44;

/**
 * A short value on one line. A long value is folded: the stylesheet cuts its one line where the rail ends, and
 * the reader opens it to see all of it, so a frame with long tokens still shows whole.
 */
function JsonValue({ value, label }: { readonly value: unknown; readonly label?: string | undefined }): ReactElement {
	const line = JSON.stringify(value);
	if (line.length <= lineLimit) {
		return (
			<pre className="json" aria-label={label}>
				{line}
			</pre>
		);
	}
	return (
		<details className="json fold" aria-label={label}>
			<summary>{line}</summary>
			<pre>{JSON.stringify(value, null, 2)}</pre>
		</details>
	);
}

/** A name that selects its node, so the reader can go from a frame to the tokens behind it. */
function SelectableName({
	kind,
	name,
	onSelectNamed,
}: {
	readonly kind: "place" | "transition";
	readonly name: string;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	return (
		<button
			type="button"
			className="focus-name"
			data-kind={kind}
			title={`Select the ${kind} ${name}`}
			onClick={() => {
				onSelectNamed(kind, name);
			}}
		>
			{name}
		</button>
	);
}

function ChangeSide({
	side,
	sign,
	tokensByPlace,
	onSelectNamed,
}: {
	readonly side: "Removed" | "Added";
	readonly sign: string;
	/** One side of a marking change: the tokens that left each place, or those that arrived. */
	readonly tokensByPlace: ViewMarking;
	readonly onSelectNamed: SelectNamed;
}): ReactElement | null {
	const places = Object.entries(tokensByPlace);
	if (places.length === 0) return null;
	return (
		<div className="change-side" role="group" aria-label={`${side} tokens`} data-side={side.toLowerCase()}>
			<span className="change-caption">{side}</span>
			{places.map(([place, tokens]) => (
				<div key={place} className="change-place">
					<div className="change-row">
						<SelectableName kind="place" name={place} onSelectNamed={onSelectNamed} />
						<span className="change-delta">
							{sign}
							{tokens.length}
						</span>
					</div>
					{tokens.map((token, index) => (
						<JsonValue key={index} value={token} />
					))}
				</div>
			))}
		</div>
	);
}

/** Derived from two neighbouring markings. A token that an occurrence takes and puts back is on neither side. */
function MarkingChangeSection({
	before,
	after,
	onSelectNamed,
}: {
	readonly before: ViewMarking;
	readonly after: ViewMarking;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	const { removed, added } = markingChange(before, after);
	const unchanged = Object.keys(removed).length + Object.keys(added).length === 0;
	return (
		<section className="step-section" aria-label="Marking change">
			<h3 title="The difference between this marking and the one before it, not the occurrence's own record.">
				Marking change: removed / added (derived)
			</h3>
			{unchanged && <p className="empty">No token changed place.</p>}
			<ChangeSide side="Removed" sign="−" tokensByPlace={removed} onSelectNamed={onSelectNamed} />
			<ChangeSide side="Added" sign="+" tokensByPlace={added} onSelectNamed={onSelectNamed} />
		</section>
	);
}

/** One pill per enabled transition, with the number of its enabled bindings when there is more than one. */
function EnabledSection({
	enabled,
	onSelectNamed,
}: {
	readonly enabled: ViewFrame["enabled"];
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	const counts = new Map<string, number>();
	for (const { transition } of enabled) counts.set(transition, (counts.get(transition) ?? 0) + 1);
	return (
		<section className="step-section" aria-label="Enabled bindings at this frame">
			<h3>
				Enabled bindings <span className="count">{enabled.length}</span>
			</h3>
			{enabled.length === 0 && <p className="empty">No transition is enabled.</p>}
			<div className="pills">
				{[...counts].map(([transition, count]) => (
					<span key={transition} className="pill">
						<SelectableName kind="transition" name={transition} onSelectNamed={onSelectNamed} />
						{count > 1 && <span className="pill-count">×{count}</span>}
					</span>
				))}
			</div>
		</section>
	);
}

function BindingSection({ binding }: { readonly binding: ViewFrame["binding"] }): ReactElement | null {
	if (Object.keys(binding).length === 0) return null;
	return (
		<section className="step-section">
			<h3>Binding</h3>
			<JsonValue value={binding} label="Frame binding" />
		</section>
	);
}

function ResultSection({ frame }: { readonly frame: ViewFrame }): ReactElement | null {
	if (frame.kind !== "occurrence" || frame.result === undefined) return null;
	return (
		<section className="step-section">
			<h3>Result</h3>
			<JsonValue value={frame.result} label="Frame result" />
		</section>
	);
}

function InFlightSection({
	busy,
	onSelectNamed,
}: {
	readonly busy: ViewBusy | undefined;
	readonly onSelectNamed: SelectNamed;
}): ReactElement | null {
	const entries = busy === undefined ? [] : Object.entries(busy).filter(([, tokens]) => tokens.length > 0);
	if (entries.length === 0) return null;
	return (
		<section className="step-section" aria-label="In-flight at this frame">
			<h3>
				In-flight at this frame{" "}
				<span className="count">{entries.reduce((sum, [, list]) => sum + list.length, 0)}</span>
			</h3>
			{entries.map(([transition, tokens]) => (
				<div key={transition} className="change-place">
					<div className="change-row">
						<SelectableName kind="transition" name={transition} onSelectNamed={onSelectNamed} />
						<span className="change-delta">{tokens.length}</span>
					</div>
					{tokens.map((token, index) => (
						<JsonValue key={index} value={token} />
					))}
				</div>
			))}
		</section>
	);
}

function OccurrenceFacts({ frame }: { readonly frame: ViewFrame }): ReactElement | null {
	if (frame.kind !== "occurrence") return null;
	return (
		<>
			{frame.phase !== undefined && (
				<>
					<dt>Phase</dt>
					<dd>{frame.phase}</dd>
				</>
			)}
			{frame.variant !== undefined && (
				<>
					<dt>Variant</dt>
					<dd>{frame.variant}</dd>
				</>
			)}
		</>
	);
}

function Facts({
	frame,
	clock,
	onSelectNamed,
}: {
	readonly frame: ViewFrame;
	readonly clock: ClockText;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	return (
		<dl className="step-facts">
			<dt>Kind</dt>
			<dd className="step-kind" data-kind={frame.kind}>
				{frame.kind}
			</dd>
			<dt>{labelCaptions[frame.kind]}</dt>
			<dd>
				{frame.kind === "occurrence" ? (
					<SelectableName kind="transition" name={frame.label} onSelectNamed={onSelectNamed} />
				) : (
					<strong>{frame.label}</strong>
				)}
			</dd>
			<OccurrenceFacts frame={frame} />
			<dt>Time</dt>
			<dd>{frame.at === null ? "not started" : clock(frame.at)}</dd>
		</dl>
	);
}

/** Explains the frame at the cursor: what happened, with which binding, and what it changed. */
export function StepInspector({
	frame,
	before,
	cursor,
	last,
	clock,
	onSelectNamed,
}: {
	readonly frame: ViewFrame;
	readonly before: ViewMarking;
	readonly cursor: number;
	readonly last: number;
	readonly clock: ClockText;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	return (
		<section className="step-inspector" aria-label="Frame inspector">
			<header className="step-header">
				Frame {cursor} / {last}
			</header>
			<Facts frame={frame} clock={clock} onSelectNamed={onSelectNamed} />
			<BindingSection binding={frame.binding} />
			<ResultSection frame={frame} />
			<InFlightSection busy={frame.busy} onSelectNamed={onSelectNamed} />
			<MarkingChangeSection before={before} after={frame.marking} onSelectNamed={onSelectNamed} />
			<EnabledSection enabled={frame.enabled} onSelectNamed={onSelectNamed} />
		</section>
	);
}
