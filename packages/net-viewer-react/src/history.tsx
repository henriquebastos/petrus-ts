import type { ReactElement } from "react";
import { memo, useEffect, useRef } from "react";
import type { ViewFrame, ViewMarking } from "@petrus/net-view-model";
import { markingChange } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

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

function changeLabel(kind: ViewFrame["kind"], removed: ViewMarking, added: ViewMarking): string {
	const deltas = (tokensByKey: ViewMarking, sign: string): readonly string[] =>
		Object.entries(tokensByKey).map(([key, tokens]) => `${key} ${sign}${String(tokens.length)}`);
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

const HistoryCard = memo(function HistoryCard({
	frame,
	before,
	index,
	current,
	clock,
	onJump,
}: {
	readonly frame: ViewFrame;
	readonly before: ViewMarking | undefined;
	readonly index: number;
	readonly current: boolean;
	readonly clock: ClockText;
	readonly onJump: (index: number) => void;
}): ReactElement {
	const { removed, added } =
		before === undefined ? { removed: noMarking, added: noMarking } : markingChange(before, frame.marking);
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
					<span className="step-badge">f{index}</span>
					<span className="card-label">
						{frame.kind === "complete" ? `${frame.label} → ${frame.variant}` : frame.label}
					</span>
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
					before={index === 0 && frame.kind !== "initial" ? undefined : markingBefore(frames, index)}
					index={index}
					current={index === cursor}
					clock={clock}
					onJump={onJump}
				/>
			))}
		</ol>
	);
}
