import { describe, expect, test } from "vitest";
import { openView } from "../src/served-view.ts";
import type { AppFiles } from "../src/view-server.ts";
import { openEvents } from "./live-messages.ts";
import { until } from "./waiting.ts";

const app: AppFiles = new Map([["/index.html", { type: "text/html; charset=utf-8", body: Buffer.from("app") }]]);

describe("openView", () => {
	test("a missing first revision at observe is reported and followed by nothing, and a display still learns that the host is starting", async () => {
		const reported: unknown[] = [];
		const view = await openView({
			port: 0,
			app,
			file: "notes/chat.md",
			statePath: "notes/.chat.md.petrus.sqlite",
			clock: { now: () => 0 },
			report: (error) => reported.push(error),
		});
		let subscriptions = 0;
		await view.observe({
			net: { places: [], transitions: [] },
			read: () => Promise.reject(new Error("unexpected read")),
			readSince: () => Promise.resolve([]),
			subscribe: () => {
				subscriptions += 1;
				return () => undefined;
			},
		});
		const events = await openEvents(`${view.url}events`);
		try {
			await until(() => events.messages().length > 0, "the snapshot");
			expect(events.messages()).toStrictEqual([{ type: "starting" }]);
			expect(reported).toStrictEqual([new Error("Missing the initial revision of the chat")]);
			expect(subscriptions).toBe(0);
		} finally {
			events.close();
			await view.close();
		}
	});
});
