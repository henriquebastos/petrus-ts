import type { NetLayout, Recording, ViewArc, ViewFrame } from "@petrus/net-view-model";
import type { PlayTimer } from "../src/index.ts";

const produce = { transition: "produce", binding: { order: "o1", slot: "slot" } };

/** Five positions: the empty instance, an ingress of five orders, two occurrences of `produce`, and a late order. */
const frames: readonly ViewFrame[] = [
	{ kind: "initial", label: "Empty instance", at: null, binding: {}, marking: {}, enabled: [], inFlight: [] },
	{
		kind: "external",
		label: "initial-orders",
		at: 0,
		binding: {},
		marking: { orders: ["o1", "o2", "o3", "o4", "o5"], free: ["slot", "slot"] },
		enabled: [produce, { ...produce, binding: { order: "o2", slot: "slot" } }],
		inFlight: [],
	},
	{
		kind: "reserve",
		opId: "produce/1",
		label: "produce",
		at: 1,
		binding: { order: "o1", slot: "slot" },
		marking: { orders: ["o2", "o3", "o4", "o5"], free: ["slot"], busy: [{ slot: "slot", order: "o1" }] },
		enabled: [{ ...produce, binding: { order: "o2", slot: "slot" } }],
		inFlight: [
			{
				opId: "produce/1",
				transition: "produce",
				binding: { order: "o1", slot: "slot" },
				inputs: [
					{ arcId: "order", place: "orders", tokens: ["o1"] },
					{ arcId: "slot", place: "free", tokens: ["slot"] },
				],
			},
		],
		started: ["produce/1"],
	},
	{
		kind: "complete",
		opId: "produce/1",
		variant: "done",
		value: null,
		label: "produce",
		at: 2,
		binding: { order: "o2", slot: "slot" },
		marking: {
			orders: ["o3", "o4", "o5"],
			busy: [
				{ slot: "slot", order: "o1" },
				{ order: "o2", slot: "slot" },
			],
		},
		enabled: [],
		inFlight: [],
		completed: [
			{
				id: "produce/1",
				transition: "produce",
				binding: { order: "o2", slot: "slot" },
				startedAt: 1,
				completedAt: 2,
				inputs: [
					{ arcId: "order", place: "orders", tokens: ["o2"] },
					{ arcId: "slot", place: "free", tokens: ["slot"] },
				],
				tests: [],
				variant: "done",
				value: null,
				outputs: [{ arcId: "busy", place: "busy", tokens: [{ order: "o2", slot: "slot" }] }],
			},
		],
	},
	{
		kind: "external",
		label: "late-order",
		at: 3,
		binding: {},
		marking: {
			orders: ["o3", "o4", "o5", { id: "o6", note: "a late order, too long for one line" }],
			busy: [
				{ slot: "slot", order: "o1" },
				{ order: "o2", slot: "slot" },
			],
		},
		enabled: [],
		inFlight: [],
	},
];

/** The fixture net with the first `count` frames, as a host that has seen only those would pass it. */
export function recordingOf(count: number): Recording {
	return {
		format: "petrus-recording-2",
		source: "UI fixture",
		title: "Producer",
		nodes: [
			{ id: "place:orders", name: "orders", kind: "place", detail: "Order" },
			{ id: "place:free", name: "free", kind: "place", detail: "Slot" },
			{ id: "place:busy", name: "busy", kind: "place", detail: "" },
			{ id: "transition:produce", name: "produce", kind: "transition", detail: "order, slot" },
			{ id: "transition:idle", name: "idle", kind: "transition", detail: "" },
		],
		arcs: [
			{ id: "order", source: "place:orders", target: "transition:produce", label: "order" },
			{ id: "slot", source: "place:free", target: "transition:produce", label: "slot" },
			{ id: "busy", source: "transition:produce", target: "place:busy", label: "expression" },
		],
		frames: frames.slice(0, count),
		committedMarking: {},
		committedInFlight: [],
	};
}

export const testedArcs: readonly ViewArc[] = (
	[
		{ id: "input:produce:0", source: "place:orders", target: "transition:produce", label: "order" },
		{ id: "read:produce:0", kind: "read", source: "place:free", target: "transition:produce", label: "slot, slot" },
		{
			id: "inhibitor:produce:0",
			kind: "inhibitor",
			source: "place:busy",
			target: "transition:produce",
			label: "expression",
		},
		{
			id: "inhibitor:produce:1",
			kind: "inhibitor",
			source: "place:busy",
			target: "transition:produce",
			label: "expression",
		},
	] as const
).map((arc) => ({ ...arc, arcIds: [arc.id] }));

export const layout: NetLayout = {
	positions: {
		"place:orders": { x: 0, y: 0 },
		"place:free": { x: 0, y: 100 },
		"place:busy": { x: 200, y: 0 },
		"transition:produce": { x: 100, y: 0 },
		"transition:idle": { x: 100, y: 200 },
	},
	routes: {},
	inscriptionPoints: {},
};

/** A play timer that a test advances by hand. `intervals` holds the period of each running timer. */
export function manualTimer(): {
	readonly timer: PlayTimer;
	readonly tick: () => void;
	readonly intervals: () => readonly number[];
} {
	const running = new Map<() => void, number>();
	return {
		timer: (milliseconds, tick) => {
			running.set(tick, milliseconds);
			return () => {
				running.delete(tick);
			};
		},
		tick: () => {
			for (const tick of [...running.keys()]) tick();
		},
		intervals: () => [...running.values()],
	};
}

/** jsdom has no layout: React Flow needs a ResizeObserver, and the rail scrolls its current card into view. */
export function installLayoutFakes(): { readonly scrolled: Element[]; readonly restore: () => void } {
	const scrolled: Element[] = [];
	const originalResizeObserver = globalThis.ResizeObserver;
	const originalScrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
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
	Element.prototype.scrollIntoView = function (this: Element): undefined {
		scrolled.push(this);
		return undefined;
	};
	const restore = (): void => {
		globalThis.ResizeObserver = originalResizeObserver;
		if (originalScrollDescriptor !== undefined) {
			Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollDescriptor);
		} else {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	};
	return { scrolled, restore };
}
