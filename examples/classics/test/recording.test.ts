import fc from "fast-check";
import type { Net, Place, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import { expect, test } from "vitest";
import { recordProducerConsumer } from "../src/record-producer-consumer.ts";
import { recordDiningPhilosophers } from "../src/record-dining-philosophers.ts";
import { recordRun } from "../src/record-run.ts";
import { initialMarking, orderProcess, orderProcessHandlers } from "../src/order-process.ts";
import { readRecording, projectNet } from "@petrus/net-view-model";

test("records plain transitions and handlers as separate reservation and completion revisions", async () => {
	const recording = await recordRun(
		"Order",
		orderProcess,
		orderProcessHandlers({
			reserve: () => Promise.resolve(true),
			charge: () => Promise.resolve(true),
			undo: () => Promise.resolve(),
		}),
		initialMarking(["o1"]),
		{ now: () => 0 },
	);
	expect(recording.committedMarking).toStrictEqual({ Done: [["o1", "shipped"]] });
	expect(recording.committedInFlight).toStrictEqual([]);
	expect(recording.frames.at(-1)?.marking).toStrictEqual(recording.committedMarking);
	expect(recording.nodes.some(({ name }) => name.includes(":"))).toBe(false);
	expect(recording.nodes.filter(({ kind }) => kind === "transition").map(({ name }) => name)).toStrictEqual([
		"Split",
		"Ship",
	]);
	expect(recording.nodes.filter(({ kind }) => kind === "handler").map(({ name }) => name)).toStrictEqual([
		"CheckStock",
		"Charge",
		"Undo",
	]);
	expect(recording.frames.flatMap((frame) => frame.started ?? [])).toHaveLength(4);
	expect(recording.frames.filter(({ kind }) => kind === "reserve")).toHaveLength(3);
	expect(recording.frames.filter(({ kind }) => kind === "complete")).toHaveLength(4);
	expect(recording.frames.some((frame) => frame.inFlight.some(({ transition }) => transition === "CheckStock"))).toBe(
		true,
	);
});

test("records dining philosophers through the same replay contract", async () => {
	let time = 0;
	const recording = await recordDiningPhilosophers({ now: () => time++ });
	expect(recording.frames.at(-1)?.marking).toStrictEqual(recording.committedMarking);
	expect(recording.committedMarking.fed?.slice().sort()).toStrictEqual(["p0", "p1", "p2", "p3", "p4"]);
	expect(recording.committedMarking.forks?.slice().sort()).toStrictEqual(["f0", "f1", "f2", "f3", "f4"]);
	expect(recording.frames.flatMap((frame) => frame.started ?? [])).toHaveLength(5);
	expect(recording.frames.filter(({ kind }) => kind === "complete")).toHaveLength(5);
	expect(recording.nodes.some(({ name }) => name.includes(":"))).toBe(false);
	expect(recording.nodes.find(({ name }) => name === "eat")?.kind).toBe("handler");
});

test("records real handler runs with conserved slots and the committed final tokens", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 3 }), async (orders, capacity) => {
			let time = 0;
			const recording = await recordProducerConsumer(orders, capacity, { now: () => time++ });
			expect(readRecording(JSON.parse(JSON.stringify(recording)))).toStrictEqual(recording);
			expect(recording.nodes.filter(({ kind }) => kind === "place")).toHaveLength(4);
			expect(recording.nodes.filter(({ kind }) => kind === "transition")).toHaveLength(0);
			expect(recording.nodes.filter(({ kind }) => kind === "handler")).toHaveLength(2);
			expect(recording.frames.flatMap((frame) => frame.started ?? [])).toHaveLength(orders * 2);
			expect(recording.frames.filter(({ kind }) => kind === "complete")).toHaveLength(orders * 2);
			expect(recording.frames.filter(({ kind }) => kind === "initial")).toHaveLength(1);
			const final = {
				free: Array.from({ length: capacity }, () => "slot"),
				used: Array.from({ length: orders }, (_, index) => `item ${String(index + 1)}`),
			};
			expect(recording.committedMarking).toStrictEqual(final);
			expect(recording.frames.at(-1)?.marking).toStrictEqual(final);
			for (const frame of recording.frames.slice(1)) {
				const count = (place: string): number => frame.marking[place]?.length ?? 0;
				const inFlight = (handler: string): number =>
					frame.inFlight.filter(({ transition }) => transition === handler).length;
				expect(count("free") + inFlight("produce") + count("buffer") + inFlight("consume")).toBe(capacity);
				expect(count("orders") + inFlight("produce") + count("buffer") + inFlight("consume") + count("used")).toBe(
					orders,
				);
			}
		}),
		{ numRuns: 12 },
	);
});

const place: Place = { id: placeId("same"), colourSet: { name: "JSON", contains: () => true } };
const transition: Transition<"x"> = {
	id: transitionId("same"),
	variables: { x: place.colourSet },
	guard: () => true,
	inputs: [{ place, variables: ["x"] }],
	outputs: [{ place, expression: ({ x }) => [{ previous: x }] }],
};
const permit = { id: placeId("permit"), colourSet: place.colourSet };
const net: Net = {
	places: [place, permit],
	transitions: [{ ...transition, inputs: [...transition.inputs, { place: permit, expression: () => [null] }] }],
};

test("replay preserves duplicate token values and equal-count replacements", async () => {
	const token = fc.oneof(
		fc.string(),
		fc.integer(),
		fc.boolean(),
		fc.constant(null),
		fc.array(fc.integer()),
		fc.record({ left: fc.integer(), right: fc.array(fc.string()) }),
	);
	await fc.assert(
		fc.asyncProperty(token, async (value) => {
			const { frames } = await recordRun(
				"Replace",
				net,
				[],
				{ [place.id]: [value, value], [permit.id]: [null] },
				{ now: () => 0 },
			);
			expect(frames[0]?.marking.same).toEqual([value, value]);
			expect(frames[1]?.marking.same).toEqual([value]);
			expect(frames[2]?.marking.same).toEqual([value, { previous: value }]);
			expect(frames[2]?.binding).toEqual({ x: value });
		}),
		{ numRuns: 20 },
	);
});

test("projection preserves parallel arcs and separates place IDs from transition IDs", () => {
	const projected = projectNet({
		places: [place],
		transitions: [{ ...transition, inputs: [...transition.inputs, { place, expression: () => [] }] }],
	});
	const ids = projected.nodes.map(({ id }) => id);
	expect(new Set(ids).size).toBe(2);
	expect(projected.arcs.map(({ label }) => label)).toStrictEqual(["x", "expression", "expression"]);
	expect(new Set(projected.arcs.map(({ id }) => id)).size).toBe(3);
	expect(projected.arcs.every(({ source, target }) => ids.includes(source) && ids.includes(target))).toBe(true);
});

test("a cold completion carries the consumed tokens without an earlier frame", async () => {
	const run = await recordRun("Cold", net, [], { [place.id]: ["first"], [permit.id]: [null] }, { now: () => 0 });
	const last = run.frames.at(-1);
	if (last === undefined) throw new Error("missing completion");
	const cold = readRecording({ ...run, frames: [last] });
	expect(cold.frames[0]?.completed).toMatchObject([
		{
			transition: "same",
			inputs: [
				{ place: "same", tokens: ["first"] },
				{ place: "permit", tokens: [null] },
			],
			outputs: [{ place: "same", tokens: [{ previous: "first" }] }],
		},
	]);
});
