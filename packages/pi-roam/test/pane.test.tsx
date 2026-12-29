// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Recording } from "@petrus/net-view-model";
import type { Request, RunPort } from "../web/pane.tsx";
import { Pane } from "../web/pane.tsx";

const recording: Recording = {
	format: "petrus-recording-2",
	title: "Check a change",
	source: "review.pnet",
	nodes: [{ id: "handler:review", name: "review", kind: "handler", detail: "Review the patch" }],
	arcs: [],
	frames: [
		{ kind: "initial", label: "New", at: null, enabled: [], marking: {}, binding: {}, inFlight: [] },
		{ kind: "external", label: "Check", at: 1, enabled: [], marking: {}, binding: {}, inFlight: [] },
	],
	committedMarking: {},
	committedInFlight: [],
};
const human = {
	id: "vote",
	node: "handler:review",
	kind: "human",
	abortable: false,
	options: [{ variant: "yes", label: "Publish" }],
};
const script = {
	id: "check",
	node: "handler:review",
	kind: "script",
	conversationId: "specialist",
	script: {
		input: '{"revision":"first"}',
		code: "return tools.inspect('<button>ok</button>')",
		allowedTools: ["repo.read"],
		timeoutMs: 2300,
		state: "waiting",
	},
};
const view = {
	recording,
	used: 3,
	limit: 5,
	status: "waiting",
	pending: [human, script],
	artifacts: [{ operation: "first-review", reference: "javascript:wrong()", summary: "<img src=bad> Partial review" }],
};
const port: RunPort = {
	list: () =>
		Promise.resolve(
			JSON.stringify([
				{ run: "first", title: "Check" },
				{ run: "second", title: "Check" },
			]),
		),
	inspect: () => Promise.resolve(JSON.stringify(view)),
	send: undefined,
};

beforeEach(() => {
	// React Flow measures the canvas. jsdom has no layout.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe(): undefined {
				return undefined;
			}
			unobserve(): undefined {
				return undefined;
			}
			disconnect(): undefined {
				return undefined;
			}
		},
	);
	Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
});
afterEach(() => {
	cleanup();
	Reflect.deleteProperty(Element.prototype, "scrollIntoView");
	vi.unstubAllGlobals();
});

function mount(overrides: Partial<RunPort>): HTMLElement {
	const { container } = render(
		<Pane port={{ ...port, ...overrides }} sharing={(run) => <span>Share {run ?? "here"}</span>} />,
	);
	const root = container.querySelector("[data-petrus-pane]")?.shadowRoot;
	expect(root?.adoptedStyleSheets.length).toBeGreaterThan(0);
	const pane = root?.firstElementChild;
	if (!(pane instanceof HTMLElement)) throw new Error("No pane in the shadow root");
	return pane;
}

test("the pane shows partial reports as text and sends a live decision to the selected run", async () => {
	const sent: Request[] = [];
	const pane = mount({
		send: (request) => {
			sent.push(request);
			return Promise.resolve("accepted");
		},
	});
	const ui = within(pane);
	fireEvent.change(await ui.findByLabelText("Run"), { target: { value: "second" } });
	fireEvent.click(await ui.findByRole("tab", { name: /Pending/u }));
	expect(ui.getByLabelText("Reports").textContent).toContain("<img src=bad> Partial review");
	expect(ui.getByLabelText("Reports").textContent).toContain("javascript:wrong()");
	expect(pane.querySelector("img, a[href^='javascript:']")).toBeNull();
	expect(ui.getAllByText("Abort")).toHaveLength(1);
	expect(pane.textContent).toContain("3 / 5 starts");
	expect(pane.textContent).toContain("may have gaps");
	fireEvent.click(ui.getByLabelText("Previous frame"));
	expect(ui.queryByText("Publish")).toBeNull();
	expect(ui.queryByText("Grant")).toBeNull();
	expect(ui.queryByText("Share second")).toBeNull();
	fireEvent.click(ui.getByText("Go live"));
	fireEvent.change(ui.getByLabelText("Decision note for vote"), { target: { value: "  ready " } });
	fireEvent.click(ui.getByText("Publish"));
	expect(sent).toStrictEqual([{ run: "second", operation: "vote", action: "decide", variant: "yes", note: "ready" }]);
	expect(await ui.findByText(/accepted/iu)).toBeDefined();
});

test("a grant identifies the operation, binding, script, target, tools and timeout before submission", async () => {
	const sent: Request[] = [];
	const concurrent = { ...script, id: "check-next", script: { ...script.script, input: '{"revision":"<next>"}' } };
	const pane = mount({
		inspect: () => Promise.resolve(JSON.stringify({ ...view, pending: [script, concurrent] })),
		send: (request) => {
			sent.push(request);
			return Promise.resolve("Already claimed");
		},
	});
	const ui = within(pane);
	const requests = await ui.findByLabelText("Script requests");
	const first = within(requests).getByRole("article", { name: "Operation check" });
	expect(first.textContent).toContain(script.script.input);
	const second = within(requests).getByRole("article", { name: "Operation check-next" });
	for (const text of ["check-next", concurrent.script.input, script.script.code, "specialist", "repo.read", "2300 ms"])
		expect(second.textContent).toContain(text);
	expect(sent).toStrictEqual([]);
	fireEvent.click(within(second).getByRole("button", { name: "Grant" }));
	expect(sent).toStrictEqual([{ run: "first", action: "grant", operation: "check-next" }]);
	expect(await ui.findByText("Already claimed")).toBeDefined();
});

test("a reader can inspect a run without granting, aborting or deciding", async () => {
	const ui = within(mount({}));
	fireEvent.click(await ui.findByRole("tab", { name: /Pending/u }));
	expect(ui.getByText(script.script.code)).toBeDefined();
	expect(ui.queryByRole("button", { name: /Grant|Abort|Publish/u })).toBeNull();
});

test("the pane removes controls after a failed poll and stops reading on unmount", async () => {
	const reads: AbortSignal[] = [];
	const ui = within(
		mount({
			inspect: (_run, signal) => {
				reads.push(signal);
				if (reads.length === 1) return Promise.resolve(JSON.stringify({ ...view, status: "idle" }));
				return Promise.reject(new Error("Inspection refused"));
			},
			send: () => Promise.resolve("accepted"),
		}),
	);
	expect(await ui.findByText("Grant")).toBeDefined();
	expect(ui.getByText("Scheduler: idle")).toBeDefined();
	expect(ui.getByText("2 pending")).toBeDefined();
	expect(await ui.findByText("Inspection refused", {}, { timeout: 3000 })).toBeDefined();
	expect(ui.queryByText("Grant")).toBeNull();
	cleanup();
	expect(reads[1]?.aborted).toBe(true);
});

test("a late inspection cannot replace the selected run or supply its actions", async () => {
	const late = Promise.withResolvers<string>();
	let first: AbortSignal | undefined;
	const ui = within(
		mount({
			inspect: (run, signal) => {
				if (run === "first") {
					first = signal;
					return late.promise;
				}
				return Promise.resolve(JSON.stringify({ ...view, pending: [human] }));
			},
			send: () => Promise.resolve("accepted"),
		}),
	);
	await waitFor(() => {
		expect(first).toBeDefined();
	});
	fireEvent.change(ui.getByLabelText("Run"), { target: { value: "second" } });
	expect(first?.aborted).toBe(true);
	late.resolve(JSON.stringify(view));
	expect(await ui.findByText("Share second")).toBeDefined();
	expect(ui.queryByText("Grant")).toBeNull();
});

test("the pane offers sharing without a local run", async () => {
	const ui = within(mount({ list: () => Promise.resolve("[]") }));
	expect(await ui.findByText("Share here")).toBeDefined();
});

test.each([
	{ ...view, recording: { ...recording, frames: [] } },
	{ ...view, pending: [{ ...script, conversationId: undefined }] },
	{ ...view, pending: [{ ...script, script: { ...script.script, input: undefined } }] },
	{ ...view, used: "lots" },
])("the pane rejects invalid run data before rendering controls ($#)", async (data) => {
	const ui = within(
		mount({ inspect: () => Promise.resolve(JSON.stringify(data)), send: () => Promise.resolve("accepted") }),
	);
	expect(await ui.findByRole("alert")).toBeDefined();
	expect(ui.queryByText("Grant")).toBeNull();
});

test("a refused abort names the operation and leaves its controls available", async () => {
	const sent: Request[] = [];
	const ui = within(
		mount({
			inspect: () => Promise.resolve(JSON.stringify({ ...view, pending: [script] })),
			send: (request) => {
				sent.push(request);
				return Promise.reject(new Error("Abort refused"));
			},
		}),
	);
	fireEvent.click(await ui.findByRole("tab", { name: /Pending/u }));
	fireEvent.click(ui.getByText("Abort"));
	expect(sent).toStrictEqual([{ run: "first", operation: "check", action: "abort" }]);
	expect(await ui.findByText("Abort refused")).toBeDefined();
	expect(ui.getByText("Abort")).toBeDefined();
});

test("the pane shows a granted or claimed script without offering a second grant", async () => {
	const pending = ["granted", "claimed"].map((state) => ({
		...script,
		id: state,
		script: { ...script.script, state },
	}));
	const ui = within(
		mount({
			inspect: () => Promise.resolve(JSON.stringify({ ...view, pending })),
			send: () => Promise.resolve("accepted"),
		}),
	);
	const scripts = await ui.findByLabelText("Script requests");
	expect(scripts.textContent).toContain("granted");
	expect(scripts.textContent).toContain("claimed");
	expect(ui.queryByText("Grant")).toBeNull();
});

test("a malformed run list never starts an inspection", async () => {
	let reads = 0;
	const ui = within(
		mount({
			list: () => Promise.resolve('[{"run":"invalid"}]'),
			inspect: () => {
				reads += 1;
				return Promise.resolve("");
			},
		}),
	);
	expect(await ui.findByRole("alert")).toBeDefined();
	expect(reads).toBe(0);
});

test("a missing graph node prevents actions on a layout the pane cannot draw", async () => {
	const arcs = [{ id: "publish", source: "handler:review", target: "place:missing", label: "patch" }];
	const ui = within(
		mount({
			inspect: () => Promise.resolve(JSON.stringify({ ...view, recording: { ...recording, arcs } })),
			send: () => Promise.resolve("accepted"),
		}),
	);
	expect((await ui.findByRole("alert")).textContent).toContain("place:missing");
	expect(ui.queryByText("Grant")).toBeNull();
});

test("an unchanged poll preserves the cursor and playback restores controls only at the live frame", async () => {
	let reads = 0;
	const ui = within(
		mount({
			inspect: (run, signal) => {
				reads += 1;
				return port.inspect(run, signal);
			},
			send: () => Promise.resolve("accepted"),
		}),
	);
	fireEvent.click(await ui.findByLabelText("Previous frame"));
	await expect.poll(() => reads, { timeout: 3000 }).toBeGreaterThan(1);
	expect(ui.queryByText("Grant")).toBeNull();
	fireEvent.click(ui.getByLabelText("Play"));
	expect(ui.queryByText("Grant")).toBeNull();
	expect(await ui.findByText("Grant", {}, { timeout: 3000 })).toBeDefined();
});

test("an incompatible run explains how to start over without reading or operating it", async () => {
	const inspect = vi.fn(port.inspect);
	const ui = within(
		mount({
			list: () =>
				Promise.resolve(
					JSON.stringify([
						{ run: "old", title: "Incompatible workflow", incompatibleVersion: 2 },
						{ run: "new", title: "Review" },
					]),
				),
			inspect,
		}),
	);
	const select = await ui.findByLabelText("Run");
	expect((await ui.findByRole("alert")).textContent).toContain("execution version 2");
	expect(inspect).not.toHaveBeenCalled();
	expect(ui.queryByText("Share old")).toBeNull();
	fireEvent.change(select, { target: { value: "new" } });
	expect(await ui.findByText("Share new")).toBeDefined();
});
