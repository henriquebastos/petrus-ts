import type { LiveMessage, ViewNote } from "@petrus/net-view-model";
import { describe, expect, test } from "vitest";
import { createLiveFeed } from "../src/live-feed.ts";
import { framesOf, recordingOf, snapshotOf, viewOf } from "./live-messages.ts";

/** A note as an earlier run of the host stored it. */
function storedNote(text: string, position: number, at: number): ViewNote {
	return { position, at, source: "host", text };
}

function messagesOf(notes: readonly ViewNote[]): readonly LiveMessage[] {
	return notes.map((note, seq) => ({ type: "note", seq, note }));
}

/** The notes that a display holds after the messages. */
function notesAfter(messages: readonly LiveMessage[]): readonly ViewNote[] {
	const view = viewOf(messages);
	return view === null || view === "resync" ? [] : view.notes;
}

/** The notes of a run before: two that it stored, and `closed`, which it wrote after its Harness began to close. */
const before = [storedNote("chat", 0, 1), storedNote("block 1 written", 9, 2)];
const closed = storedNote("closed", 12, 3);

describe("createLiveFeed", () => {
	test("a display that connects before the host has its net instance learns that the host is starting, and gets the snapshot when the follower comes", () => {
		const feed = createLiveFeed({ now: () => 7 });
		const got: LiveMessage[] = [];
		expect(feed.opening()).toStrictEqual([{ type: "starting" }]);
		feed.listen((message) => got.push(message));
		feed.setSnapshot(() => snapshotOf(2));
		expect(got).toStrictEqual([snapshotOf(2)]);
		expect(feed.opening()).toStrictEqual([snapshotOf(2)]);
	});

	test("a note counts from 0, carries the time and the number of frames at its time, and comes again to each display that connects", () => {
		let time = 10;
		const feed = createLiveFeed({ now: () => time++ });
		const got: LiveMessage[] = [];
		feed.listen((message) => got.push(message));
		feed.note("chat");
		feed.setSnapshot(() => snapshotOf(2));
		feed.note("block 1 written");
		feed.emit(framesOf(2, 4));
		feed.note("closed");
		const notes: LiveMessage[] = [
			{ type: "note", seq: 0, note: { position: 0, at: 10, source: "host", text: "chat" } },
			{ type: "note", seq: 1, note: { position: 3, at: 11, source: "host", text: "block 1 written" } },
			{ type: "note", seq: 2, note: { position: 5, at: 12, source: "host", text: "closed" } },
		];
		expect(got).toStrictEqual([notes[0], snapshotOf(2), notes[1], framesOf(2, 4), notes[2]]);
		expect(feed.opening()).toStrictEqual([snapshotOf(2), ...notes]);
	});

	test("the notes that earlier runs stored come before those of this run, and seq counts from 0 over all of them", () => {
		let time = 10;
		const feed = createLiveFeed({ now: () => time++ });
		feed.note("view");
		feed.restoreNotes(before, () => undefined);
		feed.note("chat");
		const own = [storedNote("view", 0, 10), storedNote("chat", 0, 11)];
		expect(feed.opening()).toStrictEqual([{ type: "starting" }, ...messagesOf([...before, ...own])]);
	});

	test("a display connected before the stored notes were read gets them all from seq 0, and holds each line once", () => {
		let time = 10;
		const feed = createLiveFeed({ now: () => time++ });
		feed.note("view");
		feed.note("chat");
		const got = [...feed.opening()];
		feed.listen((message) => got.push(message));
		feed.restoreNotes(before, () => undefined);
		feed.note("block 2 written");
		const all = [
			...before,
			storedNote("view", 0, 10),
			storedNote("chat", 0, 11),
			storedNote("block 2 written", 0, 12),
		];
		expect(got.slice(3)).toStrictEqual(messagesOf(all));
		expect(notesAfter(got)).toStrictEqual(all);
		expect(feed.opening()).toStrictEqual([{ type: "starting" }, ...messagesOf(all)]);
	});

	test.each([
		["before", true],
		["after", false],
	])(
		"a tab that holds the lines of the run before holds each line once when it connects again %s the read",
		(_case, connectsFirst) => {
			let time = 10;
			const feed = createLiveFeed({ now: () => time++ });
			// What the tab got from the feed of the run before.
			const got = [...messagesOf([...before, closed])];
			feed.note("view");
			const connect = (): void => {
				got.push(...feed.opening());
				feed.listen((message) => got.push(message));
			};
			const read = (): void => {
				feed.restoreNotes(before, () => undefined);
			};
			for (const step of connectsFirst ? [connect, read] : [read, connect]) step();
			expect(notesAfter(got)).toStrictEqual([...before, storedNote("view", 0, 10)]);
		},
	);

	test("the store gets each note of this run in the order of the lines, first those from before the read, and no stored note", () => {
		let time = 10;
		const feed = createLiveFeed({ now: () => time++ });
		const kept: ViewNote[] = [];
		feed.note("view");
		feed.note("chat");
		feed.restoreNotes(before, (note) => kept.push(note));
		expect(kept).toStrictEqual([storedNote("view", 0, 10), storedNote("chat", 0, 11)]);
		feed.setSnapshot(() => snapshotOf(2));
		feed.note("block 2 written");
		expect(kept.at(-1)).toStrictEqual(storedNote("block 2 written", 3, 12));
		expect(kept).toHaveLength(3);
	});

	test("a display that stopped listening gets no more messages", () => {
		const feed = createLiveFeed({ now: () => 0 });
		const got: LiveMessage[] = [];
		const stop = feed.listen((message) => got.push(message));
		feed.note("chat");
		stop();
		feed.note("closed");
		expect(got).toHaveLength(1);
	});
});

test("a sliding window keeps notes anchored to different revisions at the same position", () => {
	const feed = createLiveFeed({ now: () => 0 });
	const notes: ViewNote[] = [];
	feed.restoreNotes([], (note) => notes.push(note));
	for (const seq of [2006, 2018]) {
		const recording = recordingOf(1);
		const frames = recording.frames.map((frame) => ({ ...frame, seq: frame.kind === "initial" ? seq - 4 : seq }));
		feed.emit({ type: "recording", instance: "state", recording: { ...recording, frames } });
		feed.note("saved");
	}
	expect(notes).toMatchObject([
		{ position: 2, revisionSeq: 2006 },
		{ position: 2, revisionSeq: 2018 },
	]);
});
