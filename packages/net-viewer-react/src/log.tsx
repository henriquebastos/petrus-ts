import type { ReactElement } from "react";
import type { ViewNote } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

/**
 * The index of the frame after which the host wrote the line: `position` counts the frames that existed then,
 * so it is one more than that index. A line written before any frame shows as written after frame 0.
 */
function stepOf(note: ViewNote): number {
	return Math.max(0, note.position - 1);
}

/**
 * The host's log: its lines of text, not the runtime's log that the frames replay. A line belongs to the frame
 * after which it was written, so it is current when
 * `position <= cursor + 1`. A line written after a later frame is dimmed: at the cursor it had not happened.
 */
export function NoteLog({
	notes,
	cursor,
	clock,
}: {
	readonly notes: readonly ViewNote[];
	readonly cursor: number;
	readonly clock: ClockText;
}): ReactElement {
	if (notes.length === 0) return <p className="empty log-empty">The host supplied no log lines.</p>;
	return (
		<ol className="log" aria-label="Host log">
			{notes.map((note, index) => (
				<li key={index} className="note" data-later={note.position > cursor + 1}>
					<span className="note-meta">
						<span className="note-source">{note.source}</span>
						<span className="note-at">
							{clock(note.at)} · f{stepOf(note)}
						</span>
					</span>
					<span className="note-text">{note.text}</span>
				</li>
			))}
		</ol>
	);
}
