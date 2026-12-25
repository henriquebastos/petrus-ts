// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { LiveMessage } from "@petrus/net-view-model";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { LiveSource } from "../viewer/app.tsx";
import { App } from "../viewer/app.tsx";
import { framesOf, recordingOf, snapshotOf } from "./live-messages.ts";

let originalScrollDescriptor: PropertyDescriptor | undefined;
let originalResizeObserver: typeof globalThis.ResizeObserver;

beforeAll(() => {
	// jsdom has no layout. A browser checks the measured nodes, arcs and viewport controls.
	originalScrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
	originalResizeObserver = globalThis.ResizeObserver;
	Element.prototype.scrollIntoView = (): undefined => undefined;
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
afterAll(() => {
	if (originalScrollDescriptor !== undefined) {
		Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollDescriptor);
	} else {
		Reflect.deleteProperty(Element.prototype, "scrollIntoView");
	}
	globalThis.ResizeObserver = originalResizeObserver;
});
afterEach(cleanup);

/** No test here plays a recording, so no tick ever comes. */
const noTimer = (): (() => void) => () => undefined;

/** A clock that the tests can read, in the place of the browser's time of day. */
const clock = (at: number): string => `at ${String(at)}`;

function app(open: LiveSource): ReactElement {
	return <App open={open} timer={noTimer} clock={clock} />;
}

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

/** The viewer's chip: `LIVE`, `BEHIND n` or `OFFLINE`. */
function chip(): string | null | undefined {
	return document.querySelector(".chip")?.textContent;
}

/** The viewer's position, as `cursor / last`; `undefined` while no viewer is shown. */
function position(): string | undefined {
	return document.querySelector(".transport output")?.textContent;
}

/** The lines of the viewer's LOG tab. */
function logLines(): readonly (string | null)[] {
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	const list = screen.queryByRole("list", { name: "Host log" });
	return list === null
		? []
		: within(list)
				.getAllByRole("listitem")
				.map((line) => line.textContent);
}

test("shows the net of the snapshot, follows the frames that come, and lists the lines of the host's log with the times of the given clock", async () => {
	const source = fakeSource();
	render(app(source.open));
	expect(screen.getByRole("heading", { name: "Connecting to the host…" })).toBeDefined();
	source.send(snapshotOf(1));
	expect(await screen.findByRole("heading", { name: "chat.md" })).toBeDefined();
	expect([chip(), position()]).toStrictEqual(["LIVE", "1 / 1"]);
	source.send(framesOf(1, 3));
	expect([chip(), position()]).toStrictEqual(["LIVE", "3 / 3"]);
	expect(document.querySelector('.card[aria-current="step"] .card-time')?.textContent).toBe("at 3");
	source.send({ type: "note", seq: 0, note: { position: 4, at: 7, source: "host", text: "block 1 written" } });
	source.send({ type: "note", seq: 0, note: { position: 4, at: 7, source: "host", text: "block 1 written" } });
	expect(logLines()).toStrictEqual(["hostat 7 · f3block 1 written"]);
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
	expect(source.counts()).toStrictEqual({ opened: 1, closed: 0 });
});

test("frames that do not follow the frames it holds make it open the feed again, and the next snapshot replaces the net", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.send(snapshotOf(1));
	await screen.findByRole("heading", { name: "chat.md" });
	source.send(framesOf(3, 4));
	expect(source.counts()).toStrictEqual({ opened: 2, closed: 1 });
	expect(position()).toBe("1 / 1");
	source.send(snapshotOf(4));
	expect([chip(), position()]).toStrictEqual(["LIVE", "4 / 4"]);
});

test("a failure of the feed replaces the net with its message, and the next snapshot shows the net again", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.send({ type: "failed", message: "the storage is away" });
	expect(screen.getByRole("alert").textContent).toBe("the storage is away");
	source.send(snapshotOf(1));
	expect(await screen.findByRole("heading", { name: "chat.md" })).toBeDefined();
	source.send({ type: "failed", message: "Replay differs from the committed marking" });
	expect(screen.getByRole("alert").textContent).toBe("Replay differs from the committed marking");
	expect(position()).toBeUndefined();
	source.send(snapshotOf(2));
	expect(position()).toBe("2 / 2");
	expect(screen.queryByRole("alert")).toBeNull();
});

test("a host that is starting is a wait and no failure, and a starting after a restart keeps the net and the reader's place", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.send({ type: "starting" });
	expect(screen.getByRole("heading", { name: "The host is starting…" })).toBeDefined();
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
	source.send(snapshotOf(3));
	await screen.findByRole("heading", { name: "chat.md" });
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	expect(position()).toBe("2 / 3");
	// The host started again: its new feed has no net instance yet, and then the recording of the same one.
	source.send({ type: "starting" });
	expect(position()).toBe("2 / 3");
	expect(screen.queryByRole("alert")).toBeNull();
	source.send(snapshotOf(4));
	expect(position()).toBe("2 / 4");
});

test("a page that keeps its net while the host starts again says OFFLINE, not LIVE, until the recording comes", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.send(snapshotOf(3));
	await screen.findByRole("heading", { name: "chat.md" });
	expect([chip(), position()]).toStrictEqual(["LIVE", "3 / 3"]);
	source.send({ type: "starting" });
	expect([chip(), position()]).toStrictEqual(["OFFLINE", "3 / 3"]);
	// The connection is not lost, so there is nothing to connect again.
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
	source.send(snapshotOf(4));
	expect([chip(), position()]).toStrictEqual(["LIVE", "4 / 4"]);
});

test("a text that is no live message is shown as a failure, not as a net", () => {
	const source = fakeSource();
	render(app(source.open));
	source.send("{");
	expect(screen.getByRole("alert").textContent).toContain("SyntaxError");
	source.send(
		JSON.stringify({ type: "recording", instance: "state@1", recording: { ...recordingOf(1), frames: [] } }),
	);
	expect(screen.getByRole("alert").textContent).toContain("The live message has an invalid format");
});

test("a lost connection shows that the host does not answer, and Reconnect opens the feed again", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.fail();
	expect(screen.getByRole("heading", { name: "The host does not answer" })).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(source.counts()).toStrictEqual({ opened: 2, closed: 1 });
	expect(screen.getByRole("heading", { name: "Connecting to the host…" })).toBeDefined();
	source.send(snapshotOf(2));
	await screen.findByRole("heading", { name: "chat.md" });
	source.fail();
	// The viewer keeps the net that it has, and its chip says that the feed is gone.
	expect([chip(), position()]).toStrictEqual(["OFFLINE", "2 / 2"]);
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(source.counts()).toStrictEqual({ opened: 3, closed: 2 });
	// Until a message comes the frames are not live, and a second Reconnect has nothing to do.
	expect(chip()).toBe("OFFLINE");
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
	source.send(snapshotOf(3));
	expect([chip(), position()]).toStrictEqual(["LIVE", "3 / 3"]);
	expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
});

test("a snapshot of the same instance keeps the reader's place, and one of another instance mounts a new viewer without the old log", async () => {
	const source = fakeSource();
	render(app(source.open));
	source.send(snapshotOf(3));
	await screen.findByRole("heading", { name: "chat.md" });
	source.send({ type: "note", seq: 0, note: { position: 4, at: 1, source: "host", text: "block 1 written" } });
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	expect([chip(), position()]).toStrictEqual(["BEHIND 1", "2 / 3"]);
	source.send(snapshotOf(4));
	expect([chip(), position()]).toStrictEqual(["BEHIND 2", "2 / 4"]);
	expect(logLines()).toHaveLength(1);
	source.send(snapshotOf(4, "state@2"));
	// The net is away while the new one is laid out. The new viewer follows the last frame, as every new one does.
	expect(screen.getByRole("heading", { name: "Laying out the net…" })).toBeDefined();
	await screen.findByRole("heading", { name: "chat.md" });
	expect([chip(), position()]).toStrictEqual(["LIVE", "4 / 4"]);
	expect(logLines()).toStrictEqual([]);
	expect(screen.getByText("The host supplied no log lines.")).toBeDefined();
});
