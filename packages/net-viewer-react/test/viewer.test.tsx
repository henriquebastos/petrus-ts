// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { NetLayout, Recording, ViewCompletedFiring, ViewFrame, ViewNote } from "@petrus/net-view-model";
import { Viewer } from "../src/index.ts";
import { installLayoutFakes, layout, manualTimer, recordingOf, testedArcs } from "./fixture.ts";

let scrolled: Element[] = [];
let restoreLayout: (() => void) | undefined;
beforeAll(() => {
	const fakes = installLayoutFakes();
	scrolled = fakes.scrolled;
	restoreLayout = fakes.restore;
});
afterAll(() => {
	restoreLayout?.();
});
afterEach(() => {
	cleanup();
	document.documentElement.removeAttribute("data-theme");
});

const idle = manualTimer().timer;

function viewer(count: number, feed?: "live" | "offline", notes?: readonly ViewNote[]): ReactElement {
	return (
		<Viewer recording={recordingOf(count)} layout={layout} timer={idle} feed={feed} clock={undefined} notes={notes} />
	);
}

function position(): string | undefined {
	return document.querySelector(".transport output")?.textContent;
}

function sentence(): string | undefined {
	return document.querySelector(".statusbar [role=status]")?.textContent;
}

function press(key: string, target: Element = document.body): void {
	fireEvent.keyDown(target, { key });
}

function node(id: string): Element {
	const found = document.querySelector(`[data-id="${id}"] .petri-node`);
	if (found === null) throw new Error(`The node ${id} was not rendered`);
	return found;
}

function tip(id: string): string | undefined {
	return node(id).querySelector('[role="tooltip"]')?.textContent;
}

function count(id: string): string | undefined {
	return node(id).querySelector(".token-count")?.textContent;
}

test("a live viewer follows the last frame as frames arrive, until the reader steps back", () => {
	const { rerender } = render(viewer(3, "live"));
	expect(position()).toBe("2 / 2");
	expect(screen.getByText("LIVE")).toBeDefined();
	expect(screen.queryByRole("button", { name: "Go live" })).toBeNull();
	rerender(viewer(4, "live"));
	expect(position()).toBe("3 / 3");
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	expect(position()).toBe("2 / 3");
	expect(screen.getByText("BEHIND 1")).toBeDefined();
	rerender(viewer(5, "live"));
	expect(position()).toBe("2 / 4");
	expect(screen.getByText("BEHIND 2")).toBeDefined();
	rerender(viewer(5, "offline"));
	expect(screen.getByText("OFFLINE")).toBeDefined();
	expect(position()).toBe("2 / 4");
});

test("Go live and a step to the last frame both follow again", () => {
	const { rerender } = render(viewer(3, "live"));
	fireEvent.click(screen.getByRole("button", { name: "First frame" }));
	expect(screen.getByText("BEHIND 2")).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Go live" }));
	expect(screen.getByText("LIVE")).toBeDefined();
	expect(screen.queryByRole("button", { name: "Go live" })).toBeNull();
	rerender(viewer(4, "live"));
	expect(position()).toBe("3 / 3");
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	fireEvent.click(screen.getByRole("button", { name: "Next frame" }));
	rerender(viewer(5, "live"));
	expect(position()).toBe("4 / 4");
	expect(screen.getByText("LIVE")).toBeDefined();
});

test("a host that withdraws live leaves the reader at the frame shown, and nothing plays", () => {
	const clock = manualTimer();
	const page = (count: number, feed?: "live"): ReactElement => (
		<Viewer recording={recordingOf(count)} layout={layout} timer={clock.timer} feed={feed} clock={undefined} />
	);
	const { rerender } = render(page(2, "live"));
	rerender(page(5, "live"));
	expect(position()).toBe("4 / 4");
	// The bar is mounted anew for each travel, which is what plays its flash again.
	const bar = node("transition:produce").querySelector('[data-flash="true"]');
	expect(bar).not.toBeNull();
	rerender(page(5));
	expect(screen.getByText("RECORDED")).toBeDefined();
	expect(position()).toBe("4 / 4");
	expect(clock.intervals()).toStrictEqual([]);
	expect(node("transition:produce").querySelector('[data-flash="true"]')).toBe(bar);
	// A reader who was behind stays behind, at the same frame.
	cleanup();
	const behind = render(page(5, "live"));
	press("[");
	behind.rerender(page(5));
	expect(position()).toBe("3 / 4");
});

test("a recorded viewer starts at the first ingress, does not follow, and offers no Go live", () => {
	const { rerender } = render(viewer(3));
	expect(screen.getByText("RECORDED")).toBeDefined();
	expect(position()).toBe("1 / 2");
	fireEvent.click(screen.getByRole("button", { name: "Final frame" }));
	rerender(viewer(5));
	expect(position()).toBe("2 / 4");
	expect(screen.queryByRole("button", { name: "Go live" })).toBeNull();
	press("l");
	expect(position()).toBe("2 / 4");
});

test("a recording opens at its first ingress, wherever it is, and at frame 0 without one", () => {
	const { frames } = recordingOf(5);
	// The frames of the fixture by index: 0 is initial, 1 and 4 are ingresses, 2 and 3 are occurrences.
	const opensAt = (indexes: readonly number[], feed?: "live"): string | undefined => {
		const recording = { ...recordingOf(0), frames: indexes.flatMap((index) => frames[index] ?? []) };
		render(<Viewer recording={recording} layout={layout} timer={idle} feed={feed} clock={undefined} />);
		const shown = position();
		cleanup();
		return shown;
	};
	expect(opensAt([0, 1, 2, 3, 4])).toBe("1 / 4");
	expect(opensAt([0, 2, 3, 1, 4])).toBe("3 / 4");
	expect(opensAt([1, 2])).toBe("0 / 1");
	expect(opensAt([0, 2, 3])).toBe("0 / 2");
	expect(opensAt([0])).toBe("0 / 0");
	expect(opensAt([0, 2, 1, 3], "live")).toBe("3 / 3");
});

test("frames that arrive under a following reader flash the last occurrence that arrived, and a jump does not", () => {
	const { rerender } = render(viewer(2, "live"));
	expect(node("transition:produce").querySelector('[data-flash="true"]')).toBeNull();
	rerender(viewer(5, "live"));
	expect(position()).toBe("4 / 4");
	expect(node("transition:produce").querySelector('[data-flash="true"]')).not.toBeNull();
	expect(node("transition:idle").querySelector('[data-flash="true"]')).toBeNull();
	expect(node("transition:produce").getAttribute("data-active")).toBe("false");
	fireEvent.click(screen.getByRole("button", { name: "First frame" }));
	fireEvent.click(screen.getByRole("button", { name: "Go live" }));
	expect(node("transition:produce").querySelector('[data-flash="true"]')).toBeNull();
	press("{");
	press("]");
	press("]");
	expect(node("transition:produce").querySelector('[data-flash="true"]')).not.toBeNull();
	expect(node("transition:produce").getAttribute("data-active")).toBe("true");
});

test("the keys step, jump, play and go live, and a focused form control keeps its keys", () => {
	const clock = manualTimer();
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={clock.timer}
			feed="live"
			clock={undefined}
			toolbar={<select aria-label="Host choice" />}
		/>,
	);
	press("[");
	expect(position()).toBe("3 / 4");
	press("{");
	expect(position()).toBe("0 / 4");
	press("[");
	expect(position()).toBe("0 / 4");
	press("]");
	expect(position()).toBe("1 / 4");
	press("]", screen.getByLabelText("Host choice"));
	fireEvent.keyDown(document.body, { key: "]", ctrlKey: true });
	fireEvent.keyDown(document.body, { key: "]", metaKey: true });
	press("x");
	expect(position()).toBe("1 / 4");
	press(" ", screen.getByRole("button", { name: "Next frame" }));
	expect(clock.intervals()).toStrictEqual([]);
	press(" ");
	expect(clock.intervals()).toStrictEqual([650]);
	expect(screen.getByRole("button", { name: "Pause" })).toBeDefined();
	press(" ");
	expect(clock.intervals()).toStrictEqual([]);
	press("l");
	expect(position()).toBe("4 / 4");
	expect(screen.getByText("LIVE")).toBeDefined();
	press("[");
	press("}");
	expect(screen.getByText("LIVE")).toBeDefined();
	press("]");
	expect(position()).toBe("4 / 4");
});

test("a bracket key acts with Alt, and with Ctrl and Alt; Meta, Ctrl alone, and Alt with another key do not act", () => {
	// With a feed, so that `l` is a key of the viewer.
	render(viewer(5, "live"));
	const modifiers = ["", "alt", "ctrl+alt", "ctrl", "meta", "meta+alt", "meta+ctrl", "meta+ctrl+alt"];
	// `fireEvent` gives false for an event whose default action a listener prevented, as the viewer does for its keys.
	const taken = (key: string): readonly string[] =>
		modifiers.filter(
			(held) =>
				!fireEvent.keyDown(document.body, {
					key,
					altKey: held.includes("alt"),
					ctrlKey: held.includes("ctrl"),
					metaKey: held.includes("meta"),
				}),
		);
	for (const bracket of ["[", "]", "{", "}"])
		expect([bracket, taken(bracket)]).toStrictEqual([bracket, ["", "alt", "ctrl+alt"]]);
	for (const other of [" ", "l"]) expect([other, taken(other)]).toStrictEqual([other, [""]]);
	press("{");
	fireEvent.keyDown(document.body, { key: "]", altKey: true });
	fireEvent.keyDown(document.body, { key: "]", altKey: true, ctrlKey: true });
	expect(position()).toBe("2 / 4");
});

test("l is left to the browser on a recording, and is the viewer's key while a host passes a feed", () => {
	// `fireEvent` gives true for an event that no listener prevented, and false for one that the viewer took.
	const taken = (key: string): boolean => !fireEvent.keyDown(document.body, { key });
	const { rerender } = render(viewer(5));
	expect([taken("l"), taken("]"), position()]).toStrictEqual([false, true, "2 / 4"]);
	for (const feed of ["live", "offline"] as const) {
		rerender(viewer(5, feed));
		// A reader who follows has nowhere to go, and the key is still the viewer's.
		expect([feed, taken("}"), taken("l"), position()]).toStrictEqual([feed, true, true, "4 / 4"]);
		press("[");
		expect([feed, taken("l"), position()]).toStrictEqual([feed, true, "4 / 4"]);
	}
	rerender(viewer(5));
	expect([taken("l"), taken("]")]).toStrictEqual([false, true]);
});

test("a focused text field or text area keeps its keys, Space too", () => {
	const clock = manualTimer();
	const fields = (
		<>
			<input aria-label="Host text" />
			<textarea aria-label="Host note" />
		</>
	);
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={clock.timer}
			feed={undefined}
			clock={undefined}
			toolbar={fields}
		/>,
	);
	for (const field of [screen.getByLabelText("Host text"), screen.getByLabelText("Host note")]) {
		press("]", field);
		press("}", field);
		press(" ", field);
		expect([position(), clock.intervals()]).toStrictEqual(["1 / 4", []]);
	}
	press("]");
	expect(position()).toBe("2 / 4");
});

test("a focused summary keeps Space, and a disabled button does not", () => {
	const clock = manualTimer();
	render(<Viewer recording={recordingOf(5)} layout={layout} timer={clock.timer} feed={undefined} clock={undefined} />);
	press("}");
	const summary = screen.getByRole("group", { name: "Added tokens" }).querySelector("summary");
	// Space opens and closes the fold of a long token value. `fireEvent` gives true for an event that no listener
	// prevented, so the browser still does that.
	expect(fireEvent.keyDown(summary ?? document.body, { key: " " })).toBe(true);
	expect(clock.intervals()).toStrictEqual([]);
	press("{");
	const first = screen.getByRole("button", { name: "First frame" });
	expect(first).toHaveProperty("disabled", true);
	// Space presses no disabled button, so it plays.
	press(" ", first);
	expect(clock.intervals()).toStrictEqual([650]);
});

test("a viewer takes the keys of the page only while it is mounted", () => {
	const { unmount } = render(viewer(5));
	// `fireEvent` gives false for an event whose default action a listener prevented, as the viewer does for its keys.
	expect(fireEvent.keyDown(document.body, { key: "]" })).toBe(false);
	expect(position()).toBe("2 / 4");
	unmount();
	expect(fireEvent.keyDown(document.body, { key: "]" })).toBe(true);
	expect(fireEvent.keyDown(document.body, { key: " " })).toBe(true);
});

test("frames that arrive while the reader is behind do not replay the travel of the reader's last step", () => {
	const { rerender } = render(viewer(4, "live"));
	press("{");
	press("]");
	press("]");
	expect(position()).toBe("2 / 3");
	// The bar is mounted anew for each travel, which is what plays its flash again.
	const bar = node("transition:produce").querySelector('[data-flash="true"]');
	expect(bar).not.toBeNull();
	rerender(viewer(5, "live"));
	expect(position()).toBe("2 / 4");
	expect(screen.getByText("BEHIND 2")).toBeDefined();
	expect(node("transition:produce").querySelector('[data-flash="true"]')).toBe(bar);
});

test("play steps forward on the injected timer and stops at the last frame", () => {
	const clock = manualTimer();
	render(<Viewer recording={recordingOf(4)} layout={layout} timer={clock.timer} feed={undefined} clock={undefined} />);
	fireEvent.click(screen.getByRole("button", { name: "Play" }));
	expect(clock.intervals()).toStrictEqual([650]);
	act(clock.tick);
	expect(position()).toBe("2 / 3");
	expect(node("transition:produce").querySelector('[data-flash="true"]')).not.toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Pause" }));
	expect(clock.intervals()).toStrictEqual([]);
	act(clock.tick);
	expect(position()).toBe("2 / 3");
	fireEvent.click(screen.getByRole("button", { name: "Play" }));
	act(clock.tick);
	expect(position()).toBe("3 / 3");
	expect(clock.intervals()).toStrictEqual([]);
	expect(screen.getByRole("button", { name: "Play" })).toHaveProperty("disabled", true);
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	expect(screen.getByRole("button", { name: "Play" })).toHaveProperty("disabled", false);
	expect(clock.intervals()).toStrictEqual([]);
});

test("a click on a history card or a tape tick moves the cursor, and the rail keeps the cursor's card in view", () => {
	render(viewer(5));
	const cards = within(screen.getByRole("list", { name: "Run history" })).getAllByRole("button");
	expect(cards.map((card) => card.getAttribute("aria-current"))).toStrictEqual([null, "step", null, null, null]);
	expect(cards[3]?.textContent).toBe("f3produce → donet2completeorders −1free −1busy +1");
	expect(cards[1]?.textContent).toBe("f1initial-orderst0externalorders +5free +2enabledproduce");
	fireEvent.click(cards[3] ?? document.body);
	expect(position()).toBe("3 / 4");
	expect(cards.map((card) => card.getAttribute("aria-current"))).toStrictEqual([null, null, null, "step", null]);
	expect(scrolled.at(-1)).toBe(cards[3]);
	expect(node("transition:produce").querySelector('[data-flash="true"]')).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Go to frame 0: Empty instance" }));
	expect(position()).toBe("0 / 4");
	expect(scrolled.at(-1)).toBe(cards[0]);
	expect(sentence()).toBe("Empty instance");
});

test("a history card says that its marking change is derived, in a title and in its accessible name", () => {
	render(viewer(5));
	const history = within(screen.getByRole("list", { name: "Run history" }));
	const cards = history.getAllByRole("button");
	expect(cards.map((card) => card.querySelector(".card-change")?.getAttribute("title"))).toStrictEqual(
		cards.map(() => "Marking change (derived)"),
	);
	// The name of a card keeps the kind and the deltas that the card shows.
	const named = (name: RegExp): readonly Element[] => history.queryAllByRole("button", { name });
	expect(named(/Marking change \(derived\): reserve, orders −1, free −1, busy \+1/)).toStrictEqual([cards[2]]);
	expect(named(/Marking change \(derived\): complete, orders −1, free −1, busy \+1/)).toStrictEqual([cards[3]]);
	expect(named(/Marking change \(derived\): external, orders \+5, free \+2/)).toStrictEqual([cards[1]]);
	expect(named(/Marking change \(derived\): initial$/)).toStrictEqual([cards[0]]);
});

test("the page calls an entry of the runtime's log a frame, never a step or an event", () => {
	const notes: readonly ViewNote[] = [{ position: 1, at: 0, source: "host", text: "started" }];
	render(viewer(5, undefined, notes));
	press("]");
	const inspector = screen.getByRole("region", { name: "Frame inspector" });
	expect(inspector.querySelector("header")?.textContent).toBe("Frame 2 / 4");
	expect(within(inspector).getByRole("region", { name: "Enabled bindings at this frame" })).toBeDefined();
	expect(within(inspector).getByLabelText("Frame binding")).toBeDefined();
	const cards = within(screen.getByRole("list", { name: "Run history" })).getAllByRole("button");
	expect(cards.map((card) => card.querySelector(".card-header")?.firstElementChild?.textContent)).toStrictEqual([
		"f0",
		"f1",
		"f2",
		"f3",
		"f4",
	]);
	expect(screen.getByRole("button", { name: "Previous frame" }).getAttribute("title")).toBe("Previous frame ([)");
	expect(screen.getByRole("button", { name: "Next frame" }).getAttribute("title")).toBe("Next frame (])");
	const tape = screen.getByRole("navigation", { name: "Frame timeline" });
	expect(tape.querySelector(".tape-lane")?.textContent).toBe("frames");
	expect(within(tape).getByRole("button", { name: "Go to frame 2: produce" })).toBeDefined();
	expect(document.querySelector(".statusbar-note")?.textContent).toBe(
		"5 nodes · 3 arcs · frames show revisions, not elapsed time",
	);
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	expect(screen.getByRole("list", { name: "Host log" }).textContent).toBe("hostt0 · f0started");
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.change(screen.getByRole("combobox"), { target: { value: "transition:produce" } });
	expect(screen.getByText(/^Computed by Petrus TS at this frame\./)).toBeDefined();
	expect(screen.getByText(/Each frame shows one committed revision\./)).toBeDefined();
});

test("the node tab names the host's committed marking without final, which a live run does not have", () => {
	render(viewer(3, "live"));
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	expect(screen.getByRole("figure", { name: "Committed marking" }).querySelector("pre")?.textContent).toBe("{}");
});

test("a frame that arrives renders its own history card, and no card of an earlier frame again", () => {
	// A card writes the time of its frame at each render, so the host's clock counts the renders of the cards.
	const written: number[] = [];
	const clock = (at: number): string => {
		written.push(at);
		return `t${String(at)}`;
	};
	const live = (count: number): ReactElement => (
		<Viewer recording={recordingOf(count)} layout={layout} timer={idle} feed="live" clock={clock} />
	);
	const { rerender } = render(live(4));
	// At the first frame, which has no time, the cursor stays where it is when a frame arrives.
	press("{");
	expect(position()).toBe("0 / 3");
	written.length = 0;
	rerender(live(5));
	expect(position()).toBe("0 / 4");
	expect(written).toStrictEqual([3]);
});

test("the LOG tab dims a note written after a later frame than the cursor's, and not one written after the cursor's", () => {
	// `position` counts the frames that existed, so a line written after frame 1 has position 2 and belongs to frame 1.
	const notes: readonly ViewNote[] = [
		{ position: 0, at: 0, source: "host", text: "started" },
		{ position: 2, at: 0, source: "host", text: "five orders arrived" },
		{ position: 3, at: 1, source: "produce", text: "started o1" },
		{ position: 5, at: 3, source: "host", text: "a late order" },
	];
	const { rerender } = render(viewer(5, undefined, notes));
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	const lines = (): readonly string[] =>
		within(screen.getByRole("list", { name: "Host log" }))
			.getAllByRole("listitem")
			.map((line) => `${String(line.getAttribute("data-later"))} ${line.textContent}`);
	const later = (): readonly (string | undefined)[] => lines().map((line) => line.split(" ")[0]);
	expect(position()).toBe("1 / 4");
	expect(lines()).toStrictEqual([
		"false hostt0 · f0started",
		"false hostt0 · f1five orders arrived",
		"true producet1 · f2started o1",
		"true hostt3 · f4a late order",
	]);
	press("]");
	expect(later()).toStrictEqual(["false", "false", "false", "true"]);
	press("]");
	expect(later()).toStrictEqual(["false", "false", "false", "true"]);
	press("]");
	expect(later()).toStrictEqual(["false", "false", "false", "false"]);
	press("{");
	expect(later()).toStrictEqual(["false", "true", "true", "true"]);
	rerender(viewer(5));
	expect(screen.getByText("The host supplied no log lines.")).toBeDefined();
});

function source(id: string, transition: string, order: string): ViewCompletedFiring {
	return {
		id,
		transition,
		binding: { order },
		startedAt: 3,
		completedAt: 3,
		inputs: [],
		tests: [],
		variant: "done",
		value: null,
		outputs: [{ arcId: `${transition}:out`, place: "orders", tokens: [order] }],
	};
}

function batch(seq: number, completed: readonly ViewCompletedFiring[]): ReactElement {
	const marking = { orders: completed.flatMap(({ outputs }) => outputs.flatMap(({ tokens }) => tokens)) };
	const frame: ViewFrame = {
		kind: "external",
		seq,
		label: [...new Set(completed.map(({ transition }) => transition))].join(", "),
		at: 3,
		binding: completed[0]?.binding ?? {},
		marking,
		enabled: [],
		inFlight: [],
		started: completed.map(({ id }) => id),
		completed,
	};
	const recording: Recording = {
		...recordingOf(0),
		nodes: [
			{ id: "place:orders", name: "orders", kind: "place", detail: "Order" },
			{ id: "transition:pay", name: "pay", kind: "transition", detail: "order", source: true },
			{ id: "handler:hold", name: "hold", kind: "handler", detail: "order", source: true },
		],
		arcs: [
			{ id: "pay:out", source: "transition:pay", target: "place:orders", label: "order" },
			{ id: "hold:out", source: "handler:hold", target: "place:orders", label: "order" },
		],
		frames: [frame],
		committedMarking: marking,
	};
	const positions = {
		"place:orders": { x: 100, y: 0 },
		"transition:pay": { x: 0, y: 0 },
		"handler:hold": { x: 0, y: 100 },
	};
	return (
		<Viewer recording={recording} layout={{ ...layout, positions }} timer={idle} feed={undefined} clock={undefined} />
	);
}

const mixed = [source("pay/1", "pay", "tea"), source("hold/2", "hold", "milk"), source("pay/3", "pay", "coffee")];

test("each source firing selects its transition and shows its own binding and outputs in batch order", () => {
	render(batch(9, mixed));
	expect(sentence()).toBe("source pay, hold");
	const step = within(screen.getByRole("region", { name: "Frame inspector" }));
	expect(step.queryByRole("button", { name: "pay, hold" })).toBeNull();
	const firings = step.getAllByRole("group", { name: /^Firing /u });
	expect(firings.map((group) => group.getAttribute("aria-label"))).toEqual([
		"Firing pay/1",
		"Firing hold/2",
		"Firing pay/3",
	]);
	for (const firing of mixed) {
		const row = within(step.getByRole("group", { name: `Firing ${firing.id}` }));
		expect(row.getByText(firing.id)).toBeDefined();
		expect(row.getByText("done")).toBeDefined();
		expect(row.getByLabelText("Result value").textContent).toBe("null");
		expect(row.getByLabelText("Frame binding").textContent).toBe(JSON.stringify(firing.binding));
		expect(row.getByRole("region", { name: "Produced outputs" }).querySelector("pre")?.textContent).toBe(
			JSON.stringify(firing.binding.order),
		);
		fireEvent.click(row.getByRole("button", { name: firing.transition }));
		expect(screen.getByRole("combobox")).toHaveProperty(
			"value",
			firing.transition === "hold" ? "handler:hold" : "transition:pay",
		);
	}
});

test("a mounted inspector drops every repeated arc row when the revision changes", () => {
	const { rerender } = render(batch(9, mixed));
	const inspector = screen.getByRole("region", { name: "Frame inspector" });
	const outputs = (): readonly string[] =>
		Array.from(inspector.querySelectorAll("[data-arc-id] pre"), (row) => row.textContent);
	expect(outputs()).toEqual(['"tea"', '"milk"', '"coffee"']);
	rerender(batch(14, [source("hold/4", "hold", "cocoa")]));
	expect(screen.getByRole("region", { name: "Frame inspector" })).toBe(inspector);
	expect(outputs()).toEqual(['"cocoa"']);
	expect(inspector.textContent).not.toMatch(/tea|milk|coffee|pay/u);
});

test("the frame inspector shows an occurrence's binding and its removed and added tokens as JSON per place", () => {
	render(viewer(5));
	press("]");
	const step = within(screen.getByRole("region", { name: "Frame inspector" }));
	expect(step.getByText("Frame 2 / 4")).toBeDefined();
	expect(step.getByText("reserve")).toBeDefined();
	expect(step.getByLabelText("Frame binding").textContent).toBe('{"order":"o1","slot":"slot"}');
	expect(step.getByText("Marking change: removed / added (derived)")).toBeDefined();
	expect(step.getByRole("group", { name: "Removed tokens" }).textContent).toBe('Removedorders−1"o1"free−1"slot"');
	expect(step.getByRole("group", { name: "Added tokens" }).textContent).toBe(
		'Addedbusy+1{"slot":"slot","order":"o1"}',
	);
	expect(step.getByRole("region", { name: "Enabled bindings at this frame" }).textContent).toBe(
		"Enabled bindings 1produce",
	);
	fireEvent.click(step.getByRole("button", { name: "busy" }));
	expect(screen.getByRole("tab", { name: "Node" }).getAttribute("aria-selected")).toBe("true");
	expect(within(screen.getByRole("list", { name: "Token values" })).getByText(/"order": "o1"/)).toBeDefined();
	fireEvent.click(step.getAllByRole("button", { name: "produce" })[0] ?? document.body);
	expect(screen.getByRole("heading", { name: "produce" })).toBeDefined();
	press("[");
	expect(step.queryByLabelText("Frame binding")).toBeNull();
	expect(step.getByRole("region", { name: "Enabled bindings at this frame" }).textContent).toBe(
		"Enabled bindings 2produce×2",
	);
	press("{");
	expect(step.getByText("No token changed place.")).toBeDefined();
	expect(step.getByText("No transition is enabled.")).toBeDefined();
	expect(step.getByText("not started")).toBeDefined();
});

test("the history cards, the LOG and the frame inspector write a time as a logical tick, or as the host's clock says", () => {
	const notes: readonly ViewNote[] = [{ position: 3, at: 7, source: "host", text: "first item made" }];
	const times = (): readonly (string | null | undefined)[] => [
		document.querySelector('.card[aria-current="step"] .card-time')?.textContent,
		within(screen.getByRole("region", { name: "Frame inspector" })).getByText("Time").nextElementSibling?.textContent,
	];
	const { unmount } = render(
		<Viewer
			recording={recordingOf(3)}
			layout={layout}
			timer={idle}
			feed={undefined}
			clock={undefined}
			notes={notes}
		/>,
	);
	press("]");
	expect(times()).toStrictEqual(["t1", "t1"]);
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	expect(screen.getByRole("list", { name: "Host log" }).textContent).toBe("hostt7 · f2first item made");
	unmount();
	const clock = (at: number): string => `${String(at)} o'clock`;
	render(
		<Viewer recording={recordingOf(3)} layout={layout} timer={idle} feed={undefined} notes={notes} clock={clock} />,
	);
	press("]");
	expect(times()).toStrictEqual(["1 o'clock", "1 o'clock"]);
	press("{");
	expect(times()).toStrictEqual(["", "not started"]);
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	expect(screen.getByRole("list", { name: "Host log" }).textContent).toBe("host7 o'clock · f2first item made");
});

test("the frame inspector folds a long token value to one line that the reader can open", () => {
	render(viewer(5));
	press("}");
	const added = screen.getByRole("group", { name: "Added tokens" });
	const folds = [...added.querySelectorAll("details")];
	expect(folds.map((fold) => fold.open)).toStrictEqual([false]);
	expect(folds.map((fold) => fold.querySelector("summary")?.textContent)).toStrictEqual([
		'{"id":"o6","note":"a late order, too long for one line"}',
	]);
	expect(folds.map((fold) => fold.querySelector("pre")?.textContent)).toStrictEqual([
		'{\n  "id": "o6",\n  "note": "a late order, too long for one line"\n}',
	]);
	press("[");
	press("[");
	expect(screen.getByRole("region", { name: "Frame inspector" }).querySelectorAll("details")).toHaveLength(0);
});

test("the theme toggle moves from the system theme to Mocha, to Latte and back, and a new viewer keeps the choice", () => {
	const { unmount } = render(viewer(2));
	const root = document.documentElement;
	expect(root.hasAttribute("data-theme")).toBe(false);
	expect(document.querySelector(".react-flow")?.classList.contains("dark")).toBe(false);
	fireEvent.click(screen.getByRole("button", { name: "Theme: system" }));
	expect(root.getAttribute("data-theme")).toBe("mocha");
	expect(document.querySelector(".react-flow")?.classList.contains("dark")).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "Theme: mocha" }));
	expect(root.getAttribute("data-theme")).toBe("latte");
	expect(document.querySelector(".react-flow")?.classList.contains("light")).toBe(true);
	unmount();
	render(viewer(2));
	fireEvent.click(screen.getByRole("button", { name: "Theme: latte" }));
	expect(root.hasAttribute("data-theme")).toBe(false);
	expect(screen.getByRole("button", { name: "Theme: system" })).toBeDefined();
});

test("a place shows one dot per token up to four and a count above that, and each node has a tooltip", () => {
	render(viewer(5));
	expect(node("place:orders").querySelectorAll(".token-dot")).toHaveLength(0);
	expect(count("place:orders")).toBe("5");
	expect(node("place:free").querySelectorAll(".token-dot")).toHaveLength(2);
	expect(count("place:free")).toBeUndefined();
	expect(node("place:busy").querySelectorAll(".token-dot")).toHaveLength(0);
	expect(tip("place:orders")).toBe("placeordersColour set: Order5 tokens");
	expect(tip("place:busy")).toBe("placebusyColour set: none0 tokens");
	expect(tip("transition:produce")).toBe("transitionproduceVariables: order, slot2 enabled bindings");
	expect(tip("transition:idle")).toBe("transitionidleVariables: nonenot enabled");
	press("]");
	press("]");
	expect(node("place:orders").querySelectorAll(".token-dot")).toHaveLength(3);
	expect(node("place:free").getAttribute("data-tokens")).toBe("0");
	press("[");
	expect(tip("transition:produce")).toContain("1 enabled binding");
	expect(node("place:free").querySelectorAll('[role="img"][aria-label="1 token"]')).toHaveLength(1);
});

test("a reservation highlights all new starts but not earlier active firings", () => {
	const run = recordingOf(1);
	const reserve: ViewFrame = {
		kind: "reserve",
		opId: "produce/2",
		label: "produce",
		at: 1,
		binding: {},
		marking: {},
		enabled: [],
		started: ["produce/2", "idle/3"],
		inFlight: [
			{ opId: "check/1", transition: "check", binding: {} },
			{ opId: "produce/2", transition: "produce", binding: {} },
			{ opId: "idle/3", transition: "idle", binding: {} },
		],
	};
	const nodes = [...run.nodes, { id: "handler:check", name: "check", kind: "handler" as const, detail: "" }];
	const positions = { ...layout.positions, "handler:check": { x: 200, y: 200 } };
	const recording = { ...run, nodes, frames: [...run.frames, reserve] };
	render(
		<Viewer
			recording={recording}
			layout={{ ...layout, positions }}
			timer={idle}
			feed={undefined}
			clock={undefined}
		/>,
	);
	press("]");
	for (const id of ["transition:produce", "transition:idle", "handler:check"]) {
		const current = node(id);
		expect(current.getAttribute("data-in-flight")).toBe("1");
		expect(current.getAttribute("data-active")).toBe(String(id !== "handler:check"));
		expect(current.querySelector(".shape")?.getAttribute("data-flash")).toBe(String(id !== "handler:check"));
	}
});

test("the inspector shows only new reservations in start order with their bindings and consumed inputs", () => {
	const reserve: ViewFrame = {
		kind: "reserve",
		at: 1,
		opId: "produce/2",
		label: "produce",
		binding: { order: "tea" },
		marking: {},
		enabled: [],
		started: ["produce/2", "idle/3"],
		inFlight: [
			{
				opId: "produce/1",
				transition: "produce",
				binding: { order: "milk" },
				inputs: [{ arcId: "order", place: "orders", tokens: ["old"] }],
			},
			{
				opId: "idle/3",
				transition: "idle",
				binding: { slot: "oven" },
				inputs: [{ arcId: "slot", place: "free", tokens: ["hot"] }],
			},
			{
				opId: "produce/2",
				transition: "produce",
				binding: { order: "tea" },
				inputs: [{ arcId: "order", place: "orders", tokens: ["green"] }],
			},
		],
	};
	const recording = { ...recordingOf(0), frames: [reserve] };
	render(<Viewer recording={recording} layout={layout} timer={idle} feed={undefined} clock={undefined} />);
	const inspector = screen.getByRole("region", { name: "Frame inspector" });
	expect(inspector.textContent).not.toMatch(/produce\/1|milk|old/u);
	const groups = within(inspector).queryAllByRole("group", { name: /^Firing /u });
	expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Firing produce/2", "Firing idle/3"]);
	const rows = groups.map((group) => {
		const row = within(group);
		fireEvent.click(row.getByRole("button", { name: /^(produce|idle)$/u }));
		return [
			row.getByText(/^(produce\/2|idle\/3)$/u).textContent,
			screen.getByRole("combobox").querySelector("option:checked")?.getAttribute("value"),
			row.getByLabelText("Frame binding").textContent,
			row.getByRole("region", { name: "Consumed inputs" }).querySelector("pre")?.textContent,
		];
	});
	expect(rows).toEqual([
		["produce/2", "transition:produce", '{"order":"tea"}', '"green"'],
		["idle/3", "transition:idle", '{"slot":"oven"}', '"hot"'],
	]);
});

test("live and standalone completions show the original reservation tests", () => {
	const firing = {
		transition: "produce",
		binding: { order: "tea", slot: "oven" },
		startedAt: 1,
		inputs: [{ arcId: "input:produce:0", place: "orders", tokens: ["tea"] }],
		tests: [
			{ arcId: "read:produce:0", kind: "read", place: "free", tokens: ["oven", "oven"] },
			{ arcId: "inhibitor:produce:0", kind: "inhibitor", place: "busy", tokens: ["tea"] },
			{ arcId: "inhibitor:produce:1", kind: "inhibitor", place: "busy", tokens: [] },
		],
	} as const;
	const opId = "produce/1";
	const reserve: ViewFrame = {
		kind: "reserve",
		label: "produce",
		opId,
		seq: 3,
		at: 1,
		binding: firing.binding,
		started: [opId],
		inFlight: [{ ...firing, opId }],
		marking: { free: ["oven", "oven"] },
		enabled: [],
	};
	const result = { variant: "done", value: null };
	const complete: ViewFrame = {
		kind: "complete",
		label: "produce",
		opId,
		seq: 9,
		at: 4,
		binding: firing.binding,
		...result,
		inFlight: [],
		marking: { busy: ["tea"] },
		enabled: [],
		completed: [{ ...firing, id: opId, ...result, completedAt: 4, outputs: [] }],
	};
	const page = (frames: readonly ViewFrame[], feed?: "live"): ReactElement => (
		<Viewer
			recording={{ ...recordingOf(0), arcs: testedArcs, frames }}
			layout={layout}
			timer={idle}
			feed={feed}
			clock={undefined}
		/>
	);
	const checkTests = (): void => {
		const tests = screen.getByRole("region", { name: "Tested conditions" });
		const rows = [...tests.querySelectorAll("[data-arc-id]")];
		expect(
			rows.map((row) => [
				row.getAttribute("data-arc-id"),
				row.getAttribute("data-test-kind"),
				row.querySelector("button")?.textContent,
				[...row.querySelectorAll("pre")].map((entry) => entry.textContent),
			]),
		).toEqual([
			["read:produce:0", "read", "free", ['"oven"', '"oven"']],
			["inhibitor:produce:0", "inhibitor", "busy", ['"tea"']],
			["inhibitor:produce:1", "inhibitor", "busy", []],
		]);
		expect(rows[2]?.textContent).toContain("No tokens tested.");
		expect(screen.getByRole("region", { name: "Consumed inputs" }).querySelectorAll("[data-arc-id]")).toHaveLength(1);
	};
	const live = render(page([reserve], "live"));
	checkTests();
	live.rerender(page([reserve, complete], "live"));
	checkTests();
	live.unmount();
	render(page([complete]));
	checkTests();
	expect(screen.queryByRole("region", { name: "Marking change" })).toBeNull();
	fireEvent.click(
		within(screen.getByRole("region", { name: "Tested conditions" })).getByRole("button", { name: "free" }),
	);
	expect(screen.getByRole("combobox").querySelector("option:checked")?.getAttribute("value")).toBe("place:free");
	expect(screen.getByText("This place has no tokens.")).toBeDefined();
});

test("a reservation without started uses its operation ID and keeps the frame binding without evidence", () => {
	const reserve: ViewFrame = {
		kind: "reserve",
		opId: "produce/2",
		label: "produce",
		at: 1,
		marking: {},
		binding: { order: "tea" },
		enabled: [],
		inFlight: [
			{ opId: "idle/1", transition: "idle", binding: { slot: "oven" } },
			{
				opId: "produce/2",
				transition: "produce",
				binding: { order: "tea" },
				inputs: [{ arcId: "order", place: "orders", tokens: ["green"] }],
			},
		],
	};
	const recording = { ...recordingOf(0), frames: [reserve, { ...reserve, inFlight: [] }] };
	render(<Viewer recording={recording} layout={layout} timer={idle} feed={undefined} clock={undefined} />);
	const step = within(screen.getByRole("region", { name: "Frame inspector" }));
	expect(step.queryByText("idle/1")).toBeNull();
	expect(step.getByText('"green"')).toBeDefined();
	press("]");
	expect(step.getByText("produce/2")).toBeDefined();
	expect(step.getByLabelText("Frame binding").textContent).toBe('{"order":"tea"}');
	expect(step.queryByRole("region", { name: "Consumed inputs" })).toBeNull();
});

test("an inspection error marks enablement as unknown instead of disabled", () => {
	const run = recordingOf(1);
	const recording = { ...run, frames: run.frames.map((frame) => ({ ...frame, enabledError: "guard failed" })) };
	const { rerender } = render(
		<Viewer recording={recording} layout={layout} timer={idle} feed={undefined} clock={undefined} />,
	);
	expect(node("transition:idle").getAttribute("data-enabled")).toBe("unknown");
	expect(tip("transition:idle")).toContain("enablement unknown");
	expect(tip("transition:idle")).not.toContain("not enabled");
	expect(screen.getByRole("region", { name: "Inspection error" }).textContent).toContain("guard failed");
	rerender(viewer(1));
	expect(node("transition:idle").getAttribute("data-enabled")).toBe("false");
	expect(tip("transition:idle")).toContain("not enabled");
});

test("a new layout under the same key moves the nodes to its positions", () => {
	const corner = (id: string): string | undefined =>
		document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)?.style.transform;
	const page = (given: NetLayout): ReactElement => (
		<Viewer recording={recordingOf(5)} layout={given} timer={idle} feed={undefined} clock={undefined} />
	);
	const { rerender } = render(page(layout));
	// jsdom writes a translation without its zero.
	expect([corner("place:busy"), corner("transition:idle")]).toStrictEqual([
		"translate(200px)",
		"translate(100px, 200px)",
	]);
	press("]");
	const moved = { ...layout.positions, "place:busy": { x: 300, y: 40 } };
	rerender(page({ ...layout, positions: moved }));
	expect([corner("place:busy"), corner("transition:idle")]).toStrictEqual([
		"translate(300px, 40px)",
		"translate(100px, 200px)",
	]);
	// The frame at the cursor is still shown.
	expect([position(), node("place:busy").getAttribute("data-tokens")]).toStrictEqual(["2 / 4", "1"]);
});

test("a cursor past the end is shown at the last frame, and a recording without frames shows none", () => {
	const { rerender } = render(viewer(5));
	press("}");
	rerender(viewer(3));
	expect(position()).toBe("2 / 2");
	rerender(viewer(0));
	expect(position()).toBe("0 / 0");
	expect(sentence()).toBe("No frames");
});

test("the tape of a recording without frames has no tick, and no mark at a place that is not a number", () => {
	render(viewer(0));
	const tape = screen.getByRole("navigation", { name: "Frame timeline" });
	expect(tape.querySelectorAll(".tick")).toHaveLength(0);
	const places = [...tape.querySelectorAll<HTMLElement>(".tape-cursor")].map((mark) => mark.style.left);
	expect(places.filter((left) => !/^\d+(\.\d+)?%$/.test(left))).toStrictEqual([]);
	cleanup();
	render(viewer(2));
	const marks = [...document.querySelectorAll<HTMLElement>(".tape-cursor")].map((mark) => mark.style.left);
	expect(marks).toStrictEqual(["75%"]);
});

test("renders handler nodes with in-flight badges, reserve/complete inspector details, and variant history labels", () => {
	const handlerRecording = {
		format: "petrus-recording-2" as const,
		source: "handler fixture",
		title: "Handler flow",
		nodes: [
			{ id: "place:inbox", name: "inbox", kind: "place" as const, detail: "Item" },
			{ id: "handler:check", name: "check", kind: "handler" as const, detail: "item" },
			{ id: "place:reports", name: "reports", kind: "place" as const, detail: "Report" },
		],
		arcs: [
			{ id: "in", source: "place:inbox", target: "handler:check", label: "item" },
			{ id: "out", source: "handler:check", target: "place:reports", label: "pass | warn" },
		],
		frames: [
			{ kind: "initial" as const, label: "Empty", at: null, binding: {}, marking: {}, enabled: [], inFlight: [] },
			{
				kind: "reserve" as const,
				label: "check",
				opId: "check/1",
				at: 1,
				binding: { item: "pr-1" },
				marking: {},
				enabled: [],
				inFlight: [{ opId: "check/1", transition: "check", binding: { item: "pr-1" } }],
			},
			{
				kind: "complete" as const,
				label: "check",
				opId: "check/1",
				variant: "warn",
				value: { status: "warn" },
				at: 2,
				binding: { item: "pr-1" },
				marking: { reports: [{ status: "warn" }] },
				enabled: [],
				inFlight: [],
			},
		],
		committedMarking: { reports: [{ status: "warn" }] },
		committedInFlight: [],
	};
	const handlerLayout: NetLayout = {
		positions: {
			"place:inbox": { x: 0, y: 0 },
			"handler:check": { x: 100, y: 0 },
			"place:reports": { x: 200, y: 0 },
		},
		routes: {},
		inscriptionPoints: {},
	};
	render(
		<Viewer recording={handlerRecording} layout={handlerLayout} timer={idle} feed={undefined} clock={undefined} />,
	);
	press("]");
	expect(sentence()).toBe("reserved check");
	expect(node("handler:check").getAttribute("data-in-flight")).toBe("1");
	expect(node("handler:check").querySelector(".busy-badge")?.textContent).toBe("1");
	expect(node("handler:check").querySelector('[data-flash="true"]')).not.toBeNull();
	expect(screen.getByText("check/1")).toBeDefined();
	fireEvent.click(node("handler:check"));
	expect(screen.getByRole("list", { name: "In-flight activations" }).textContent).toContain("check/1");
	press("]");
	expect(sentence()).toBe("completed check");
	expect(node("handler:check").getAttribute("data-in-flight")).toBe("0");
	expect(screen.getByText("warn")).toBeDefined();
	expect(screen.getByLabelText("Result value").textContent).toBe('{"status":"warn"}');
});

test("the Log tab compares revision numbers after the frame window slides", () => {
	const run = recordingOf(3);
	const recording = { ...run, frames: run.frames.map((frame, i) => ({ ...frame, seq: 2010 + i * 4 })) };
	const notes = [2006, 2018].map((revisionSeq) => ({
		position: 3,
		revisionSeq,
		at: 0,
		source: "host",
		text: "saved",
	}));
	render(
		<Viewer recording={recording} layout={layout} timer={idle} feed={undefined} clock={undefined} notes={notes} />,
	);
	fireEvent.click(screen.getByRole("tab", { name: "Log" }));
	const lines = within(screen.getByRole("list", { name: "Host log" })).getAllByRole("listitem");
	expect(lines.map((line) => line.getAttribute("data-later"))).toStrictEqual(["false", "true"]);
	expect(lines[0]?.textContent).toContain("revision 2006");
	expect(lines[1]?.textContent).toContain("revision 2018");
});

test("a sliding live window flashes only occurrences newer than the previous tail", () => {
	const run = recordingOf(5);
	const frames = run.frames.map((frame, i) => ({ ...frame, seq: 10 + i * 4 }));
	const windowAt = (start: number): ReactElement => (
		<Viewer
			recording={{ ...run, frames: frames.slice(start, start + 3) }}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
		/>
	);
	const { rerender } = render(windowAt(0));
	const flash = (): Element | null => node("transition:produce").querySelector('[data-flash="true"]');
	expect(flash()).toBeNull();
	rerender(windowAt(1));
	expect(position()).toBe("2 / 2");
	expect(flash()).not.toBeNull();
	rerender(windowAt(2));
	expect(flash()).toBeNull();
});
