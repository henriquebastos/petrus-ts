// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { createControlApi } from "../../src/ui/api.ts";
import { ControlPanel } from "../../src/ui/control-panel.tsx";
import type { AuxPaneRequest, Bridge } from "../../src/ui/seams.ts";
import type { FakeHost } from "./fake-host.ts";
import { fakeHost, faultedOp, instance, pendingOp, snapshot } from "./fake-host.ts";

afterEach(cleanup);

const noTimer = (): (() => void) => () => undefined;
const clock = (at: number): string => `at ${String(at)}`;

/** A bridge that records what the panel asked Antigravity to open. */
function recordingBridge(): Bridge & { readonly opened: unknown[] } {
	const opened: unknown[] = [];
	return {
		opened,
		toggleConversation: (conversationId: string) => {
			opened.push({ conversation: conversationId });
		},
		toggleAuxPane: (request: AuxPaneRequest) => {
			opened.push(request);
		},
	};
}

function show(host: FakeHost, bridge: Bridge = recordingBridge()): void {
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

async function card(name: string): Promise<HTMLElement> {
	return screen.findByRole("listitem", { name });
}

function openTab(name: RegExp): void {
	fireEvent.click(screen.getByRole("tab", { name }));
}

test("a human decision sends the chosen variant with its trimmed note, and an empty note is left out", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [
				pendingOp({ options: [{ variant: "approve", label: "Approve", description: "Merge it" }] }),
				pendingOp({ operationId: "op-2", allowedVariants: ["yes", "no"] }),
			],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
	});
	show(host);
	const first = await card("Decision op-1");
	expect(within(first).getByText("Ship it?")).toBeDefined();
	fireEvent.change(within(first).getByRole("textbox", { name: "Note for op-1" }), {
		target: { value: "  looks good " },
	});
	fireEvent.click(within(first).getByRole("button", { name: "Approve" }));
	fireEvent.click(within(await card("Decision op-2")).getByRole("button", { name: "no" }));
	await waitFor(() => {
		expect(host.rpc("decide")).toStrictEqual([
			{ instanceId: "1", operationId: "op-1", decision: { variant: "approve", note: "looks good" } },
			{ instanceId: "1", operationId: "op-2", decision: { variant: "no" } },
		]);
	});
	expect(within(first).getByRole<HTMLTextAreaElement>("textbox", { name: "Note for op-1" }).value).toBe("");
	expect(screen.getByRole("tab", { name: "Needs You (2)" })).toBeDefined();
});

test("approval notes stay scoped to their instance when two instances share an operationId", async () => {
	const op8 = pendingOp({
		instanceId: 8,
		operationId: "approve/1",
		prompt: "Approve PR 8?",
		allowedVariants: ["yes"],
	});
	const op45 = pendingOp({
		instanceId: 45,
		operationId: "approve/1",
		prompt: "Approve PR 45?",
		allowedVariants: ["yes"],
	});
	const host = fakeHost({
		inbox: { pendingOps: [op8, op45], faultedOps: [], schedulingFaults: [], brokenInstances: [], pausedBudgets: [] },
	});
	show(host);
	const cards = await screen.findAllByRole("listitem", { name: "Decision approve/1" });
	expect(cards).toHaveLength(2);
	const firstCard = cards[0];
	if (firstCard === undefined) {
		throw new Error("expected first decision card");
	}
	fireEvent.change(within(firstCard).getByRole("textbox", { name: "Note for approve/1" }), {
		target: { value: "only for instance 8" },
	});
	// Instance 8 settles elsewhere; only instance 45 remains with the same operationId.
	host.state.inbox = {
		pendingOps: [op45],
		faultedOps: [],
		schedulingFaults: [],
		brokenInstances: [],
		pausedBudgets: [],
	};
	host.push("api/events/inbox", host.state.inbox);
	await waitFor(() => {
		expect(screen.getAllByRole("listitem", { name: "Decision approve/1" })).toHaveLength(1);
	});
	const remaining = screen.getByRole("listitem", { name: "Decision approve/1" });
	expect(within(remaining).getByRole<HTMLTextAreaElement>("textbox", { name: "Note for approve/1" }).value).toBe("");
	fireEvent.click(within(remaining).getByRole("button", { name: "yes" }));
	await waitFor(() => {
		expect(host.rpc("decide")).toStrictEqual([
			{ instanceId: "45", operationId: "approve/1", decision: { variant: "yes" } },
		]);
	});
});

test("a successful command loads the inbox, the alerts and the instances again", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [pendingOp()],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
	});
	show(host);
	const decision = await card("Decision op-1");
	await waitFor(() => {
		expect(host.gets("api/instances")).toBe(1);
	});
	host.state.inbox = { pendingOps: [], faultedOps: [], schedulingFaults: [], brokenInstances: [], pausedBudgets: [] };
	fireEvent.click(within(decision).getByRole("button", { name: "yes" }));
	expect(await screen.findByText("Nothing needs you.")).toBeDefined();
	expect([host.gets("api/inbox"), host.gets("api/alerts"), host.gets("api/instances")]).toStrictEqual([2, 2, 2]);
});

test("abort ends a pending operation and a faulted one", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", transition: "draft" })],
			faultedOps: [faultedOp()],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
	});
	show(host);
	fireEvent.click(within(await card("Operation op-3")).getByRole("button", { name: "Abort" }));
	fireEvent.click(within(await card("Faulted op-9")).getByRole("button", { name: "Abort" }));
	await waitFor(() => {
		expect(host.rpc("abort")).toStrictEqual([
			{ instanceId: "1", operationId: "op-3" },
			{ instanceId: "1", operationId: "op-9" },
		]);
	});
});

test("resolve sends the chosen variant with the JSON value, and a value that is no JSON is reported and not sent", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [],
			faultedOps: [faultedOp({ allowedVariants: ["passed", "failed"] }), faultedOp({ operationId: "op-10" })],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
	});
	show(host);
	const listed = await card("Faulted op-9");
	expect(within(listed).getByText('{"pr":7}')).toBeDefined();
	fireEvent.change(within(listed).getByRole("combobox", { name: "Variant for op-9" }), {
		target: { value: "failed" },
	});
	fireEvent.change(within(listed).getByRole("textbox", { name: "Value for op-9" }), {
		target: { value: '{"log":"red"}' },
	});
	fireEvent.click(within(listed).getByRole("button", { name: "Resolve" }));
	const typed = await card("Faulted op-10");
	const resolveTyped = within(typed).getByRole<HTMLButtonElement>("button", { name: "Resolve" });
	expect(resolveTyped.disabled).toBe(true);
	fireEvent.change(within(typed).getByRole("textbox", { name: "Variant for op-10" }), {
		target: { value: "passed" },
	});
	fireEvent.click(resolveTyped);
	fireEvent.change(within(typed).getByRole("textbox", { name: "Value for op-10" }), { target: { value: "{" } });
	fireEvent.click(resolveTyped);
	expect((await screen.findByRole("alert")).textContent).toContain("The value is not JSON");
	await waitFor(() => {
		expect(host.rpc("resolve")).toStrictEqual([
			{ instanceId: "1", operationId: "op-9", result: { variant: "failed", value: { log: "red" } } },
			{ instanceId: "1", operationId: "op-10", result: { variant: "passed", value: null } },
		]);
	});
});

test("a paused budget offers twice its ceiling, takes only a higher whole ceiling, and raises the start limit", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [{ instanceId: 4, workflowId: "scale", budget: { ceiling: 8, used: 8, paused: true } }],
		},
	});
	show(host);
	const paused = await card("Paused budget #4");
	expect(within(paused).getByText("8 / 8 starts used")).toBeDefined();
	const ceiling = within(paused).getByRole<HTMLInputElement>("spinbutton", { name: "New ceiling for #4" });
	const raise = within(paused).getByRole<HTMLButtonElement>("button", { name: "Raise start limit" });
	expect(ceiling.value).toBe("16");
	fireEvent.change(ceiling, { target: { value: "8" } });
	expect(raise.disabled).toBe(true);
	fireEvent.change(ceiling, { target: { value: "12" } });
	fireEvent.click(raise);
	await waitFor(() => {
		expect(host.rpc("raiseStartLimit")).toStrictEqual([{ instanceId: "4", ceiling: 12 }]);
	});
});

test("Open Chat asks Antigravity to open the conversation of an agent operation and of a Stop-hook alert", async () => {
	const bridge = recordingBridge();
	const host = fakeHost({
		inbox: {
			pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", conversationId: "conv-3" })],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
		alerts: [{ at: 42, conversationId: "conv-7", operationIds: ["op-5", "op-6"], reason: "stopped early" }],
	});
	show(host, bridge);
	fireEvent.click(within(await card("Operation op-3")).getByRole("button", { name: "Open Chat" }));
	const alert = await card("Alert conv-7");
	expect(alert.textContent).toContain("Conversation conv-7 holds op-5, op-6");
	expect(alert.textContent).toContain("at 42");
	fireEvent.click(within(alert).getByRole("button", { name: "Open Chat" }));
	expect(bridge.opened).toStrictEqual([{ conversation: "conv-3" }, { conversation: "conv-7" }]);
});

test("the instances list opens the selected instance's in-flight chat and .pnet file, and archives it", async () => {
	const bridge = recordingBridge();
	const host = fakeHost({
		instances: [instance({ metadata: { netFile: "/work/review.pnet" } }), instance({ instanceId: 2 })],
		snapshots: {
			1: snapshot({
				inFlight: [
					{ id: "op-3", transition: "draft", binding: { pr: 7 } },
					{ id: "op-4", transition: "build", binding: {} },
				],
				pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", conversationId: "conv-3" })],
			}),
		},
	});
	show(host, bridge);
	await waitFor(() => {
		expect(screen.getByRole("tab", { name: "Instances (2)" })).toBeDefined();
	});
	openTab(/Instances/u);
	fireEvent.click(screen.getByRole("button", { name: "review #1" }));
	const detail = screen.getByRole("region", { name: "Instance #1" });
	fireEvent.click(within(await card("In flight op-3")).getByRole("button", { name: "Open Chat" }));
	expect(within(await card("In flight op-4")).queryByRole("button", { name: "Open Chat" })).toBeNull();
	fireEvent.click(within(detail).getByRole("button", { name: "Open .pnet" }));
	expect(bridge.opened).toStrictEqual([
		{ conversation: "conv-3" },
		{ tabType: "fileView", uri: "file:///work/review.pnet" },
	]);
	fireEvent.click(within(detail).getByRole("button", { name: "Archive" }));
	await waitFor(() => {
		expect(host.rpc("archive")).toStrictEqual([{ instanceId: "1" }]);
	});
	expect(screen.queryByRole("region", { name: "Instance #1" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "review #2" }));
	expect(screen.getByText("Loading the instance…")).toBeDefined();
	expect(
		within(screen.getByRole("region", { name: "Instance #2" })).queryByRole("button", { name: "Open .pnet" }),
	).toBeNull();
});

test("standalone, with no bridge, the panel hides Open Chat and Open .pnet", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", conversationId: "conv-3" })],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
		instances: [instance({ metadata: { netFile: "/work/review.pnet" } })],
		snapshots: {
			1: snapshot({
				inFlight: [{ id: "op-3", transition: "draft", binding: {} }],
				pendingOps: [pendingOp({ operationId: "op-3", kind: "agent", conversationId: "conv-3" })],
			}),
		},
	});
	show(host, {});
	expect(within(await card("Operation op-3")).queryByRole("button", { name: "Open Chat" })).toBeNull();
	openTab(/Instances/u);
	fireEvent.click(await screen.findByRole("button", { name: "review #1" }));
	expect(within(await card("In flight op-3")).queryByRole("button", { name: "Open Chat" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Open .pnet" })).toBeNull();
});

test("each push of the inbox feed replaces the inbox and loads the instances again; a lost feed shows offline", async () => {
	const host = fakeHost();
	show(host);
	expect(await screen.findByText("Nothing needs you.")).toBeDefined();
	expect(screen.getByTitle("Inbox feed").textContent).toBe("Connecting…");
	host.state.instances = [instance({ instanceId: 3 })];
	host.push("api/events/inbox", {
		pendingOps: [pendingOp({ operationId: "op-8" })],
		faultedOps: [],
		schedulingFaults: [],
		brokenInstances: [],
		pausedBudgets: [],
	});
	expect(await card("Decision op-8")).toBeDefined();
	expect(screen.getByTitle("Inbox feed").textContent).toBe("Live");
	expect(await screen.findByRole("tab", { name: "Instances (1)" })).toBeDefined();
	host.fail("api/events/inbox");
	expect(screen.getByTitle("Inbox feed").textContent).toBe("Offline");
	host.push("api/events/inbox", {
		pendingOps: "none",
		faultedOps: [],
		schedulingFaults: [],
		brokenInstances: [],
		pausedBudgets: [],
	});
	expect(screen.getByRole("alert").textContent).toContain(
		'The host sent an unexpected answer: "/pendingOps" expected array, got string',
	);
	host.push("api/events/inbox", "{");
	expect(screen.getByRole("alert").textContent).toContain("The host sent text that is not JSON");
});

test("an { ok: false } answer is shown until dismissed, and so are a failed command and a body that is no JSON", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [pendingOp()],
			faultedOps: [],
			schedulingFaults: [],
			brokenInstances: [],
			pausedBudgets: [],
		},
		answers: { "api/alerts": { ok: false, error: "the store is down" } },
	});
	show(host);
	expect((await screen.findByRole("alert")).textContent).toContain("the store is down");
	fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
	expect(screen.queryByRole("alert")).toBeNull();
	host.state.answers = { "api/rpc/decide": { ok: false, error: "op-1 is settled" } };
	fireEvent.click(within(await card("Decision op-1")).getByRole("button", { name: "yes" }));
	expect((await screen.findByRole("alert")).textContent).toContain("op-1 is settled");
	host.state.answers = { "api/rpc/decide": "not json" };
	fireEvent.click(within(await card("Decision op-1")).getByRole("button", { name: "no" }));
	await waitFor(() => {
		expect(screen.getByRole("alert").textContent).toBe(
			"The request to api/rpc/decide failed: SyntaxError: Unexpected token <Dismiss",
		);
	});
});

test("an answer with no { ok } envelope is reported as unexpected", async () => {
	const host = fakeHost({ answers: { "api/instances": [] } });
	show(host);
	expect((await screen.findByRole("alert")).textContent).toContain("The host sent an unexpected answer");
});

test("a failed load of the selected instance is reported", async () => {
	const host = fakeHost({
		instances: [instance()],
		answers: { "api/instances/1": { ok: false, error: "no such instance" } },
	});
	show(host);
	openTab(/Instances/u);
	fireEvent.click(await screen.findByRole("button", { name: "review #1" }));
	expect((await screen.findByRole("alert")).textContent).toContain("no such instance");
});

test("the instances tab says so when no instance runs, and a selected instance with nothing in flight says that", async () => {
	const host = fakeHost();
	show(host);
	openTab(/Instances/u);
	expect(screen.getByText("No net instance runs.")).toBeDefined();
	host.state.instances = [instance()];
	host.state.snapshots = { 1: snapshot() };
	host.push("api/events/inbox", host.state.inbox);
	fireEvent.click(await screen.findByRole("button", { name: "review #1" }));
	expect(await screen.findByText("No operation is in flight.")).toBeDefined();
});

test("defaults to the Antigravity theme, tracks host theme-change polarity, and switches themes", async () => {
	document.documentElement.removeAttribute("data-theme");
	const host = fakeHost();
	show(host);
	const panel = document.querySelector(".control-panel");
	expect(panel?.getAttribute("data-panel-theme")).toBe("antigravity");

	window.dispatchEvent(
		new MessageEvent("message", {
			data: { type: "theme-change", payload: { cssVariables: { "--background": "#111113" } } },
		}),
	);
	await waitFor(() => {
		expect(panel?.getAttribute("data-host-scheme")).toBe("dark");
		expect(document.documentElement.getAttribute("data-theme")).toBe("mocha");
	});

	window.dispatchEvent(
		new MessageEvent("message", {
			data: { type: "theme-change", payload: { cssVariables: { "--background": "rgb(247, 247, 248)" } } },
		}),
	);
	await waitFor(() => {
		expect(panel?.getAttribute("data-host-scheme")).toBe("light");
		expect(document.documentElement.getAttribute("data-theme")).toBe("latte");
	});

	const select = screen.getByRole("combobox", { name: "Theme" });
	fireEvent.change(select, { target: { value: "mocha" } });
	expect(panel?.getAttribute("data-panel-theme")).toBe("mocha");
	expect(document.documentElement.getAttribute("data-theme")).toBe("mocha");

	fireEvent.change(select, { target: { value: "system" } });
	expect(panel?.getAttribute("data-panel-theme")).toBe("system");
	expect(document.documentElement.getAttribute("data-theme")).toBeNull();
});

test("only a faulted scheduler offers retry, fenced by the displayed task ID", async () => {
	const host = fakeHost({
		inbox: {
			pendingOps: [],
			faultedOps: [],
			pausedBudgets: [],
			schedulingFaults: [
				{ instanceId: 4, workflowId: "review", status: { status: "blocked", taskId: 15, blocked: "missing_task" } },
				{
					instanceId: 5,
					workflowId: "build",
					status: { status: "faulted", taskId: 26, reason: "selection failed" },
				},
			],
			brokenInstances: [{ instanceId: 6, workflowId: "ship", message: "missing scheduler" }],
		},
	});
	show(host);
	await screen.findByRole("tab", { name: "Needs You (3)" });
	expect(screen.getByText(/missing scheduler/u)).toBeDefined();
	expect(screen.getByText(/missing_task/u)).toBeDefined();
	expect(screen.getByText(/selection failed/u)).toBeDefined();
	fireEvent.click(screen.getByRole("button", { name: "Retry scheduling" }));
	expect(host.rpc("retryScheduling")).toStrictEqual([{ instanceId: "5", expectedTaskId: 26 }]);
});

test("typed decisions keep the value and note after rejection", async () => {
	const host = fakeHost({
		answers: { "api/rpc/decide": { ok: true, value: { accepted: false, status: "invalid" } } },
	});
	host.state.inbox = {
		...host.state.inbox,
		pendingOps: [
			pendingOp({ allowedVariants: ["publish"], nullAcceptedVariants: [], variantColourNames: { publish: "Item" } }),
		],
	};
	show(host);
	const decision = within(await card("Decision op-1"));
	const note = decision.getByRole<HTMLTextAreaElement>("textbox", { name: "Note for op-1" });
	fireEvent.change(note, { target: { value: "keep this" } });
	const value = decision.getByRole<HTMLInputElement>("textbox", { name: /publish.*Item/u });
	fireEvent.click(decision.getByRole("button", { name: "publish" }));
	expect(host.rpc("decide")).toHaveLength(0);
	fireEvent.change(value, { target: { value: JSON.stringify("ord-2") } });
	fireEvent.click(decision.getByRole("button", { name: "publish" }));
	await screen.findByText(/rejected.*invalid/u);
	expect(note.value).toBe("keep this");
	expect(value.value).toBe(JSON.stringify("ord-2"));
	expect(host.rpc("decide")).toStrictEqual([
		{ instanceId: "1", operationId: "op-1", decision: { variant: "publish", value: "ord-2", note: "keep this" } },
	]);
});
