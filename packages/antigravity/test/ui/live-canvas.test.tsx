// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { createControlApi } from "../../src/ui/api.ts";
import { ControlPanel } from "../../src/ui/control-panel.tsx";
import type { Bridge } from "../../src/ui/seams.ts";
import type { FakeHost } from "./fake-host.ts";
import { fakeHost, faultedOp, instance, pendingOp, snapshot } from "./fake-host.ts";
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

const noTimer = (): (() => void) => () => undefined;
const clock = (at: number): string => `at ${String(at)}`;
const feed = "api/events/live/1";

const paused = { ceiling: 10, used: 10, paused: true };

function liveHost(): FakeHost {
	return fakeHost({
		inbox: {
			pendingOps: [],
			faultedOps: [
				faultedOp({ allowedVariants: ["passed"] }),
				faultedOp({ operationId: "op-10", transition: "draft" }),
				faultedOp({ operationId: "op-11", instanceId: 2 }),
			],
			pausedBudgets: [],
		},
		instances: [instance({ budget: paused })],
		snapshots: {
			1: snapshot({
				budget: paused,
				inFlight: [
					{ id: "op-1", transition: "approve", binding: {} },
					{ id: "op-3", transition: "draft", binding: {} },
					{ id: "op-4", transition: "build", binding: {} },
				],
				pendingOps: [
					pendingOp({ options: [{ variant: "approve", label: "Approve" }] }),
					pendingOp({ operationId: "op-3", kind: "agent", transition: "draft", conversationId: "conv-3" }),
				],
			}),
		},
	});
}

function show(host: FakeHost, bridge: Bridge): void {
	render(
		<ControlPanel
			api={createControlApi(host.fetch)}
			openEvents={host.openEvents}
			bridge={bridge}
			timer={noTimer}
			clock={clock}
		/>,
	);
}

/** Selects instance #1 in Instances and opens its canvas. */
async function openCanvas(): Promise<void> {
	fireEvent.click(screen.getByRole("tab", { name: /Instances/u }));
	fireEvent.click(await screen.findByRole("button", { name: "review #1" }));
	await screen.findByRole("listitem", { name: "In flight op-3" });
	fireEvent.click(screen.getByRole("button", { name: "Open canvas" }));
}

function position(): string | null | undefined {
	return document.querySelector(".transport output")?.textContent;
}

/** The cards of the viewer's Pending tab, in the order the panel lists them. */
function pendingCards(): readonly HTMLElement[] {
	fireEvent.click(screen.getByRole("tab", { name: /Pending/u }));
	return within(screen.getByRole("list", { name: "Pending operations" })).getAllByRole("listitem");
}

function cardAt(index: number): HTMLElement {
	const found = pendingCards()[index];
	if (found === undefined) throw new Error(`No pending card at ${String(index)}`);
	return found;
}

test("the canvas asks for an instance until one is selected", () => {
	show(fakeHost(), {});
	fireEvent.click(screen.getByRole("tab", { name: "Live Canvas" }));
	expect(screen.getByText("Select an instance in Instances to follow its net.")).toBeDefined();
});

test("the canvas shows the net of the instance's live feed and follows its frames", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	expect(screen.getByRole("heading", { name: "Waiting for the net…" })).toBeDefined();
	host.push(feed, { type: "starting" });
	expect(screen.getByRole("heading", { name: "The host is starting…" })).toBeDefined();
	host.push(feed, snapshotOf(1));
	expect(screen.getByRole("heading", { name: "Laying out the net…" })).toBeDefined();
	expect(await screen.findByRole("heading", { name: "review.pnet" })).toBeDefined();
	host.push(feed, framesOf(1, 3));
	expect(position()).toBe("3 / 3");
	expect(pendingCards().map((card) => card.querySelector(".pending-status")?.textContent)).toStrictEqual([
		"pending",
		"running",
		"faulted",
		"faulted",
		"running",
	]);
	expect(host.feeds(feed)).toStrictEqual({ opened: 1, closed: 0 });
});

test("the canvas's controls decide, abort, resolve, raise the start limit and open the chat of this instance", async () => {
	const host = liveHost();
	const opened: string[] = [];
	show(host, {
		toggleConversation: (conversationId: string) => {
			opened.push(conversationId);
		},
	});
	await openCanvas();
	host.push(feed, snapshotOf(2));
	await screen.findByRole("heading", { name: "review.pnet" });
	const human = cardAt(0);
	fireEvent.change(within(human).getByRole("textbox", { name: "Decision note for op-1" }), {
		target: { value: "ok" },
	});
	fireEvent.click(within(human).getByRole("button", { name: "Approve" }));
	fireEvent.click(within(cardAt(1)).getByRole("button", { name: "Open chat" }));
	fireEvent.click(within(cardAt(1)).getByRole("button", { name: "Abort" }));
	fireEvent.click(within(cardAt(2)).getByRole("button", { name: "passed" }));
	fireEvent.click(screen.getByRole("button", { name: "Raise start limit" }));
	await waitFor(() => {
		expect([host.rpc("decide"), host.rpc("abort"), host.rpc("resolve"), host.rpc("raiseStartLimit")]).toStrictEqual([
			[{ instanceId: "1", operationId: "op-1", decision: { variant: "approve", note: "ok" } }],
			[{ instanceId: "1", operationId: "op-3" }],
			[{ instanceId: "1", operationId: "op-9", result: { variant: "passed", value: null } }],
			[{ instanceId: "1", ceiling: 20 }],
		]);
	});
	expect(opened).toStrictEqual(["conv-3"]);
	fireEvent.click(within(cardAt(3)).getByRole("button", { name: "Resolve" }));
	expect(screen.getByRole("alert").textContent).toContain("Resolve op-10 in Needs You: it needs a variant.");
});

test("standalone, the canvas offers no Open chat, and an instance that is not paused offers no raise", async () => {
	const host = liveHost();
	host.state.snapshots = {
		1: snapshot({
			pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", transition: "draft", conversationId: "conv-3" })],
			inFlight: [{ id: "op-3", transition: "draft", binding: {} }],
		}),
	};
	show(host, {});
	await openCanvas();
	host.push(feed, snapshotOf(1));
	await screen.findByRole("heading", { name: "review.pnet" });
	expect(within(cardAt(0)).queryByRole("button", { name: "Open chat" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Raise start limit" })).toBeNull();
});

test("frames that do not follow the held ones open the live feed again", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.push(feed, snapshotOf(1));
	await screen.findByRole("heading", { name: "review.pnet" });
	host.push(feed, framesOf(3, 4));
	expect(host.feeds(feed)).toStrictEqual({ opened: 2, closed: 1 });
	host.push(feed, snapshotOf(4));
	expect(position()).toBe("4 / 4");
});

test("a failure of the feed, a text that is no message and a net that cannot be laid out replace the net with the reason", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.push(feed, { type: "failed", message: "the storage is away" });
	expect(screen.getByRole("heading", { name: "Cannot show this net" })).toBeDefined();
	expect(screen.getByRole("alert").textContent).toBe("the storage is away");
	host.push(feed, "{");
	expect(screen.getByRole("alert").textContent).toContain("SyntaxError");
	const broken = recordingOf(1);
	host.push(feed, {
		type: "recording",
		instance: "review@2",
		recording: { ...broken, arcs: [{ id: "a", source: "place:requests", target: "transition:gone", label: "pr" }] },
	});
	await waitFor(() => {
		expect(screen.getByRole("alert").textContent).toContain("transition:gone");
	});
});

test("a lost live feed says so, and Reconnect opens it again, also over a net it keeps", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.fail(feed);
	expect(screen.getByRole("heading", { name: "The live feed does not answer" })).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(host.feeds(feed)).toStrictEqual({ opened: 2, closed: 1 });
	host.push(feed, snapshotOf(2));
	await screen.findByRole("heading", { name: "review.pnet" });
	expect(document.querySelector(".chip")?.textContent).toBe("LIVE");
	host.fail(feed);
	expect(document.querySelector(".chip")?.textContent).toBe("OFFLINE");
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	expect(host.feeds(feed)).toStrictEqual({ opened: 3, closed: 2 });
});

test("LiveCanvas defaults to Authored view (hiding 2PL nodes) and toggles Runtime instantaneously without reconnecting", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.push(feed, {
		type: "recording",
		instance: "gate@1",
		recording: {
			format: "petrus-recording-1",
			title: "human_gate",
			source: "test",
			nodes: [
				{ id: "place:decision", kind: "place", name: "decision", detail: "Seq" },
				{ id: "place:outbox", kind: "place", name: "outbox", detail: "Seq" },
				{ id: "place:decided", kind: "place", name: "decided", detail: "Seq" },
				{ id: "place:approve:busy", kind: "place", name: "approve:busy", detail: "approve binding" },
				{ id: "place:approve:result", kind: "place", name: "approve:result", detail: "approve result" },
				{
					id: "transition:approve",
					kind: "transition",
					name: "approve",
					detail: "d",
					variants: ["publish", "hold"],
				},
				{ id: "transition:approve:publish", kind: "transition", name: "approve:publish", detail: "busy, result" },
				{ id: "transition:approve:hold", kind: "transition", name: "approve:hold", detail: "busy, result" },
			],
			arcs: [
				{ id: "approve:input:0", source: "place:decision", target: "transition:approve", label: "d" },
				{ id: "approve:output:0", source: "transition:approve", target: "place:approve:busy", label: "expression" },
				{
					id: "approve:publish:input:0",
					source: "place:approve:busy",
					target: "transition:approve:publish",
					label: "busy",
				},
				{
					id: "approve:publish:input:1",
					source: "place:approve:result",
					target: "transition:approve:publish",
					label: "result",
				},
				{
					id: "approve:publish:output:0",
					source: "transition:approve:publish",
					target: "place:outbox",
					label: "expression",
				},
				{
					id: "approve:hold:input:0",
					source: "place:approve:busy",
					target: "transition:approve:hold",
					label: "busy",
				},
				{
					id: "approve:hold:input:1",
					source: "place:approve:result",
					target: "transition:approve:hold",
					label: "result",
				},
				{
					id: "approve:hold:output:0",
					source: "transition:approve:hold",
					target: "place:decided",
					label: "expression",
				},
			],
			frames: [
				{
					kind: "initial",
					label: "Initial marking",
					at: null,
					binding: {},
					marking: { decision: [1] },
					enabled: [],
				},
				{
					kind: "occurrence",
					label: "approve",
					at: 10,
					binding: { d: 1 },
					marking: { "approve:busy": [{ d: 1 }] },
					enabled: [],
				},
			],
			committedMarking: { "approve:busy": [{ d: 1 }] },
		},
	});
	await screen.findByRole("heading", { name: "human_gate" });
	expect(screen.getByRole("button", { name: "Authored" }).getAttribute("aria-pressed")).toBe("true");
	expect(document.querySelector(".statusbar-note")?.textContent).toContain("4 nodes · 3 arcs");
	expect(document.querySelector(".busy-badge")?.textContent).toBe("1");

	// Incremental live append folds result:* ingress out of Authored frames
	host.push(feed, {
		type: "frames",
		from: 2,
		frames: [
			{
				kind: "ingress",
				label: "result:op-1",
				at: 20,
				binding: {},
				marking: {
					"approve:busy": [{ d: 1 }],
					"approve:result": [{ binding: { d: 1 }, variant: "hold", value: null }],
				},
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve:hold",
				at: 20,
				binding: { busy: { d: 1 }, result: { binding: { d: 1 }, variant: "hold", value: null } },
				marking: { decided: [1] },
				enabled: [],
			},
		],
		committedMarking: { decided: [1] },
	});
	expect(position()).toBe("2 / 2");

	// Toggle to Runtime without reopening SSE, unmounting Viewer, or losing tab selection
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.click(screen.getByRole("button", { name: "Runtime" }));
	await waitFor(() => {
		expect(document.querySelector(".statusbar-note")?.textContent).toContain("8 nodes · 8 arcs");
	});
	expect(screen.getByRole("tab", { name: "Node" }).getAttribute("aria-selected")).toBe("true");
	expect(position()).toBe("3 / 3");
	expect(document.querySelector(".travel-token")).toBeNull();
	expect(host.feeds(feed)).toStrictEqual({ opened: 1, closed: 0 });

	// Pause on Runtime f2 (folded result:op-1 ingress), then toggle Authored -> maps to Authored f1 (not live f2)
	fireEvent.click(screen.getByRole("tab", { name: "Run history" }));
	fireEvent.click(screen.getByRole("button", { name: /f2/i }));
	expect(position()).toBe("2 / 3");
	fireEvent.click(screen.getByRole("button", { name: "Authored" }));
	expect(document.querySelector(".statusbar-note")?.textContent).toContain("4 nodes · 3 arcs");
	expect(position()).toBe("1 / 2");
	expect(document.querySelector(".chip")?.textContent).toBe("BEHIND 1");
	expect(host.feeds(feed)).toStrictEqual({ opened: 1, closed: 0 });
});
