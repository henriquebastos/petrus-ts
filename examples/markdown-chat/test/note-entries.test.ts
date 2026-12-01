import { fc, test } from "@fast-check/vitest";
import { createModels } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { ViewNote } from "@petrus/net-view-model";
import { describe, expect } from "vitest";
import type { NoteConversation } from "../src/note-entries.ts";
import { createNoteWriter, storedNotes } from "../src/note-entries.ts";
import { context } from "./desk.ts";

/** The root conversation of a new Harness over storage in memory. */
async function openRoot(): Promise<{ readonly harness: Harness; readonly root: Conversation }> {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry: createRegistry() },
		context,
	);
	return { harness, root: await harness.root(context) };
}

function noteOf(text: string, position = 0): ViewNote {
	return { position, at: 1_000 + position, source: "host", text };
}

const unreported = (error: unknown): never => {
	throw new Error("no failure is expected", { cause: error });
};

const anyNote: fc.Arbitrary<ViewNote> = fc.record({
	position: fc.nat(),
	at: fc.integer(),
	source: fc.string(),
	text: fc.string(),
});

describe("createNoteWriter and storedNotes", () => {
	test.prop([fc.array(anyNote, { maxLength: 12 })], { numRuns: 25 })(
		"the notes that were written are the notes that are stored, in the order of the writes",
		async (notes) => {
			const { harness, root } = await openRoot();
			const writer = createNoteWriter(root, unreported);
			for (const note of notes) writer.write(note);
			await writer.written();
			expect(await storedNotes(root, unreported)).toStrictEqual(notes);
			await harness.close(context);
		},
	);

	test("reads a conversation of more entries than one page holds", async () => {
		const { harness, root } = await openRoot();
		const writer = createNoteWriter(root, unreported);
		const notes = Array.from({ length: 300 }, (_, index) => noteOf(`line ${String(index)}`, index));
		for (const note of notes) writer.write(note);
		await writer.written();
		expect(await storedNotes(root, unreported)).toStrictEqual(notes);
		await harness.close(context);
	});

	test("a note is one entry of the conversation, and no message of the model's context", async () => {
		const { harness, root } = await openRoot();
		const writer = createNoteWriter(root, unreported);
		writer.write(noteOf("chat"));
		writer.write(noteOf("block 1 written", 9));
		await writer.written();
		const { items } = await root.entries({ order: "ascending" }, 10, undefined, context);
		expect(items.map(({ kind, data }) => ({ kind, data }))).toStrictEqual([
			{ kind: "petrus.markdown-chat.note", data: noteOf("chat") },
			{ kind: "petrus.markdown-chat.note", data: noteOf("block 1 written", 9) },
		]);
		expect((await root.context(context)).messages).toStrictEqual([]);
		await harness.close(context);
	});

	test("an entry of other kinds is no note", async () => {
		const { harness, root } = await openRoot();
		await root.commit((tx) => tx.appendEntry(root.id, { kind: "other", data: noteOf("no note") }), context);
		expect(await storedNotes(root, unreported)).toStrictEqual([]);
		await harness.close(context);
	});

	test("a stored note whose data does not fit, or has a field that a note does not have, is reported and left out, and the others are read", async () => {
		const { harness, root } = await openRoot();
		const writer = createNoteWriter(root, unreported);
		const kind = "petrus.markdown-chat.note";
		writer.write(noteOf("chat"));
		await writer.written();
		const bad = await root.commit((tx) => tx.appendEntry(root.id, { kind, data: { text: "no position" } }), context);
		const none = await root.commit((tx) => tx.appendEntry(root.id, { kind }), context);
		const extra = { ...noteOf("extra"), colour: "red" };
		const unknown = await root.commit((tx) => tx.appendEntry(root.id, { kind, data: extra }), context);
		writer.write(noteOf("closing", 4));
		await writer.written();
		const reported: unknown[] = [];
		expect(await storedNotes(root, (error) => reported.push(error))).toStrictEqual([
			noteOf("chat"),
			noteOf("closing", 4),
		]);
		expect(reported).toStrictEqual([
			new Error(`Entry ${String(bad.id)} of the kind ${kind} holds no note`),
			new Error(`Entry ${String(none.id)} of the kind ${kind} holds no note`),
			new Error(`Entry ${String(unknown.id)} of the kind ${kind} holds no note`),
		]);
		await harness.close(context);
	});

	test("a write that fails is reported, and the next note is written", async () => {
		const { harness, root } = await openRoot();
		let failures = 1;
		const failing: NoteConversation = {
			id: root.id,
			entries: (...call) => root.entries(...call),
			commit: (...call) => {
				if (failures === 0) return root.commit(...call);
				failures -= 1;
				return Promise.reject(new Error("the commit was refused"));
			},
		};
		const reported: unknown[] = [];
		const writer = createNoteWriter(failing, (error) => reported.push(error));
		writer.write(noteOf("lost"));
		writer.write(noteOf("kept"));
		await writer.written();
		expect(reported).toStrictEqual([new Error("the commit was refused")]);
		expect(await storedNotes(root, unreported)).toStrictEqual([noteOf("kept")]);
		await harness.close(context);
	});

	test("after stop no note is written: neither one that waits for the write before it, nor a new one", async () => {
		const { harness, root } = await openRoot();
		const started = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		const slow: NoteConversation = {
			id: root.id,
			entries: (...call) => root.entries(...call),
			commit: async (...call) => {
				started.resolve(undefined);
				await release.promise;
				return root.commit(...call);
			},
		};
		const writer = createNoteWriter(slow, unreported);
		writer.write(noteOf("in flight"));
		writer.write(noteOf("waits"));
		await started.promise;
		writer.stop();
		writer.write(noteOf("new"));
		release.resolve(undefined);
		await writer.written();
		expect(await storedNotes(root, unreported)).toStrictEqual([noteOf("in flight")]);
		await harness.close(context);
	});
});
