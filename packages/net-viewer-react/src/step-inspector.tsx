import type { ReactElement } from "react";
import type {
	ViewArcMovement,
	ViewCompletedFiring,
	ViewFrame,
	ViewInFlight,
	ViewMarking,
	ViewTestEvidence,
} from "@petrus/net-view-model";
import { markingChange } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

type SelectNamed = (kind: "place" | "transition" | "handler", name: string) => void;

const labelCaptions: Readonly<Record<ViewFrame["kind"], string>> = {
	initial: "Label",
	external: "Source",
	reserve: "Reserved",
	complete: "Completed",
	budget: "Budget",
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
	readonly kind: "place" | "transition" | "handler";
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

function ResultValueSection({ value }: { readonly value: unknown }): ReactElement {
	return (
		<section className="step-section">
			<h3>Result value</h3>
			<JsonValue value={value} label="Result value" />
		</section>
	);
}

function MovementsList({
	title,
	movements,
	onSelectNamed,
}: {
	readonly title: string;
	readonly movements: readonly ViewArcMovement[];
	readonly onSelectNamed: SelectNamed;
}): ReactElement | null {
	if (movements.length === 0) return null;
	return (
		<section className="step-section" aria-label={title}>
			<h3>
				{title} <span className="count">{movements.length}</span>
			</h3>
			{movements.map((movement) => (
				<div key={movement.arcId} className="change-place" data-arc-id={movement.arcId}>
					<div className="change-row">
						<SelectableName kind="place" name={movement.place} onSelectNamed={onSelectNamed} />
						<span className="change-delta">{movement.tokens.length}</span>
					</div>
					{movement.tokens.map((token, index) => (
						<JsonValue key={index} value={token} />
					))}
				</div>
			))}
		</section>
	);
}

function TestsList({
	tests,
	onSelectNamed,
}: {
	readonly tests: readonly ViewTestEvidence[];
	readonly onSelectNamed: SelectNamed;
}): ReactElement | null {
	if (tests.length === 0) return null;
	return (
		<section className="step-section" aria-label="Tested conditions">
			<h3>
				Tested conditions at reservation <span className="count">{tests.length}</span>
			</h3>
			{tests.map((item) => (
				<div key={item.arcId} className="change-place" data-test-kind={item.kind} data-arc-id={item.arcId}>
					<div className="change-row">
						<SelectableName kind="place" name={item.place} onSelectNamed={onSelectNamed} />
						<span className="change-delta">{item.kind}</span>
					</div>
					{item.tokens.length === 0 && <span className="muted">No tokens tested.</span>}
					{item.tokens.map((token, index) => (
						<JsonValue key={index} value={token} />
					))}
				</div>
			))}
		</section>
	);
}

type Firing = ViewCompletedFiring | ViewInFlight;

function FiringEvidence({
	firing,
	onSelectNamed,
}: {
	readonly firing: Firing;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	return (
		<>
			<MovementsList title="Consumed inputs" movements={firing.inputs ?? []} onSelectNamed={onSelectNamed} />
			<TestsList tests={firing.tests ?? []} onSelectNamed={onSelectNamed} />
			{"outputs" in firing && (
				<MovementsList title="Produced outputs" movements={firing.outputs} onSelectNamed={onSelectNamed} />
			)}
		</>
	);
}

function firingId(firing: Firing): string {
	return "id" in firing ? firing.id : firing.opId;
}

function StartedFiring({
	firing,
	onSelectNamed,
}: {
	readonly firing: Firing;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	const source = "id" in firing;
	const id = firingId(firing);
	return (
		<div className="step-section" role="group" aria-label={`Firing ${id}`}>
			<dl className="step-facts">
				<dt>{source ? labelCaptions.external : labelCaptions.reserve}</dt>
				<dd>
					<SelectableName kind="transition" name={firing.transition} onSelectNamed={onSelectNamed} />
				</dd>
				<dt>{source ? "Firing" : "Operation"}</dt>
				<dd>{id}</dd>
				{source && (
					<>
						<dt>Variant</dt>
						<dd>{firing.variant}</dd>
					</>
				)}
			</dl>
			<BindingSection binding={firing.binding} />
			{source && <ResultValueSection value={firing.value} />}
			<FiringEvidence firing={firing} onSelectNamed={onSelectNamed} />
		</div>
	);
}

function startedFirings(frame: ViewFrame): readonly Firing[] | undefined {
	if (frame.kind === "external") return frame.completed;
	if (frame.kind !== "reserve") return undefined;
	const active = new Map(frame.inFlight.map((firing) => [firing.opId, firing]));
	if (frame.started === undefined) {
		return [active.get(frame.opId) ?? { opId: frame.opId, transition: frame.label, binding: frame.binding }];
	}
	return frame.started.flatMap((id) => active.get(id) ?? []);
}

function FiringDetails({
	frame,
	onSelectNamed,
}: {
	readonly frame: ViewFrame;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	const started = startedFirings(frame);
	if (started !== undefined) {
		return (
			<>
				{started.map((firing) => (
					<StartedFiring key={firingId(firing)} firing={firing} onSelectNamed={onSelectNamed} />
				))}
			</>
		);
	}
	return (
		<>
			<BindingSection binding={frame.binding} />
			{frame.kind === "complete" && <ResultValueSection value={frame.value} />}
			{frame.completed?.map((firing) => (
				<FiringEvidence key={firing.id} firing={firing} onSelectNamed={onSelectNamed} />
			))}
		</>
	);
}

function LabelValue({
	frame,
	onSelectNamed,
}: {
	readonly frame: ViewFrame;
	readonly onSelectNamed: SelectNamed;
}): ReactElement {
	if (frame.kind === "external" && frame.completed === undefined) {
		return <SelectableName kind="transition" name={frame.label} onSelectNamed={onSelectNamed} />;
	}
	if (frame.kind === "complete") {
		return <SelectableName kind="handler" name={frame.label} onSelectNamed={onSelectNamed} />;
	}
	return <strong>{frame.label}</strong>;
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
			{frame.kind !== "reserve" && (
				<>
					<dt>{labelCaptions[frame.kind]}</dt>
					<dd>
						<LabelValue frame={frame} onSelectNamed={onSelectNamed} />
					</dd>
				</>
			)}
			{frame.kind === "complete" && (
				<>
					<dt>Operation</dt>
					<dd>{frame.opId}</dd>
					<dt>Variant</dt>
					<dd>{frame.variant}</dd>
				</>
			)}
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
	const hasPriorFrame = cursor > 0 || frame.kind === "initial";
	return (
		<section className="step-inspector" aria-label="Frame inspector">
			<header className="step-header">
				Frame {cursor} / {last}
			</header>
			<Facts frame={frame} clock={clock} onSelectNamed={onSelectNamed} />
			<FiringDetails frame={frame} onSelectNamed={onSelectNamed} />
			{hasPriorFrame && <MarkingChangeSection before={before} after={frame.marking} onSelectNamed={onSelectNamed} />}
			{frame.enabledError !== undefined ? (
				<section className="step-section" aria-label="Inspection error">
					<h3>Enabled inspection error</h3>
					<p className="empty">{frame.enabledError}</p>
				</section>
			) : (
				<EnabledSection enabled={frame.enabled} onSelectNamed={onSelectNamed} />
			)}
		</section>
	);
}
