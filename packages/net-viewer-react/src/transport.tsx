import type { ReactElement } from "react";
import type { ViewFrame } from "@petrus/net-view-model";
import type { Navigation } from "./navigation.ts";

function StepButton({
	label,
	hint,
	glyph,
	disabled,
	onPress,
}: {
	readonly label: string;
	readonly hint: string;
	readonly glyph: string;
	readonly disabled: boolean;
	readonly onPress: () => void;
}): ReactElement {
	return (
		<button
			type="button"
			className="step-button"
			aria-label={label}
			title={`${label} (${hint})`}
			disabled={disabled}
			onClick={onPress}
		>
			{glyph}
		</button>
	);
}

/**
 * First, back, play or pause, forward, last, the frame of the cursor out of the last one, and the way back to the last
 * frame of a live run.
 */
export function Transport({
	navigation,
	goLive,
}: {
	readonly navigation: Navigation;
	readonly goLive: (() => void) | undefined;
}): ReactElement {
	const { cursor, last, playing, go, togglePlay } = navigation;
	const atStart = cursor === 0;
	const atEnd = cursor === last;
	return (
		<section className="transport" aria-label="Replay navigation">
			<StepButton
				label="First frame"
				hint="{"
				glyph="⏮"
				disabled={atStart}
				onPress={() => {
					go(0);
				}}
			/>
			<StepButton
				label="Previous frame"
				hint="["
				glyph="⏴"
				disabled={atStart}
				onPress={() => {
					go(cursor - 1);
				}}
			/>
			<button
				type="button"
				className="step-button"
				aria-label={playing ? "Pause" : "Play"}
				title={`${playing ? "Pause" : "Play"} (Space)`}
				data-playing={playing}
				disabled={atEnd}
				onClick={togglePlay}
			>
				{playing ? "⏸" : "⏯"}
			</button>
			<StepButton
				label="Next frame"
				hint="]"
				glyph="⏵"
				disabled={atEnd}
				onPress={() => {
					go(cursor + 1);
				}}
			/>
			<StepButton
				label="Final frame"
				hint="}"
				glyph="⏭"
				disabled={atEnd}
				onPress={() => {
					go(last);
				}}
			/>
			<output aria-live="polite">
				{cursor} / {last}
			</output>
			{goLive && (
				<button type="button" className="go-live" title="Follow the last frame again (l)" onClick={goLive}>
					Go live
				</button>
			)}
		</section>
	);
}

/**
 * One tick per frame at even spacing, and a mark over the tick of the cursor. Without a frame there is no tick,
 * so no mark. A tick here is the button of one frame on the tape, not a tick of a clock or of the play timer.
 */
export function Tape({
	frames,
	cursor,
	onJump,
}: {
	readonly frames: readonly ViewFrame[];
	readonly cursor: number;
	readonly onJump: (index: number) => void;
}): ReactElement {
	const left = (index: number): string => `${String(((index + 0.5) / frames.length) * 100)}%`;
	return (
		<nav className="tape" aria-label="Frame timeline" data-dense={frames.length > 40}>
			<span className="tape-lane">frames</span>
			<div className="tape-track">
				{frames.map((frame, index) => (
					<button
						key={index}
						type="button"
						className="tick"
						style={{ left: left(index) }}
						data-kind={frame.kind}
						data-tick={index}
						aria-current={index === cursor ? "step" : undefined}
						aria-label={`Go to frame ${String(index)}: ${frame.label}`}
						title={`${String(index)} · ${frame.kind} · ${frame.label}`}
						onClick={() => {
							onJump(index);
						}}
					/>
				))}
				{frames.length > 0 && (
					<span className="tape-cursor" style={{ left: left(cursor) }} aria-hidden="true">
						▼
					</span>
				)}
			</div>
		</nav>
	);
}
