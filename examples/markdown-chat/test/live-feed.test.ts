import type { LiveMessage } from "@petrus/net-view-model";
import { describe, expect, test } from "vitest";
import { createLiveFeed } from "../src/live-feed.ts";
import { framesOf, snapshotOf } from "./live-messages.ts";

describe("createLiveFeed", () => {
	test("a display that connects before the host has its net instance learns that the host is starting, and gets the snapshot when the follower comes", () => {
		const feed = createLiveFeed({ now: () => 7 });
		const got: LiveMessage[] = [];
		expect(feed.opening()).toStrictEqual([
			{ type: "failed", message: "The host has not opened its net instance yet." },
		]);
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
