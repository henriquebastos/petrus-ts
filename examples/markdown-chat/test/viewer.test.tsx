// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { LiveMessage } from "@petrus/net-view-model";
import { afterEach, beforeAll, expect, test } from "vitest";
import type { LiveSource } from "../viewer/app.tsx";
import { App } from "../viewer/app.tsx";
import { framesOf, recordingOf, snapshotOf } from "./live-messages.ts";

beforeAll(() => {
	// jsdom has no layout. A browser checks the measured nodes, arcs and viewport controls.
	globalThis.ResizeObserver = class {
		observe(): undefined {
			return undefined;
		}
		unobserve(): undefined {
			return undefined;
		}
		disconnect(): undefined {
			return undefined;
		}
	};
});
afterEach(cleanup);

/** No test here plays a recording, so no tick ever comes. */
const noTimer = (): (() => void) => () => undefined;

/** The feed of a host, in the hands of a test. */
function fakeSource(): {
	readonly open: LiveSource;
	/** Sends a message, or any text, to the page over the feed that is open now. */
	readonly send: (message: LiveMessage | string) => void;
	/** The connection is lost. */
	readonly fail: () => void;
	/** How many times the page opened the feed, and how many of those it closed. */
	readonly counts: () => { readonly opened: number; readonly closed: number };
} {
	let listener: Parameters<LiveSource>[0] | undefined;
	let opened = 0;
	let closed = 0;
	return {
		open: (next) => {
			listener = next;
			opened += 1;
			return () => {
				closed += 1;
			};
		},
		send: (message) => {
			act(() => {
				listener?.message(typeof message === "string" ? message : JSON.stringify(message));
			});
		},
		fail: () => {
			act(() => {
				listener?.error();
			});
		},
		counts: () => ({ opened, closed }),
	};
}

function connection(): string | null {
	return screen.getByRole("status", { name: "Connection" }).textContent;
}

function positions(): number {
	return within(screen.getByLabelText<HTMLSelectElement>("Replay position")).getAllByRole("option").length;
}

test("shows the net of the snapshot, follows the frames that come, and lists the lines of the host's log", async () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	expect(screen.getByRole("heading", { name: "Connecting to the host…" })).toBeDefined();
	source.send(snapshotOf(1));
	expect(await screen.findByRole("heading", { name: "chat.md" })).toBeDefined();
	expect(connection()).toBe("Live");
	expect(positions()).toBe(2);
	source.send(framesOf(1, 3));
	expect(positions()).toBe(4);
	source.send({ type: "note", seq: 0, note: { position: 4, at: 1, source: "host", text: "block 1 written" } });
	source.send({ type: "note", seq: 0, note: { position: 4, at: 1, source: "host", text: "block 1 written" } });
	const log = within(screen.getByRole("complementary", { name: "Host log" })).getAllByRole("listitem");
	expect(log.map((line) => line.textContent)).toStrictEqual(["4 block 1 written"]);
	expect(source.counts()).toStrictEqual({ opened: 1, closed: 0 });
});

test("frames that do not follow the frames it holds make it open the feed again, and the next snapshot replaces the net", async () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	source.send(snapshotOf(1));
	await screen.findByRole("heading", { name: "chat.md" });
	source.send(framesOf(3, 4));
	expect(source.counts()).toStrictEqual({ opened: 2, closed: 1 });
	expect(positions()).toBe(2);
	source.send(snapshotOf(4));
	expect(positions()).toBe(5);
	expect(connection()).toBe("Live");
});

test("a failure of the feed replaces the net with its message, and the next snapshot shows the net again", async () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	source.send({ type: "failed", message: "The host has not opened its net instance yet." });
	expect(screen.getByRole("alert").textContent).toBe("The host has not opened its net instance yet.");
	source.send(snapshotOf(1));
	expect(await screen.findByRole("heading", { name: "chat.md" })).toBeDefined();
	source.send({ type: "failed", message: "Replay differs from the committed marking" });
	expect(screen.getByRole("alert").textContent).toBe("Replay differs from the committed marking");
	expect(screen.queryByLabelText("Replay position")).toBeNull();
	source.send(snapshotOf(2));
	expect(positions()).toBe(3);
	expect(screen.queryByRole("alert")).toBeNull();
});

test("a text that is no live message is shown as a failure, not as a net", () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	source.send("{");
	expect(screen.getByRole("alert").textContent).toContain("SyntaxError");
	source.send(
		JSON.stringify({ type: "recording", instance: "state@1", recording: { ...recordingOf(1), frames: [] } }),
	);
	expect(screen.getByRole("alert").textContent).toContain("The live message has an invalid format");
});

test("a lost connection shows that the host does not answer, and Reconnect opens the feed again", async () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	source.fail();
	expect(screen.getByRole("heading", { name: "The host does not answer" })).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(source.counts()).toStrictEqual({ opened: 2, closed: 1 });
	expect(screen.getByRole("heading", { name: "Connecting to the host…" })).toBeDefined();
	source.send(snapshotOf(2));
	await screen.findByRole("heading", { name: "chat.md" });
	source.fail();
	expect(connection()).toBe("Offline");
	expect(positions()).toBe(3);
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(source.counts()).toStrictEqual({ opened: 3, closed: 2 });
	source.send(snapshotOf(3));
	expect(connection()).toBe("Live");
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
	expect(positions()).toBe(4);
});

test("a snapshot of another instance lays the net out again, mounts a new viewer, and drops the log of the old one", async () => {
	const source = fakeSource();
	render(<App open={source.open} timer={noTimer} />);
	source.send(snapshotOf(3));
	await screen.findByRole("heading", { name: "chat.md" });
	source.send({ type: "note", seq: 0, note: { position: 4, at: 1, source: "host", text: "block 1 written" } });
	fireEvent.click(screen.getByRole("button", { name: "Final frame" }));
	expect(connection()).toBe("Live");
	expect(screen.getByLabelText<HTMLSelectElement>("Replay position").value).toBe("3");
	source.send(snapshotOf(3, "state@2"));
	// The net is away while the new one is laid out, and the new viewer starts at its own first position.
	expect(screen.getByRole("heading", { name: "Laying out the net…" })).toBeDefined();
	await screen.findByRole("heading", { name: "chat.md" });
	expect(screen.getByLabelText<HTMLSelectElement>("Replay position").value).toBe("1");
	expect(within(screen.getByRole("complementary", { name: "Host log" })).queryAllByRole("listitem")).toHaveLength(0);
});
