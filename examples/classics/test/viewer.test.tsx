// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { Recording } from "@petrus/net-view-model";
import type { PlayTimer } from "@petrus/net-viewer-react";
import { App } from "../viewer/app.tsx";
import { Viewer } from "@petrus/net-viewer-react";

let originalScrollDescriptor: PropertyDescriptor | undefined;
let originalResizeObserver: typeof globalThis.ResizeObserver;

beforeAll(() => {
	// jsdom has no layout. The browser proof checks measured nodes, edges and viewport controls.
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

/** These tests never play, so the timer never ticks. */
const timer: PlayTimer = () => () => undefined;

const recording: Recording = {
	format: "petrus-recording-2",
	source: "UI fixture",
	title: "Producer & consumer",
	nodes: [
		{ id: "place:orders", name: "orders", kind: "place", detail: "Order" },
		{ id: "place:free", name: "free", kind: "place", detail: "Slot" },
		{ id: "transition:produce", name: "produce", kind: "transition", detail: "order, slot" },
	],
	arcs: [
		{ id: "order", source: "place:orders", target: "transition:produce", label: "order" },
		{ id: "slot", source: "place:free", target: "transition:produce", label: "slot" },
	],
	frames: [
		{ kind: "initial", label: "Empty instance", at: null, binding: {}, marking: {}, enabled: [], inFlight: [] },
		{
			kind: "external",
			label: "initial-orders",
			at: 0,
			binding: {},
			marking: { orders: ["first", "first"], free: ["slot", "slot"] },
			enabled: [{ transition: "produce", binding: { order: "first", slot: "slot" } }],
			inFlight: [],
		},
		{
			kind: "complete",
			opId: "produce/2",
			variant: "ok",
			value: null,
			label: "produce",
			at: 1,
			binding: { order: "first" },
			marking: { orders: ["first", { next: "second" }], free: ["slot"] },
			enabled: [],
			inFlight: [],
		},
	],
	committedMarking: { orders: ["first", { next: "second" }], free: ["slot"] },
	committedInFlight: [],
};

test("navigates both history boundaries and preserves duplicate and changed token values", () => {
	render(
		<Viewer
			recording={recording}
			layout={{
				positions: Object.fromEntries(recording.nodes.map((node, i) => [node.id, { x: i * 100, y: 0 }])),
				routes: {},
				inscriptionPoints: {},
			}}
			timer={timer}
			feed={undefined}
			clock={undefined}
		/>,
	);
	fireEvent.click(screen.getByRole("tab", { name: "Node" }));
	expect(screen.queryByRole("list", { name: "Token values" })).toBeNull();
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:orders" } });
	expect(within(screen.getByRole("list", { name: "Token values" })).getAllByText('"first"')).toHaveLength(2);
	fireEvent.click(screen.getByRole("button", { name: "Next frame" }));
	expect(within(screen.getByRole("list", { name: "Token values" })).getByText(/"next": "second"/)).toBeDefined();
	expect(screen.getByRole("button", { name: "Next frame" })).toHaveProperty("disabled", true);
	fireEvent.click(screen.getByRole("button", { name: "Previous frame" }));
	expect(within(screen.getByRole("list", { name: "Token values" })).queryByText(/"next": "second"/)).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "First frame" }));
	expect(screen.getByText("This place has no tokens.")).toBeDefined();
	expect(screen.getByRole("button", { name: "Previous frame" })).toHaveProperty("disabled", true);
	fireEvent.click(screen.getByRole("button", { name: "Final frame" }));
	expect(screen.getByRole("button", { name: "Final frame" })).toHaveProperty("disabled", true);
	fireEvent.click(screen.getByRole("button", { name: "Go to frame 1: initial-orders" }));
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "transition:produce" } });
	const inspector = within(screen.getByRole("complementary", { name: "Node inspector" }));
	expect(inspector.getByText("Enabled bindings")).toBeDefined();
	expect(inspector.getByText(/"slot": "slot"/)).toBeDefined();
	fireEvent.change(screen.getByLabelText("Selected node"), { target: { value: "place:free" } });
	expect(within(screen.getByRole("list", { name: "Token values" })).getAllByText('"slot"')).toHaveLength(2);
	fireEvent.click(screen.getByRole("tab", { name: "Run history" }));
	const orders = document.querySelector('[data-id="place:orders"]');
	if (orders === null) throw new Error("The orders node was not rendered");
	fireEvent.click(orders);
	expect(screen.getByRole("heading", { name: "orders" })).toBeDefined();
});

test("loads a validated recording after a failed request and an explicit retry", async () => {
	let attempts = 0;
	const request: typeof fetch = () =>
		Promise.resolve(++attempts === 1 ? new Response("unavailable", { status: 503 }) : Response.json(recording));
	render(<App request={request} timer={timer} />);
	expect(screen.getByText("Loading the recorded run…")).toBeDefined();
	expect((await screen.findByRole("alert")).textContent).toContain("503");
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(await screen.findByRole("heading", { name: "Producer & consumer" })).toBeDefined();
	fireEvent.change(screen.getByLabelText("Example net"), { target: { value: "dining.json" } });
	expect(await screen.findByRole("heading", { name: "Producer & consumer" })).toBeDefined();
	expect(attempts).toBe(3);
});

test("rejects an invalid recording rather than showing an empty net", async () => {
	render(<App request={() => Promise.resolve(Response.json({ frames: [] }))} timer={timer} />);
	expect((await screen.findByRole("alert")).textContent).toContain("invalid format");
	expect(screen.queryByRole("navigation", { name: "Frame timeline" })).toBeNull();
});

test("an aborted request cannot replace a newer recording with its error", async () => {
	const pending = Promise.withResolvers<Response>();
	const { rerender } = render(<App request={() => pending.promise} timer={timer} />);
	rerender(<App request={() => Promise.resolve(Response.json(recording))} timer={timer} />);
	expect(await screen.findByRole("heading", { name: recording.title })).toBeDefined();
	await act(async () => {
		pending.reject(new Error("stale request"));
		await Promise.resolve();
	});
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("heading", { name: recording.title })).toBeDefined();
});
