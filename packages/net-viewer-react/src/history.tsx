import type { ReactElement } from "react";
import { memo, useEffect, useRef } from "react";
import type { ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { markingChange } from "@petrus/net-view-model";

/**
 * Writes the `at` of a frame or a note for a reader. The host knows what its clock counts.
 * The log, the step inspector and the viewer take the type from this file too.
 */
export type ClockText = (at: number) => string;

/** A logical clock reading: the clock of a recording counts ticks, not milliseconds. */
export const tickText: ClockText = (at) => `t${String(at)}`;

/** One side of a marking change as counts: for each place, how many tokens left it or arrived. */
function Deltas({
	tokensByPlace,
	sign,
	side,
}: {
	readonly tokensByPlace: ViewMarking;
	readonly sign: string;
	readonly side: "removed" | "added";
}): ReactElement {
	return (
		<>
			{Object.entries(tokensByPlace).map(([place, tokens]) => (
				<span key={place} className="delta" data-side={side}>
					{place} {sign}
					{tokens.length}
				</span>
			))}
		</>
	);
}

const derivedChange = "Marking change (derived)";

/**
 * What a card's change says in the accessible name of the card: that it is derived, then the kind and the deltas
 * that the card shows. An `aria-label` takes the place of the content of its element in that name, so the label
 * repeats the content.
 */
function changeLabel(kind: ViewFrame["kind"], removed: ViewMarking, added: ViewMarking): string {
	const deltas = (tokensByPlace: ViewMarking, sign: string): readonly string[] =>
		Object.entries(tokensByPlace).map(([place, tokens]) => `${place} ${sign}${String(tokens.length)}`);
	return `${derivedChange}: ${[kind, ...deltas(removed, "−"), ...deltas(added, "+")].join(", ")}`;
}

function EnabledPills({ enabled }: { readonly enabled: ViewFrame["enabled"] }): ReactElement | null {
	const transitions = [...new Set(enabled.map(({ transition }) => transition))];
	if (transitions.length === 0) return null;
	return (
		<div className="pills">
			<span className="pills-caption">enabled</span>
			{transitions.map((transition) => (
				<span key={transition} className="pill">
					{transition}
				</span>
			))}
		</div>
	);
}

/**
 * A card is rendered again only when a prop changes. Its two frames do not change, the viewer passes the same
 * `onJump` at each render, and the host is asked to do so with `clock`: so a growing history renders only its
 * new cards, and the card that the cursor leaves or reaches.
 */
const HistoryCard = memo(function HistoryCard({
	frame,
	before,
	index,
	current,
	clock,
	onJump,
}: {
	readonly frame: ViewFrame;
	readonly before: ViewMarking;
	readonly index: number;
	readonly current: boolean;
	readonly clock: ClockText;
	readonly onJump: (index: number) => void;
}): ReactElement {
	const { removed, added } = markingChange(before, frame.marking);
	return (
		<li>
			<button
				type="button"
				className="card"
				data-kind={frame.kind}
				aria-current={current ? "step" : undefined}
				onClick={() => {
					onJump(index);
				}}
			>
				<span className="card-header">
					<span className="step-badge">s{index}</span>
					<span className="card-label">{frame.label}</span>
					<span className="card-time">{frame.at === null ? "" : clock(frame.at)}</span>
				</span>
				<span className="card-change" title={derivedChange} aria-label={changeLabel(frame.kind, removed, added)}>
					<span className="card-kind">{frame.kind}</span>
					<Deltas tokensByPlace={removed} sign="−" side="removed" />
					<Deltas tokensByPlace={added} sign="+" side="added" />
				</span>
				<EnabledPills enabled={frame.enabled} />
			</button>
		</li>
	);
});

const noMarking: ViewMarking = {};

/** The marking that a frame changed: that of the frame before it, and the empty marking before frame 0. */
export function markingBefore(frames: readonly ViewFrame[], index: number): ViewMarking {
	return frames[index - 1]?.marking ?? noMarking;
}

/** Every frame as a card. A click moves the cursor, and the card of the cursor stays in view. */
export function RunHistory({
	frames,
	cursor,
	clock,
	onJump,
}: {
	readonly frames: readonly ViewFrame[];
	readonly cursor: number;
	readonly clock: ClockText;
	readonly onJump: (index: number) => void;
}): ReactElement {
	const list = useRef<HTMLOListElement>(null);
	useEffect(() => {
		list.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
	}, [cursor]);
	return (
		<ol ref={list} className="history" aria-label="Run history">
			{frames.map((frame, index) => (
				<HistoryCard
					key={index}
					frame={frame}
					before={markingBefore(frames, index)}
					index={index}
					current={index === cursor}
					clock={clock}
					onJump={onJump}
				/>
			))}
		</ol>
	);
}
