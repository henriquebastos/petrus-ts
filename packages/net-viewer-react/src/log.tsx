import type { ReactElement } from "react";
import type { ViewNote } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

function anchor(note: ViewNote): string {
	return note.revisionSeq === undefined
		? "f" + String(Math.max(0, note.position - 1))
		: "revision " + String(note.revisionSeq);
}

function later(note: ViewNote, cursor: number, seq: number | undefined): boolean {
	return note.revisionSeq !== undefined && seq !== undefined ? note.revisionSeq > seq : note.position > cursor + 1;
}

/** Dim notes written after the displayed revision. Static recordings can use a frame count instead. */
export function NoteLog({
	notes,
	cursor,
	seq,
	clock,
}: {
	readonly notes: readonly ViewNote[];
	readonly cursor: number;
	readonly seq: number | undefined;
	readonly clock: ClockText;
}): ReactElement {
	if (notes.length === 0) return <p className="empty log-empty">The host supplied no log lines.</p>;
	return (
		<ol className="log" aria-label="Host log">
			{notes.map((note, index) => (
				<li key={index} className="note" data-later={later(note, cursor, seq)}>
					<span className="note-meta">
						<span className="note-source">{note.source}</span>
						<span className="note-at">
							{clock(note.at)} · {anchor(note)}
						</span>
					</span>
					<span className="note-text">{note.text}</span>
				</li>
			))}
		</ol>
	);
}
