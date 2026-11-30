import type { ReactElement } from "react";
import type { ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { markingChange } from "@petrus/net-view-model";
import type { ClockText } from "./history.tsx";

type Focus = (kind: "place" | "transition", name: string) => void;

const labelCaptions: Readonly<Record<ViewFrame["kind"], string>> = {
	initial: "Label",
	ingress: "Label",
	occurrence: "Fired",
};

/** The longest JSON text that the rail shows on one line. */
const lineLimit = 44;

/**
 * A short value on one line. A long value is folded to the start of that line, and the reader opens it to see
 * all of it, so a step with long tokens still shows whole.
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

/** A name that selects its node, so the reader can go from a step to the tokens behind it. */
function FocusName({
	kind,
	name,
	onFocus,
}: {
	readonly kind: "place" | "transition";
	readonly name: string;
	readonly onFocus: Focus;
}): ReactElement {
	return (
		<button
			type="button"
			className="focus-name"
			data-kind={kind}
			title={`Select the ${kind} ${name}`}
			onClick={() => {
				onFocus(kind, name);
			}}
		>
			{name}
		</button>
	);
}

function ChangeSide({
	side,
	sign,
	marking,
	onFocus,
}: {
	readonly side: "Removed" | "Added";
	readonly sign: string;
	readonly marking: ViewMarking;
	readonly onFocus: Focus;
}): ReactElement | null {
	const places = Object.entries(marking);
	if (places.length === 0) return null;
	return (
		<div className="change-side" role="group" aria-label={`${side} tokens`} data-side={side.toLowerCase()}>
			<span className="change-caption">{side}</span>
			{places.map(([place, tokens]) => (
				<div key={place} className="change-place">
					<div className="change-row">
						<FocusName kind="place" name={place} onFocus={onFocus} />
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
	onFocus,
}: {
	readonly before: ViewMarking;
	readonly after: ViewMarking;
	readonly onFocus: Focus;
}): ReactElement {
	const { removed, added } = markingChange(before, after);
	const unchanged = Object.keys(removed).length + Object.keys(added).length === 0;
	return (
		<section className="step-section" aria-label="Marking change">
			<h3 title="The difference between this marking and the one before it, not the occurrence's own record.">
				Marking change: removed / added (derived)
			</h3>
			{unchanged && <p className="empty">No token changed place.</p>}
			<ChangeSide side="Removed" sign="−" marking={removed} onFocus={onFocus} />
			<ChangeSide side="Added" sign="+" marking={added} onFocus={onFocus} />
		</section>
	);
}

/** One pill per enabled transition, with the number of its enabled bindings when there is more than one. */
function EnabledSection({
	enabled,
	onFocus,
}: {
	readonly enabled: ViewFrame["enabled"];
	readonly onFocus: Focus;
}): ReactElement {
	const counts = new Map<string, number>();
	for (const { transition } of enabled) counts.set(transition, (counts.get(transition) ?? 0) + 1);
	return (
		<section className="step-section" aria-label="Enabled bindings at this step">
			<h3>
				Enabled bindings <span className="count">{enabled.length}</span>
			</h3>
			{enabled.length === 0 && <p className="empty">No transition is enabled.</p>}
			<div className="pills">
				{[...counts].map(([transition, count]) => (
					<span key={transition} className="pill">
						<FocusName kind="transition" name={transition} onFocus={onFocus} />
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
			<JsonValue value={binding} label="Event binding" />
		</section>
	);
}

function Facts({
	frame,
	clock,
	onFocus,
}: {
	readonly frame: ViewFrame;
	readonly clock: ClockText;
	readonly onFocus: Focus;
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
					<FocusName kind="transition" name={frame.label} onFocus={onFocus} />
				) : (
					<strong>{frame.label}</strong>
				)}
			</dd>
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
	onFocus,
}: {
	readonly frame: ViewFrame;
	readonly before: ViewMarking;
	readonly cursor: number;
	readonly last: number;
	readonly clock: ClockText;
	readonly onFocus: Focus;
}): ReactElement {
	return (
		<section className="step-inspector" aria-label="Step inspector">
			<header className="step-header">
				Step {cursor} / {last}
			</header>
			<Facts frame={frame} clock={clock} onFocus={onFocus} />
			<BindingSection binding={frame.binding} />
			<MarkingChangeSection before={before} after={frame.marking} onFocus={onFocus} />
			<EnabledSection enabled={frame.enabled} onFocus={onFocus} />
		</section>
	);
}
