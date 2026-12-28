import { fc, test } from "@fast-check/vitest";
import { placeId, reserveTransition, transitionId } from "@petrus/petri-net";
import { expect } from "vitest";
import type { Recording, ViewArc, ViewCompletedFiring, ViewFrame, ViewInFlight } from "../src/index.ts";
import { applyLive, hasValidTestEvidence, projectNet, readLiveMessage, readRecording } from "../src/index.ts";

const read = { arcId: "read:dispatch:0", kind: "read", place: "approval", tokens: ["accepted"] } as const;
const inhibitor = { arcId: "inhibitor:dispatch:0", kind: "inhibitor", place: "hold", tokens: [] } as const;
const tests = [read, inhibitor];
const reservation = {
	transition: "dispatch",
	binding: { order: 1 },
	startedAt: 2,
	inputs: [{ arcId: "input:dispatch:0", place: "order", tokens: [1] }],
};
const active: ViewInFlight = { ...reservation, opId: "dispatch/1", tests };
const completed: ViewCompletedFiring = {
	...reservation,
	id: "dispatch/1",
	tests,
	completedAt: 9,
	variant: "done",
	value: null,
	outputs: [],
};
const frame: ViewFrame = {
	kind: "complete",
	label: "dispatch",
	opId: completed.id,
	at: 9,
	binding: completed.binding,
	variant: completed.variant,
	value: null,
	marking: { hold: [1] },
	enabled: [],
	inFlight: [],
	completed: [completed],
};
const recording: Recording = {
	format: "petrus-recording-2",
	title: "Orders",
	source: "test",
	nodes: [
		{ id: "place:order", name: "order", kind: "place", detail: "Order" },
		{ id: "place:approval", name: "approval", kind: "place", detail: "Approval" },
		{ id: "place:hold", name: "hold", kind: "place", detail: "Order" },
		{ id: "handler:dispatch", name: "dispatch", kind: "handler", detail: "order", variants: ["done"] },
	],
	arcs: [
		{ id: "input:dispatch:0", source: "place:order", target: "handler:dispatch", label: "order" },
		{ id: "input:dispatch:1", source: "place:order", target: "handler:dispatch", label: "expression" },
		{ id: "input:dispatch:2", source: "place:approval", target: "handler:dispatch", label: "expression" },
		{ id: "output:dispatch:done:0", source: "handler:dispatch", target: "place:hold", label: "done" },
		...tests.map(({ arcId, kind, place }) => ({
			id: arcId,
			arcIds: [arcId],
			kind,
			source: `place:${place}`,
			target: "handler:dispatch",
			label: "expression",
		})),
	],
	frames: [frame],
	committedInFlight: [],
	committedMarking: frame.marking,
};

test.prop([fc.string(), fc.array(fc.boolean(), { minLength: 1 }), fc.array(fc.boolean())])(
	"a projected graph accepts the reservation tests exactly once each, even for an empty token list",
	(name, reads, inhibitors) => {
		const place = { id: placeId(name), colourSet: { name: "Number", contains: Number.isInteger } };
		const transition = {
			id: transitionId(name),
			variables: {},
			guard: () => true,
			inputs: [{ place, expression: () => [1] }],
			reads: reads.map((present) => ({ place, expression: () => (present ? [1] : []) })),
			inhibitors: inhibitors.map((absent) => ({ place, expression: () => (absent ? [2] : []) })),
			outputs: [],
		};
		const graph = projectNet({ places: [place], transitions: [transition] });
		const result = reserveTransition(transition, {}, { [place.id]: [1, ...reads.map(() => 1)] });
		if (!result.ok) throw new Error("expected an enabled binding");
		const { inputs, tests } = result.value;
		const firing = { opId: `${name}/1`, transition: name, binding: {}, inputs, tests };
		expect(hasValidTestEvidence([], graph, [firing])).toBe(true);
		expect(hasValidTestEvidence([], graph, [{ ...firing, tests: tests.slice(1) }])).toBe(false);
	},
);

function rejectsRecording(value: unknown): void {
	expect(() => readRecording(value)).toThrow(TypeError);
	expect(() => readLiveMessage({ type: "recording", instance: "orders", recording: value })).toThrow(TypeError);
}

test.each([
	["wrong ID", [{ ...read, arcId: "read:dispatch:1" }, inhibitor]],
	["wrong place", [read, { ...inhibitor, place: "order" }]],
	["wrong kind", [{ ...read, kind: "inhibitor" }, inhibitor]],
	["reversed order", [inhibitor, read]],
	["missing test", [read]],
	["extra test", [...tests, { ...inhibitor, arcId: "inhibitor:dispatch:1" }]],
	["malformed tokens", [{ ...read, tokens: "accepted" }, inhibitor]],
])("rejects completed test evidence with %s", (_case, evidence) => {
	rejectsRecording({ ...recording, frames: [{ ...frame, completed: [{ ...completed, tests: evidence }] }] });
});

test("rejects unknown places, noncanonical IDs and aliased test edges in the graph", () => {
	const edges = recording.arcs;
	const changedRead = (fields: Partial<ViewArc>): readonly ViewArc[] =>
		edges.map((arc) => (arc.kind === "read" ? { ...arc, ...fields } : arc));
	rejectsRecording({ ...recording, arcs: changedRead({ source: "place:missing" }) });
	rejectsRecording({ ...recording, arcs: changedRead({ target: "place:order" }) });
	rejectsRecording({ ...recording, arcs: changedRead({ arcIds: [read.arcId, inhibitor.arcId] }) });
	rejectsRecording({ ...recording, arcs: changedRead({ id: "read:dispatch:1", arcIds: ["read:dispatch:1"] }) });
	rejectsRecording({ ...recording, arcs: edges.toReversed() });
	const alias = edges.map((arc) => (arc.kind === undefined ? { ...arc, arcIds: [read.arcId] } : arc));
	rejectsRecording({ ...recording, arcs: alias });
});

test("checks active and committed evidence against the graph, including a missing tests field", () => {
	const missing = { ...reservation, opId: active.opId };
	const reserve = {
		kind: "reserve",
		label: "dispatch",
		opId: active.opId,
		at: 2,
		binding: active.binding,
		marking: {},
		enabled: [],
		started: [active.opId],
		inFlight: [missing],
	};
	rejectsRecording({ ...recording, frames: [reserve] });
	rejectsRecording({ ...recording, committedInFlight: [missing] });
	expect(readRecording({ ...recording, committedInFlight: [active] })).toStrictEqual({
		...recording,
		committedInFlight: [active],
	});
});

test("a read prefix does not turn an ordinary arc into a test", () => {
	const id = "read:input:0";
	const input = { id, source: "place:order", target: "transition:read", label: "order" };
	const inFlight = [
		{
			opId: "read/1",
			transition: "read",
			binding: { order: 1 },
			inputs: [{ arcId: id, place: "order", tokens: [1] }],
			tests: [],
		},
	];
	const frames = [{ ...frame, inFlight }];
	const nodes = [...recording.nodes, { id: "transition:read", name: "read", kind: "transition", detail: "order" }];
	const value = { ...recording, frames, nodes, arcs: [...recording.arcs, input] };
	expect(readRecording(value)).toStrictEqual(value);
	const message = { type: "frames", from: 1, frames, committedInFlight: inFlight, committedMarking: {} };
	expect(readLiveMessage(message)).toStrictEqual(message);
});

test("rejects evidence as movement and tests on source completions", () => {
	const movement = { arcId: read.arcId, place: read.place, tokens: read.tokens };
	for (const field of ["inputs", "outputs"]) {
		rejectsRecording({ ...recording, frames: [{ ...frame, completed: [{ ...completed, [field]: [movement] }] }] });
	}
	const external = {
		kind: "external",
		label: "dispatch",
		at: 9,
		binding: {},
		marking: {},
		enabled: [],
		inFlight: [],
		completed: [completed],
	};
	rejectsRecording({ ...recording, frames: [external] });
});

test("checks IDs before a live update and checks the held graph before appending", () => {
	const view = applyLive(null, { type: "recording", instance: "orders", recording });
	if (view === "resync") throw new Error("expected the initial recording");
	const update = { type: "frames", from: 1, frames: [frame], committedMarking: {}, committedInFlight: [] } as const;
	const reversed = { ...active, tests: [inhibitor, read] };
	expect(() => readLiveMessage({ ...update, committedInFlight: [reversed] })).toThrow(TypeError);
	const wrongPlace = { ...active, tests: [{ ...read, place: "hold" }, inhibitor] };
	const mismatch = readLiveMessage({ ...update, committedInFlight: [wrongPlace] });
	expect(applyLive(view, mismatch)).toBe("resync");
	expect(
		applyLive(null, {
			type: "recording",
			instance: "orders",
			recording: { ...recording, committedInFlight: [wrongPlace] },
		}),
	).toBe("resync");
	expect(applyLive(view, { ...update, frames: [{ ...frame, completed: [{ ...completed, tests: [] }] }] })).toBe(
		"resync",
	);
	expect(applyLive(view, update)).not.toBe("resync");
});

const update = { type: "frames", from: 1, committedMarking: {}, committedInFlight: [] };

test("a tested firing must consume a token even when the test checks an empty token list", () => {
	const empty = { ...reservation.inputs[0], tokens: [] };
	for (const inputs of [[], [empty]]) {
		const inFlight = [{ ...active, inputs }];
		const frames = [{ ...frame, completed: [{ ...completed, inputs }] }];
		rejectsRecording({ ...recording, committedInFlight: inFlight });
		rejectsRecording({ ...recording, frames });
		expect(() => readLiveMessage({ ...update, frames })).toThrow(TypeError);
	}
	const absentInputs = { opId: active.opId, transition: active.transition, binding: active.binding, tests };
	rejectsRecording({ ...recording, committedInFlight: [absentInputs] });
	const both = {
		...active,
		inputs: [...reservation.inputs, { arcId: "input:dispatch:1", place: "order", tokens: [] }],
	};
	expect(hasValidTestEvidence([], recording, [both])).toBe(true);
});

test("tested firings can skip an empty input expression but cannot invent, repeat or reorder movements", () => {
	const first = { arcId: "input:dispatch:0", place: "order", tokens: [1] };
	const last = { arcId: "input:dispatch:2", place: "approval", tokens: ["accepted"] };
	const valid = { ...recording, committedInFlight: [{ ...active, inputs: [first, last] }] };
	expect(readRecording(valid)).toStrictEqual(valid);
	for (const inputs of [
		[{ arcId: "output:dispatch:done:0", place: "hold", tokens: [1] }],
		[{ ...first, place: "approval" }],
		[{ ...first, arcId: "input:other:0" }],
		[{ ...first, arcId: "input:dispatch:3" }],
		[last, first],
		[first, first],
	]) {
		rejectsRecording({ ...recording, committedInFlight: [{ ...active, inputs }] });
		rejectsRecording({ ...recording, frames: [{ ...frame, completed: [{ ...completed, inputs }] }] });
	}
});

test("a claimed input must point from its place to the tested transition", () => {
	for (const patch of [
		{ source: "handler:dispatch", target: "place:order" },
		{ target: "transition:other" },
		{ arcIds: ["output:dispatch:done:0"] },
	]) {
		const arcs = recording.arcs.map((arc) => (arc.id === "input:dispatch:0" ? { ...arc, ...patch } : arc));
		rejectsRecording({ ...recording, arcs });
	}
});

test("a variable read checks the original binding, not a label or the current marking", () => {
	const arcs = recording.arcs.map((arc) => (arc.kind === "read" ? { ...arc, readVariables: ["status, code"] } : arc));
	const binding = { "status, code": "accepted" };
	const frames = [{ ...frame, binding, completed: [{ ...completed, binding }] }];
	const valid = { ...recording, arcs, frames };
	expect(readRecording(valid)).toStrictEqual(valid);
	rejectsRecording({ ...valid, committedInFlight: [active] });
	const denied = { "status, code": "denied" };
	rejectsRecording({
		...valid,
		frames: [{ ...frame, binding: denied, completed: [{ ...completed, binding: denied }] }],
	});
	for (const kind of [undefined, "inhibitor"]) {
		rejectsRecording({
			...valid,
			arcs: arcs.map((arc) => (arc.kind === kind ? { ...arc, readVariables: [] } : arc)),
		});
	}
});

test("a source completion has neither input movements nor tests", () => {
	const source = { ...completed, transition: "submit", id: "submit/1", tests: [] };
	const external = {
		kind: "external",
		label: "submit",
		at: 9,
		binding: {},
		marking: {},
		enabled: [],
		inFlight: [],
		completed: [source],
	};
	rejectsRecording({ ...recording, frames: [external] });
	expect(() => readLiveMessage({ ...update, frames: [external] })).toThrow(TypeError);
	const nodes = [
		...recording.nodes,
		{ id: "transition:submit", kind: "transition", name: "submit", detail: "", source: true },
	];
	rejectsRecording({ ...recording, nodes, frames: [{ ...frame, completed: [source] }] });
});

test("a graphless live frame rejects movement on another firing's test arc", () => {
	const movement = { arcId: read.arcId, place: read.place, tokens: read.tokens };
	const other = { opId: "audit/2", transition: "audit", binding: {}, inputs: [movement], tests: [] };
	const frames = [{ ...frame, inFlight: [other] }];
	expect(() => readLiveMessage({ ...update, frames })).toThrow(TypeError);
	expect(() => readLiveMessage({ ...update, frames: [], committedInFlight: [other, active] })).toThrow(TypeError);
});

test("a live update shares test IDs across its frames and committed firings", () => {
	const movement = { arcId: inhibitor.arcId, place: inhibitor.place, tokens: [1] };
	const other = { opId: "audit/2", transition: "audit", binding: {}, inputs: [movement], tests: [] };
	const budget = { kind: "budget", label: "budget", at: 10, binding: {}, marking: {}, enabled: [], inFlight: [other] };
	expect(() => readLiveMessage({ ...update, frames: [budget, frame] })).toThrow(TypeError);
	expect(() => readLiveMessage({ ...update, frames: [budget], committedInFlight: [active] })).toThrow(TypeError);
	expect(() => readLiveMessage({ ...update, frames: [frame], committedInFlight: [other] })).toThrow(TypeError);
});

const binding = { status: "accepted", order: { number: 1, items: ["box"] } };
const boundGraph: Recording = {
	...recording,
	arcs: recording.arcs.map((arc) => (arc.kind === "read" ? { ...arc, readVariables: ["status"] } : arc)),
	frames: [{ ...frame, binding, completed: [{ ...completed, binding }] }],
};

function roundTrip(value: ViewFrame): ViewFrame {
	const result = readRecording(JSON.parse(JSON.stringify({ ...boundGraph, frames: [value] }))).frames[0];
	if (result === undefined) throw new Error("expected a frame");
	return result;
}

function rejectsDisplayedBinding(value: ViewFrame): void {
	const frames = [value];
	rejectsRecording({ ...boundGraph, frames });
	expect(() => readLiveMessage({ ...update, frames })).toThrow(TypeError);
	const view = applyLive(null, { type: "recording", instance: "orders", recording: boundGraph });
	if (view === "resync") throw new Error("expected the original recording");
	expect(applyLive(view, { ...update, type: "frames", frames })).toBe("resync");
}

test("a cold completion must display the tested firing's own binding and operation ID", () => {
	const cold = roundTrip({ ...frame, binding, completed: [{ ...completed, binding }] });
	if (cold.kind !== "complete") throw new Error("expected a completion");
	for (const changed of [
		{ ...binding, status: "denied" },
		{ ...binding, order: { number: 2, items: ["box"] } },
		{ status: "accepted" },
		{ ...binding, extra: null },
		{ status: binding.status, renamed: binding.order },
	])
		rejectsDisplayedBinding({ ...cold, binding: changed });
	rejectsDisplayedBinding({ ...cold, opId: "dispatch/2" });
	const equivalent = { ...cold, binding: { order: { items: ["box"], number: 1 }, status: "accepted" } };
	expect(roundTrip(equivalent)).toStrictEqual(equivalent);
});

test("a tested reservation displays the first start's binding even when another firing comes first in flight", () => {
	const other = { ...active, opId: "dispatch/2", binding: { ...binding, order: 2 } };
	const reserve = roundTrip({
		kind: "reserve",
		label: "dispatch",
		at: 2,
		opId: active.opId,
		binding,
		marking: {},
		enabled: [],
		started: [active.opId, other.opId],
		inFlight: [other, { ...active, binding }],
	});
	if (reserve.kind !== "reserve") throw new Error("expected a reservation");
	rejectsDisplayedBinding({ ...reserve, binding: { ...binding, status: "denied" } });
	rejectsDisplayedBinding({ ...reserve, binding: other.binding });
	rejectsDisplayedBinding({ ...reserve, opId: other.opId, binding: other.binding });
	rejectsDisplayedBinding({ ...reserve, opId: "missing", started: ["missing", other.opId] });
	rejectsDisplayedBinding({ ...reserve, inFlight: [...reserve.inFlight, { ...active, binding }] });
	const { started, ...withoutStarts } = reserve;
	expect(started).toStrictEqual([active.opId, other.opId]);
	expect(roundTrip(withoutStarts)).toStrictEqual(withoutStarts);
	rejectsDisplayedBinding({ ...withoutStarts, binding: other.binding });
});
