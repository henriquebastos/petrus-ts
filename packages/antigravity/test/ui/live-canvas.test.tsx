// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { readNet } from "@petrus/net-text";
import { projectNet } from "@petrus/net-view-model";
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
			schedulingFaults: [],
			brokenInstances: [],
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

test("pending, running and faulted operations select only their transition or handler, never a namesake place", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	const recording = recordingOf(1);
	const places = ["approve", "draft", "build"].map((name) => ({
		id: `place:${name}`,
		kind: "place",
		name,
		detail: "",
	}));
	const nodes = recording.nodes.map((node) =>
		node.kind === "place" || node.name === "build" ? node : { ...node, kind: "handler", id: `handler:${node.name}` },
	);
	const arcs = nodes
		.filter(({ kind }) => kind !== "place")
		.map(({ id }) => ({ id: `${id}:in`, source: "place:requests", target: id, label: "pr" }));
	host.push(feed, {
		type: "recording",
		instance: "review@1",
		recording: { ...recording, nodes: [...places, ...nodes], arcs },
	});
	await screen.findByRole("heading", { name: "review.pnet" });
	expect(document.querySelectorAll(".petri-node.place[data-pending]")).toHaveLength(0);
	const targets = ["handler:approve", "handler:draft", "transition:build", "handler:draft", "transition:build"];
	for (const [index, target] of targets.entries()) {
		fireEvent.click(within(cardAt(index)).getByRole("button", { name: target }));
		expect(screen.getByRole("combobox", { name: "Selected node" })).toHaveProperty("value", target);
		const count = targets.filter((id) => id === target).length;
		expect(document.querySelector(`[data-id="${target}"] .petri-node`)?.getAttribute("data-pending")).toBe(
			String(count),
		);
		expect(screen.getByRole("list", { name: /^Pending operations on /u }).children).toHaveLength(count);
	}
});

test("a missing transition leaves the decision in Needs You without a canvas target", async () => {
	const host = liveHost();
	const decision = pendingOp({ transition: "requests" });
	host.state.inbox = { ...host.state.inbox, pendingOps: [decision], faultedOps: [] };
	host.state.snapshots = {
		1: snapshot({ pendingOps: [decision], inFlight: [{ id: "op-3", transition: "requests", binding: {} }] }),
	};
	show(host, {});
	await openCanvas();
	host.push(feed, snapshotOf(1));
	await screen.findByRole("heading", { name: "review.pnet" });
	expect(document.querySelector(".petri-node[data-pending]")).toBeNull();
	fireEvent.click(screen.getByRole("tab", { name: /Pending/u }));
	expect(screen.getByText("No pending operations.")).toBeDefined();
	fireEvent.click(screen.getByRole("tab", { name: /Needs You/u }));
	expect(screen.getByRole("listitem", { name: "Decision op-1" }).textContent).toContain("Ship it?");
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

test("the canvas keeps every source event on one graph without a projection selector", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.push(feed, snapshotOf(1));
	await screen.findByRole("heading", { name: "review.pnet" });
	expect(screen.queryByRole("group", { name: "Canvas projection" })).toBeNull();
	host.push(feed, framesOf(1, 3));
	expect(position()).toBe("3 / 3");
	expect(host.feeds(feed)).toStrictEqual({ opened: 1, closed: 0 });
});

function revisions(count: number): { type: "recording"; instance: string; recording: ReturnType<typeof recordingOf> } {
	const recording = recordingOf(count);
	return {
		type: "recording",
		instance: "review@1",
		recording: {
			...recording,
			graphVersion: "review@1",
			frames: recording.frames.map((frame, index) => ({
				...frame,
				graphVersion: "review@1",
				seq: 11 * (index + 1),
			})),
		},
	};
}

test("a reconnect placeholder does not replace the selected revision", async () => {
	const host = liveHost();
	show(host, {});
	await openCanvas();
	host.push(feed, revisions(3));
	await screen.findByRole("heading", { name: "review.pnet" });
	fireEvent.click(screen.getByRole("tab", { name: "Run history" }));
	fireEvent.click(screen.getByRole("button", { name: /f1/i }));
	expect(position()).toBe("1 / 3");
	host.fail(feed);
	fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
	host.push(feed, snapshotOf(0));
	expect(position()).toBe("1 / 3");
	host.push(feed, revisions(4));
	expect(position()).toBe("1 / 4");
});

test("seeking outside the live window reads only the chosen revision and keeps following separately", async () => {
	const host = liveHost();
	const frame = { ...recordingOf(1).frames.at(-1), seq: 3, graphVersion: "review@1", label: "old arrival" };
	host.state.answers = { "api/rpc/readFrame": { ok: true, value: frame } };
	show(host, {});
	await openCanvas();
	host.push(feed, revisions(3));
	await screen.findByRole("heading", { name: "review.pnet" });
	fireEvent.change(screen.getByRole("spinbutton", { name: "Revision sequence" }), { target: { value: "3" } });
	fireEvent.click(screen.getByRole("button", { name: "Go to revision" }));
	await screen.findByRole("button", { name: "Back to live" });
	expect(host.rpc("readFrame")).toEqual([{ instanceId: "1", seq: 3 }]);
	expect(host.rpc("listRevisions")).toHaveLength(0);
	host.push(feed, revisions(4));
	expect(position()).toBe("0 / 0");
	expect(document.body.textContent).toContain("old arrival");
	fireEvent.click(screen.getByRole("button", { name: "Back to live" }));
	expect(position()).toBe("4 / 4");
});

test.each([
	["no", "yes"],
	["yes", "no"],
])(
	"a direct seek rejects a read that contradicts its binding without leaving the live feed",
	async (read, displayed) => {
		const parsed = readNet(
			'net review\ncolour State = "yes" | "no"\nplace (approval): State\n(ticket) -> [dispatch]\n(approval) -status->? [dispatch]',
		);
		if (!parsed.ok) throw new Error("invalid dispatch net");
		const message = revisions(2);
		const recording = { ...message.recording, ...projectNet(parsed.value.net) };
		const host = liveHost();
		show(host, {});
		await openCanvas();
		host.push(feed, { ...message, recording });
		await screen.findByRole("heading", { name: "review.pnet" });
		const binding = { status: "yes" };
		const choose = (token: string, status: string): void => {
			const completed = [
				{
					id: "dispatch/1",
					transition: "dispatch",
					binding,
					startedAt: 2,
					completedAt: 3,
					variant: "done",
					value: null,
					outputs: [],
					inputs: [{ arcId: "input:dispatch:0", place: "ticket", tokens: [null] }],
					tests: [{ kind: "read", arcId: "read:dispatch:0", place: "approval", tokens: [token] }],
				},
			];
			const frame = {
				kind: "complete",
				label: "old dispatch",
				seq: 3,
				graphVersion: "review@1",
				at: 3,
				opId: "dispatch/1",
				variant: "done",
				value: null,
				binding: { status },
				marking: {},
				inFlight: [],
				enabled: [],
				completed,
			};
			host.state.answers = { "api/rpc/readFrame": { ok: true, value: frame } };
			fireEvent.change(screen.getByRole("spinbutton", { name: "Revision sequence" }), { target: { value: "3" } });
			fireEvent.click(screen.getByRole("button", { name: "Go to revision" }));
		};
		choose(read, displayed);
		await screen.findByText(/recording has an invalid format/);
		expect(screen.queryByRole("button", { name: "Back to live" })).toBeNull();
		expect(position()).toBe("2 / 2");
		choose("yes", "yes");
		await screen.findByRole("button", { name: "Back to live" });
		expect(host.rpc("readFrame")).toStrictEqual([
			{ instanceId: "1", seq: 3 },
			{ instanceId: "1", seq: 3 },
		]);
		expect(host.rpc("listRevisions")).toHaveLength(0);
	},
);

test("revision pages use the last exact sequence as the next cursor", async () => {
	const host = liveHost();
	host.state.answers = {
		"api/rpc/listRevisions": {
			ok: true,
			value: {
				entries: [
					{ seq: 2, kind: "base" },
					{ seq: 9, kind: "delta" },
				],
				nextAfterSeq: 9,
			},
		},
	};
	show(host, {});
	await openCanvas();
	host.push(feed, revisions(3));
	fireEvent.click(await screen.findByRole("button", { name: "List revisions" }));
	await screen.findByRole("option", { name: "Revision 2" });
	host.state.answers = { "api/rpc/listRevisions": { ok: true, value: { entries: [{ seq: 22, kind: "delta" }] } } };
	fireEvent.click(screen.getByRole("button", { name: "Next revisions" }));
	await screen.findByRole("option", { name: "Revision 22" });
	expect(screen.queryByRole("option", { name: "Revision 2" })).toBeNull();
	expect(host.rpc("listRevisions")).toEqual([
		{ instanceId: "1", limit: 25, afterSeq: 0 },
		{ instanceId: "1", limit: 25, afterSeq: 9 },
	]);
});
