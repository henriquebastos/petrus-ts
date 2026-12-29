// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type {
	DecisionSubmission,
	NodeActionContext,
	OperationResolution,
	PendingOperation,
	TokenInjection,
	ViewerActions,
} from "../src/index.ts";
import { NodeInspector, Viewer } from "../src/index.ts";
import { installLayoutFakes, layout, manualTimer, recordingOf } from "./fixture.ts";

let restoreLayout: (() => void) | undefined;
beforeAll(() => {
	restoreLayout = installLayoutFakes().restore;
});
afterAll(() => {
	restoreLayout?.();
});
afterEach(() => {
	cleanup();
	document.documentElement.removeAttribute("data-theme");
});

const idle = manualTimer().timer;

function position(): string | undefined {
	return document.querySelector(".transport output")?.textContent;
}

function press(key: string, target: Element = document.body): void {
	fireEvent.keyDown(target, { key });
}

function nodeElement(id: string): Element {
	const found = document.querySelector(`[data-id="${id}"] .petri-node`);
	if (found === null) throw new Error(`The node ${id} was not rendered`);
	return found;
}

function tooltipText(id: string): string | undefined {
	return nodeElement(id).querySelector('[role="tooltip"]')?.textContent;
}

const approveOp: PendingOperation = {
	id: "op-approve",
	node: "produce",
	kind: "human",
	label: "Approve order",
	prompt: "Approve production of order o1?",
	options: [
		{ variant: "publish", label: "Publish", description: "Release to downstream" },
		{ variant: "hold", label: "Hold" },
	],
	createdAt: 1,
	deadlineAt: 10,
};

const agentOp: PendingOperation = {
	id: "op-agent",
	node: "place:busy",
	kind: "agent",
	status: "running",
	prompt: "Running automated checks",
	conversationId: "conv-42",
	createdAt: 2,
};

const pausedOp: PendingOperation = {
	id: "op-paused",
	node: "produce",
	kind: "shell",
	status: "paused",
	prompt: "Start limit reached",
};

const faultedWithChoices: PendingOperation = {
	id: "op-faulted-choices",
	node: "idle",
	kind: "agent",
	status: "faulted",
	prompt: "Worker faulted before settlement",
	options: [
		{ variant: "ok", label: "Force ok" },
		{ variant: "err", label: "Mark failed" },
	],
};

const faultedPlain: PendingOperation = {
	id: "op-faulted-plain",
	node: "orders",
	kind: "shell",
	status: "faulted",
};

test("pending operations render badges and tooltips on transitions and places, picking the highest urgency status", () => {
	const { rerender } = render(
		<Viewer recording={recordingOf(5)} layout={layout} timer={idle} feed="live" clock={undefined} />,
	);
	expect(nodeElement("transition:produce").getAttribute("data-pending")).toBeNull();
	expect(nodeElement("transition:produce").querySelector(".pending-badge")).toBeNull();
	expect(screen.queryByRole("tab", { name: /Pending/ })).toBeNull();

	rerender(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[approveOp, pausedOp, agentOp, faultedWithChoices]}
		/>,
	);
	// `produce` has both a `pending` and a `paused` operation: `paused` outranks `pending`.
	const produce = nodeElement("transition:produce");
	expect(produce.getAttribute("data-pending")).toBe("2");
	expect(produce.getAttribute("data-pending-status")).toBe("paused");
	expect(produce.querySelector(".pending-badge")?.textContent).toBe("2");
	expect(produce.querySelector(".pending-badge")?.getAttribute("data-status")).toBe("paused");
	expect(tooltipText("transition:produce")).toContain("2 pending operations (paused)");

	// `place:busy` matched by graph id shows its `running` badge.
	const busy = nodeElement("place:busy");
	expect(busy.getAttribute("data-pending")).toBe("1");
	expect(busy.getAttribute("data-pending-status")).toBe("running");
	expect(busy.querySelector(".pending-badge")?.textContent).toBe("1");
	expect(tooltipText("place:busy")).toContain("1 pending operation (running)");

	// `idle` shows `faulted`, and a higher-urgency op added onto `produce` elevates its badge to `faulted`.
	expect(nodeElement("transition:idle").getAttribute("data-pending-status")).toBe("faulted");
	rerender(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[approveOp, { ...faultedPlain, id: "op-faulted-produce", node: "produce" }]}
		/>,
	);
	expect(nodeElement("transition:produce").getAttribute("data-pending-status")).toBe("faulted");
});

test("an exact operation target takes precedence over another node's display name", () => {
	const recording = recordingOf(2);
	const nodes = [
		{ id: "place:transition:produce", kind: "place" as const, name: "transition:produce", detail: "" },
		...recording.nodes,
	];
	const positions = { ...layout.positions, "place:transition:produce": { x: 200, y: 100 } };
	render(
		<Viewer
			recording={{ ...recording, nodes }}
			layout={{ ...layout, positions }}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[{ ...approveOp, node: "transition:produce" }]}
		/>,
	);
	fireEvent.click(screen.getByRole("tab", { name: /Pending/u }));
	fireEvent.click(screen.getByRole("button", { name: "transition:produce" }));
	expect(screen.getByRole("combobox")).toHaveProperty("value", "transition:produce");
	expect(nodeElement("transition:produce").getAttribute("data-pending")).toBe("1");
	expect(screen.getByText("Approve order")).toBeDefined();
	const place = nodeElement("place:transition:produce");
	fireEvent.click(place);
	expect(place.hasAttribute("data-pending")).toBe(false);
	expect(screen.queryByText("Approve order")).toBeNull();
});

test("human decision controls submit variant and optional note from both the Pending tab and NodeInspector", () => {
	const decisions: DecisionSubmission[] = [];
	const clock = (at: number): string => `${String(at)}s`;
	const actions: ViewerActions = {
		onDecide: (decision) => {
			decisions.push(decision);
		},
	};
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={clock}
			pending={[approveOp, { id: "op-no-options", node: "missing-node", kind: "human", options: [] }]}
			actions={actions}
		/>,
	);
	fireEvent.click(screen.getByRole("tab", { name: /Pending/ }));
	const list = within(screen.getByRole("list", { name: "Pending operations" }));
	expect(list.getByText("Approve order")).toBeDefined();
	expect(list.getByText("Approve production of order o1?")).toBeDefined();
	expect(list.getByText("Started 1s")).toBeDefined();
	expect(list.getByText("Due 10s")).toBeDefined();
	expect(list.getByRole("button", { name: "Publish" }).getAttribute("title")).toBe("Release to downstream");
	// An operation without options does not render a decision note box.
	expect(list.queryByLabelText("Decision note for op-no-options")).toBeNull();

	// Submit with a note from the Pending tab.
	const note = list.getByLabelText("Decision note for op-approve");
	fireEvent.change(note, { target: { value: "  looks good  " } });
	fireEvent.click(list.getByRole("button", { name: "Publish" }));
	expect(decisions).toStrictEqual([{ operationId: "op-approve", variant: "publish", note: "looks good" }]);
	expect(note).toHaveProperty("value", "");

	// Clicking an unknown node target stays on Pending safely; clicking `produce` jumps to Node tab.
	fireEvent.click(list.getByRole("button", { name: "missing-node" }));
	expect(screen.getByRole("tab", { name: /Pending/ }).getAttribute("aria-selected")).toBe("true");
	fireEvent.click(list.getByRole("button", { name: "produce" }));
	expect(screen.getByRole("tab", { name: "Node" }).getAttribute("aria-selected")).toBe("true");

	// Submit without a note from NodeInspector.
	const inspector = within(screen.getByRole("complementary", { name: "Node inspector" }));
	fireEvent.click(inspector.getByRole("button", { name: "Hold" }));
	expect(decisions).toStrictEqual([
		{ operationId: "op-approve", variant: "publish", note: "looks good" },
		{ operationId: "op-approve", variant: "hold" },
	]);
});

test("abort, resolve, open chat, and raise start limit callbacks fire only for their matching operations", () => {
	const aborted: string[] = [];
	const resolved: OperationResolution[] = [];
	const opened: string[] = [];
	let raised = 0;
	const actions: ViewerActions = {
		onAbort: (id) => {
			aborted.push(id);
		},
		onResolve: (resolution) => {
			resolved.push(resolution);
		},
		onOpenConversation: (conversationId) => {
			opened.push(conversationId);
		},
		onRaiseStartLimit: () => {
			raised += 1;
		},
	};
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[agentOp, faultedWithChoices, faultedPlain]}
			actions={actions}
		/>,
	);
	// Raise start limit lives in the rail actions bar.
	const railBar = within(screen.getByRole("region", { name: "Rail actions" }));
	fireEvent.click(railBar.getByRole("button", { name: "Raise start limit" }));
	expect(raised).toBe(1);

	fireEvent.click(screen.getByRole("tab", { name: /Pending/ }));
	const items = within(screen.getByRole("list", { name: "Pending operations" })).getAllByRole("listitem");
	const [agentCard, faultedChoicesCard, faultedPlainCard] = items;
	if (agentCard === undefined || faultedChoicesCard === undefined || faultedPlainCard === undefined) {
		throw new Error("Expected three pending operation cards");
	}

	// Running agent op exposes Open chat and Abort, not Resolve.
	fireEvent.click(within(agentCard).getByRole("button", { name: "Open chat" }));
	fireEvent.click(within(agentCard).getByRole("button", { name: "Abort" }));
	expect(within(agentCard).queryByRole("button", { name: "Resolve" })).toBeNull();
	expect(opened).toStrictEqual(["conv-42"]);
	expect(aborted).toStrictEqual(["op-agent"]);

	// Faulted op with options exposes resolution note + choices, not Abort.
	expect(within(faultedChoicesCard).queryByRole("button", { name: "Abort" })).toBeNull();
	const resNote = within(faultedChoicesCard).getByLabelText("Resolution note for op-faulted-choices");
	fireEvent.change(resNote, { target: { value: "manual override" } });
	fireEvent.click(within(faultedChoicesCard).getByRole("button", { name: "Force ok" }));
	fireEvent.click(within(faultedChoicesCard).getByRole("button", { name: "Mark failed" }));

	// Faulted op without options exposes a single Resolve button.
	fireEvent.click(within(faultedPlainCard).getByRole("button", { name: "Resolve" }));
	expect(resolved).toStrictEqual([
		{ operationId: "op-faulted-choices", variant: "ok", note: "manual override" },
		{ operationId: "op-faulted-choices", variant: "err" },
		{ operationId: "op-faulted-plain" },
	]);
});

test("token injection works only on places, guards empty input, and resets when switching places", () => {
	const injected: TokenInjection[] = [];
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			actions={{
				onInject: (entry) => {
					injected.push(entry);
				},
			}}
		/>,
	);
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "transition:produce" } });
	expect(screen.queryByRole("button", { name: "Inject token" })).toBeNull();

	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:orders" } });
	const input = screen.getByLabelText("Inject token");
	const submitButton = screen.getByRole("button", { name: "Inject token" });
	expect(submitButton).toHaveProperty("disabled", true);

	// Submitting whitespace does not invoke `onInject`.
	fireEvent.change(input, { target: { value: "   " } });
	fireEvent.submit(screen.getByRole("form", { name: "Inject token into orders" }));
	expect(injected).toStrictEqual([]);

	// Typing a value and switching places resets the draft so it never leaks to another place.
	fireEvent.change(input, { target: { value: '{"id":"o7"}' } });
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:free" } });
	const freeInput = screen.getByLabelText("Inject token");
	expect(freeInput).toHaveProperty("value", "");

	fireEvent.change(freeInput, { target: { value: '"slot-2"' } });
	expect(screen.getByRole("button", { name: "Inject token" })).toHaveProperty("disabled", false);
	fireEvent.click(screen.getByRole("button", { name: "Inject token" }));
	expect(injected).toStrictEqual([{ place: "free", value: '"slot-2"' }]);
	expect(freeInput).toHaveProperty("value", "");
});

test("railActions and nodeActions render custom host slots, and Pending tab handles empty and withdrawn lists", () => {
	const seen: NodeActionContext[] = [];
	const { rerender } = render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[]}
			railActions={<button type="button">Custom rail trigger</button>}
			nodeActions={(context) => {
				seen.push(context);
				return context.node.kind === "place" ? <span>Place slot: {context.node.name}</span> : null;
			}}
		/>,
	);
	expect(within(screen.getByRole("region", { name: "Rail actions" })).getByText("Custom rail trigger")).toBeDefined();

	// Empty pending array shows the Pending tab with an empty-state message.
	fireEvent.click(screen.getByRole("tab", { name: "Pending" }));
	expect(screen.getByText("No pending operations.")).toBeDefined();

	// Withdrawing `pending` hides the Pending tab and returns to Run history.
	rerender(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={undefined}
			railActions={<button type="button">Custom rail trigger</button>}
			nodeActions={(context) => {
				seen.push(context);
				return context.node.kind === "place" ? <span>Place slot: {context.node.name}</span> : null;
			}}
		/>,
	);
	expect(screen.queryByRole("tab", { name: /Pending/ })).toBeNull();
	expect(screen.getByRole("tab", { name: "Run history" }).getAttribute("aria-selected")).toBe("true");

	// Custom `nodeActions` renders for places and omits its wrapper when returning null.
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:orders" } });
	expect(screen.getByRole("region", { name: "Actions for orders" }).textContent).toBe("Place slot: orders");
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "transition:produce" } });
	expect(screen.queryByRole("region", { name: "Actions for produce" })).toBeNull();
	expect(seen.at(-1)?.node.id).toBe("transition:produce");
});

test("standalone NodeInspector renders pending operations, actions, and custom nodeActions without Viewer", () => {
	const decisions: DecisionSubmission[] = [];
	const recording = recordingOf(5);
	const frame = recording.frames[2];
	if (frame === undefined) throw new Error("Expected frame 2");
	render(
		<NodeInspector
			recording={recording}
			frame={frame}
			selected="transition:produce"
			onSelect={() => undefined}
			pending={[approveOp, agentOp]}
			actions={{
				onDecide: (decision) => {
					decisions.push(decision);
				},
			}}
			nodeActions={({ node, pending }) => (
				<span>
					{node.name}: {pending.length} op
				</span>
			)}
		/>,
	);
	// Only operations matching `produce` are shown (not `place:busy`).
	expect(screen.getByRole("region", { name: "Actions for produce" }).textContent).toBe("produce: 1 op");
	expect(screen.getByText("Started t1")).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Publish" }));
	expect(decisions).toStrictEqual([{ operationId: "op-approve", variant: "publish" }]);
});

test("typing in decision note, token injection, or custom action inputs never triggers viewer keyboard shortcuts", () => {
	const clock = manualTimer();
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={clock.timer}
			feed="live"
			clock={undefined}
			pending={[approveOp]}
			actions={{
				onDecide: () => undefined,
				onInject: () => undefined,
			}}
			railActions={<input aria-label="Rail filter" />}
		/>,
	);
	// Move back one frame so `[`, `]`, `{`, `}`, `l`, and Space would all visibly act if not blocked.
	press("[");
	expect(position()).toBe("3 / 4");

	const railInput = screen.getByLabelText("Rail filter");
	fireEvent.click(screen.getByRole("tab", { name: /Pending/ }));
	const noteArea = screen.getByLabelText("Decision note for op-approve");

	for (const control of [railInput, noteArea]) {
		for (const key of ["[", "]", "{", "}", "l", " "]) {
			press(key, control);
		}
		expect([position(), clock.intervals()]).toStrictEqual(["3 / 4", []]);
	}

	// Also verify the token injection textarea in NodeInspector keeps every key.
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:orders" } });
	const injectArea = screen.getByLabelText("Inject token");
	for (const key of ["[", "]", "{", "}", "l", " "]) {
		press(key, injectArea);
	}
	expect([position(), clock.intervals()]).toStrictEqual(["3 / 4", []]);

	// Outside inputs, viewer shortcuts still act normally.
	press("[");
	expect(position()).toBe("2 / 4");
	press("l");
	expect(position()).toBe("4 / 4");
});

test("focused contentEditable elements inside action slots keep all keys, while contentEditable=false does not", () => {
	const clock = manualTimer();
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={clock.timer}
			feed="live"
			clock={undefined}
			railActions={
				<div>
					<div contentEditable suppressContentEditableWarning aria-label="Rail rich editor">
						<span data-testid="rail-rich-child">Draft</span>
					</div>
					<div contentEditable="false" suppressContentEditableWarning aria-label="Non-editable rail box">
						Read only
					</div>
				</div>
			}
			nodeActions={({ node }) => (
				<div>
					<div
						contentEditable="plaintext-only"
						suppressContentEditableWarning
						aria-label={`Editor for ${node.name}`}
					>
						Note
					</div>
					<div contentEditable suppressContentEditableWarning>
						<span contentEditable="false" suppressContentEditableWarning data-testid="non-editable-island">
							Locked
						</span>
					</div>
				</div>
			)}
		/>,
	);
	press("[");
	expect(position()).toBe("3 / 4");

	// Open Node tab so `nodeActions` renders too.
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:orders" } });

	const railEditor = screen.getByLabelText("Rail rich editor");
	const railChild = screen.getByTestId("rail-rich-child");
	const nodeEditor = screen.getByLabelText("Editor for orders");

	// Simulate a browser where `isContentEditable` is implemented as a boolean on the DOM element too.
	const browserLike = document.createElement("div");
	Object.defineProperty(browserLike, "isContentEditable", { value: true, configurable: true });
	railEditor.append(browserLike);

	for (const target of [railEditor, railChild, nodeEditor, browserLike]) {
		for (const key of ["[", "]", "{", "}", "l", " "]) {
			press(key, target);
		}
		expect([position(), clock.intervals()]).toStrictEqual(["3 / 4", []]);
	}

	// `contentEditable="false"` (standalone or nested inside an editable container) does not suppress shortcuts.
	press("[", screen.getByLabelText("Non-editable rail box"));
	expect(position()).toBe("2 / 4");
	press("]", screen.getByTestId("non-editable-island"));
	expect(position()).toBe("3 / 4");
	press(" ", screen.getByTestId("non-editable-island"));
	expect(clock.intervals()).toStrictEqual([650]);
});

test("an embedded viewer leaves the page theme and shortcuts to its host", () => {
	document.documentElement.setAttribute("data-theme", "host");
	render(<Viewer embedded recording={recordingOf(5)} layout={layout} timer={idle} feed="live" clock={undefined} />);
	press("[");
	expect(position()).toBe("4 / 4");
	expect(document.documentElement.getAttribute("data-theme")).toBe("host");
	expect(screen.queryByRole("button", { name: /^Theme:/u })).toBeNull();
});

test("an embedded viewer offers actions only while following the live frame", () => {
	const props = {
		embedded: true,
		recording: recordingOf(5),
		layout,
		timer: idle,
		clock: undefined,
		pending: [approveOp],
		actions: { onDecide: () => undefined, onAbort: () => undefined },
		railActions: <button type="button">Grant</button>,
		nodeActions: () => <button type="button">Send</button>,
	};
	const { rerender } = render(<Viewer {...props} feed="live" />);
	fireEvent.click(screen.getByRole("tab", { name: /Pending/u }));
	const actions = (): string[] =>
		screen.queryAllByRole("button", { name: /^(Publish|Abort|Grant|Send)$/u }).map((button) => button.textContent);
	expect(actions()).toStrictEqual(["Grant", "Publish", "Abort"]);
	fireEvent.click(screen.getByLabelText("Previous frame"));
	expect(actions()).toStrictEqual([]);
	fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "produce" }));
	expect(actions()).toStrictEqual([]);
	fireEvent.click(screen.getByText("Go live"));
	expect(actions()).toContain("Send");
	rerender(<Viewer {...props} feed="offline" />);
	expect(actions()).toStrictEqual([]);
});

test("the host can withhold Abort for a single decision without hiding other aborts", () => {
	render(
		<Viewer
			recording={recordingOf(5)}
			layout={layout}
			timer={idle}
			feed="live"
			clock={undefined}
			pending={[{ ...approveOp, abortable: false }, agentOp]}
			actions={{ onDecide: () => undefined, onAbort: () => undefined }}
		/>,
	);
	fireEvent.click(screen.getByRole("tab", { name: /Pending/ }));
	const items = within(screen.getByRole("list", { name: "Pending operations" })).getAllByRole("listitem");
	expect(items.map((card) => within(card).queryByRole("button", { name: "Abort" }) !== null)).toStrictEqual([
		false,
		true,
	]);
	expect(screen.getByRole("button", { name: "Publish" })).toBeDefined();
});
