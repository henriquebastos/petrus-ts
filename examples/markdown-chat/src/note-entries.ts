import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Cursor } from "@earendil-works/pi-durable";
import { defineEntry } from "@earendil-works/pi-durable";
import type { ViewNote } from "@petrus/net-view-model";
import { compile, int, num, obj, opt, str } from "@earendil-works/pi-schema";

/** What the notes need of a Durable conversation: to append an entry in a commit, and to read its entries. */
export type NoteConversation = Pick<Conversation, "id" | "commit" | "entries">;

/**
 * The entry of one note. It has only `kind` and `data`: Durable takes an entry with no `model` as one for display,
 * and adds nothing of it to the model's context.
 */
const NoteEntry = defineEntry<ViewNote>("petrus.markdown-chat.note");

/** The data of a note's entry. An entry of the kind is read from the storage, so its data is checked. */
const StoredNote = obj({
	position: int({ minimum: 0 }),
	revisionSeq: opt(int({ minimum: 1 })),
	at: num(),
	source: str(),
	text: str(),
});

const isStoredNote = compile(StoredNote).check;

const context: Context = BACKGROUND_CONTEXT;

/** How many entries one read asks for. Durable's own scans take pages of this size. */
const pageSize = 256;

/**
 * The notes that the conversation holds, oldest first. Durable has no query by kind, so this reads every entry of
 * the conversation, page by page. An entry of the kind whose data is no note is a bug of the code that wrote it:
 * `report` gets an error that names it, and the entry is left out.
 */
export async function storedNotes(
	conversation: NoteConversation,
	report: (error: unknown) => void,
): Promise<readonly ViewNote[]> {
	const notes: ViewNote[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await conversation.entries({ order: "ascending" }, pageSize, cursor, context);
		for (const entry of page.items) {
			if (entry.kind !== NoteEntry.kind) continue;
			if (isStoredNote(entry.data)) {
				notes.push(entry.data);
			} else {
				report(new Error(`Entry ${String(entry.id)} of the kind ${entry.kind} holds no note`));
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return notes;
}

/** Writes the notes of one run of the host into its conversation, one entry for each, in the order of the calls. */
export type NoteWriter = {
	/**
	 * Queues the note and returns at once: its commit runs after the commits of the notes before it. The caller may
	 * be inside a commit of the Session, where it must not call the Session; the commit of a note starts in a
	 * later microtask.
	 */
	readonly write: (note: ViewNote) => void;
	/** Settles when every note that is queued now is written, reported or dropped. */
	readonly written: () => Promise<void>;
	/**
	 * Drops the notes whose commits have not started, and every later one. The host calls it when its Harness
	 * begins to close: the Session takes no commit from then on.
	 */
	readonly stop: () => void;
};

/**
 * A writer with no note queued. A commit that fails gives its error to `report`, and the notes after it are still
 * written: a storage that failed has closed the Session, which stops the writer (see `NoteWriter.stop`).
 */
export function createNoteWriter(conversation: NoteConversation, report: (error: unknown) => void): NoteWriter {
	let stopped = false;
	let last = Promise.resolve();
	const append = async (note: ViewNote): Promise<void> => {
		if (stopped) return;
		try {
			await conversation.commit(async (tx) => {
				await tx.appendEntry(NoteEntry, conversation.id, { data: note });
			}, context);
		} catch (error) {
			report(error);
		}
	};
	return {
		write: (note) => {
			last = last.then(() => append(note));
		},
		written: () => last,
		stop: () => {
			stopped = true;
		},
	};
}
