import { describe, expect, test } from "vitest";
import type { ColourSet, HandlerTransition, Net, Place, PlainTransition } from "@petrus/petri-net";
import { inputArcId, outputArcId, placeId, transitionId } from "@petrus/petri-net";
import type { Recording } from "@petrus/net-view-model";
import { readRecording } from "@petrus/net-view-model";
import type { LastChange, NetInstanceSnapshot } from "@petrus/runtime";
import { frameFromSnapshot, recordingFromSnapshots } from "../src/index.ts";

const text: ColourSet = { name: "Text", contains: (v) => typeof v === "string" };
const paid: Place = { id: placeId("paid"), colourSet: text };
const audit: Place = { id: placeId("audit"), colourSet: text };
const approved: Place = { id: placeId("approved"), colourSet: text };
const holds: Place = { id: placeId("holds"), colourSet: text };

function forbidden(): never {
	throw new Error("test expressions must never run during playback");
}

const paySource: HandlerTransition<never> = {
	id: transitionId("pay"),
	variables: {},
	guard: () => {
		throw new Error("guard must never run during playback");
	},
	inputs: [],
	variants: {
		ok: {
			value: text,
			outputs: [
				{
					place: paid,
					expression: () => {
						throw new Error("expression must never run during playback");
					},
				},
			],
		},
	},
};

const route: PlainTransition<"o"> = {
	id: transitionId("route"),
	variables: { o: text },
	guard: () => {
		throw new Error("guard must never run during playback");
	},
	inputs: [{ place: paid, variables: ["o"] }],
	reads: [
		{ place: approved, variables: ["o", "o"] },
		{ place: approved, expression: forbidden },
	],
	inhibitors: [{ place: holds, expression: forbidden }],
	outputs: [
		{
			place: audit,
			expression: () => {
				throw new Error("expression must never run during playback");
			},
		},
		{
			place: audit,
			expression: () => {
				throw new Error("expression must never run during playback");
			},
		},
	],
};

const net: Net = { places: [paid, approved, holds, audit], transitions: [paySource, route] };
const tests = [
	{ arcId: "read:route:0", kind: "read", place: approved.id, tokens: ["o1", "o1"] },
	{ arcId: "read:route:1", kind: "read", place: approved.id, tokens: [] },
	{ arcId: "inhibitor:route:0", kind: "inhibitor", place: holds.id, tokens: ["o1"] },
] as const;

describe("self-contained single-revision playback frames", () => {
	const baseSnapshot: NetInstanceSnapshot = {
		net: "orders",
		graphVersion: "v1",
		initialized: true,
		marking: {},
		enabled: { kind: "ok", elements: [] },
		activeFirings: {},
		budget: { ceiling: 10, used: 1, paused: false },
		lastChange: null,
	};
	const pay = {
		id: "pay/1",
		transition: paySource.id,
		binding: {},
		startedAt: 5,
		completedAt: 5,
		inputs: [],
		tests: [],
		variant: "ok",
		value: "order",
		outputs: [{ arcId: outputArcId(paySource.id, "ok", 0), place: paid.id, tokens: ["order"] }],
	};

	test.each<Omit<LastChange, "at">>([
		{ kind: "init", started: ["lost/2"], completed: [] },
		{ kind: "init", started: [], completed: [pay] },
		{ kind: "budget", started: ["lost/2"], completed: [] },
		{ kind: "budget", started: [], completed: [pay] },
		{ kind: "complete", started: ["lost/2"], completed: [pay] },
		{ kind: "external", started: [pay.id], completed: [pay, { ...pay, id: "pay/2" }] },
		{ kind: "external", started: [pay.id, pay.id], completed: [pay, pay] },
		{ kind: "reserve", started: ["route/2", "route/2"], completed: [] },
		{ kind: "reserve", started: ["route/2"], completed: [pay] },
	])("rejects conflicting $kind firing evidence in a cold frame (case %#)", (change) => {
		const active = {
			id: "route/2",
			transition: route.id,
			binding: { o: "order" },
			startedAt: 6,
			inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["order"] }],
			tests: [],
			coordinatorTaskId: 9,
		};
		const lastChange = { ...change, at: 6 };
		const snapshot = { ...baseSnapshot, activeFirings: { [active.id]: active }, lastChange };
		expect(() => frameFromSnapshot(snapshot)).toThrow(`${change.kind} change`);
	});

	test("rejects missing firing evidence instead of inventing a frame", () => {
		const empty = { at: 5, started: [], completed: [] };
		expect(() => frameFromSnapshot({ ...baseSnapshot, lastChange: { kind: "complete", ...empty } })).toThrow(
			"complete change requires one completed firing",
		);
		expect(() => frameFromSnapshot({ ...baseSnapshot, lastChange: { kind: "external", ...empty } })).toThrow(
			"external change requires a completed firing",
		);
		expect(() => frameFromSnapshot({ ...baseSnapshot, lastChange: { kind: "reserve", ...empty } })).toThrow(
			"reserve change requires an active firing",
		);
		expect(() =>
			frameFromSnapshot({ ...baseSnapshot, lastChange: { kind: "reserve", ...empty, started: ["route/1"] } }),
		).toThrow("reserve change requires an active firing");
	});

	test("resolves each source start in the batch, including repeated transitions", () => {
		const completed = [pay, { ...pay, id: "pay/2" }];
		const snapshot: NetInstanceSnapshot = {
			...baseSnapshot,
			marking: { [paid.id]: ["order", "order"] },
			budget: { ceiling: 10, used: 0, paused: false },
			lastChange: { kind: "external", at: 5, started: ["pay/1", "pay/2"], completed },
		};
		expect(frameFromSnapshot(snapshot)).toMatchObject({ label: "pay", completed });
		expect(() =>
			frameFromSnapshot({
				...snapshot,
				lastChange: { kind: "external", at: 5, started: ["pay/1", "pay/3"], completed },
			}),
		).toThrow("external change requires a completed firing for each start");
	});

	test("materializes a cold completion frame with full inputs, tests, parallel outputs, and zero engine calls", () => {
		const snapshot: NetInstanceSnapshot = {
			...baseSnapshot,
			marking: { [audit.id]: ["o1", "o1"], [holds.id]: ["o1"] },
			lastChange: {
				kind: "complete",
				at: 42,
				started: [],
				completed: [
					{
						id: "route/2",
						transition: route.id,
						binding: { o: "o1" },
						startedAt: 10,
						completedAt: 42,
						inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
						tests,
						variant: "done",
						value: null,
						outputs: [
							{ arcId: outputArcId(route.id, "done", 0), place: audit.id, tokens: ["o1"] },
							{ arcId: outputArcId(route.id, "done", 1), place: audit.id, tokens: ["o1"] },
						],
					},
				],
			},
		};

		const frame = frameFromSnapshot(snapshot, 19);
		expect(frame.kind).toBe("complete");
		expect(frame.seq).toBe(19);
		expect(frame.graphVersion).toBe("v1");
		const [completed] = frame.completed ?? [];
		expect(completed?.inputs).toStrictEqual([{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }]);
		expect(frame.started).toBeUndefined();
		expect(completed?.tests).toStrictEqual(tests);
		expect(completed?.outputs).toHaveLength(2);

		const rec = recordingFromSnapshots({
			net,
			title: "Orders",
			source: "test",
			graphVersion: "v1",
			snapshots: [{ snapshot, seq: 19 }],
		});
		expect(rec.arcs.filter((arc) => arc.kind !== undefined).map((arc) => arc.id)).toStrictEqual(
			tests.map((arc) => arc.arcId),
		);
		expect(readRecording(rec)).toStrictEqual(rec);
	});

	test("refuses source tests and checks a reservation against the authored test arcs on export", () => {
		const external: LastChange = {
			kind: "external",
			at: 5,
			started: [pay.id],
			completed: [{ ...pay, tests: [{ ...tests[0], arcId: "read:pay:0" }] }],
		};
		expect(() => frameFromSnapshot({ ...baseSnapshot, lastChange: external })).toThrow(/test evidence/i);
		const active = {
			id: "route/2",
			transition: route.id,
			binding: { o: "o1" },
			startedAt: 10,
			inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
			tests: [tests[0]],
			coordinatorTaskId: 9,
		};
		const snapshot: NetInstanceSnapshot = {
			...baseSnapshot,
			activeFirings: { [active.id]: active },
			lastChange: { kind: "reserve", at: 10, started: [active.id], completed: [] },
		};
		expect(() => recordingFromSnapshots({ net, title: "Orders", source: "test", snapshots: [{ snapshot }] })).toThrow(
			/test evidence/i,
		);
	});

	test("a graphless snapshot rejects outputs on an active firing's test arc", () => {
		const active = {
			id: "route/1",
			transition: route.id,
			binding: { o: "o1" },
			startedAt: 4,
			inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
			tests,
			coordinatorTaskId: 7,
		};
		const source = { ...pay, id: "pay/2", outputs: [{ arcId: tests[0].arcId, place: approved.id, tokens: ["o1"] }] };
		const snapshot: NetInstanceSnapshot = {
			...baseSnapshot,
			activeFirings: { [active.id]: active },
			lastChange: { kind: "external", at: 5, started: [source.id], completed: [source] },
		};
		expect(() => frameFromSnapshot(snapshot)).toThrow(/test evidence/i);
	});

	test("a direct historical seek checks read tokens and consuming inputs against the pinned graph", () => {
		const pinned = recordingFromSnapshots({
			net,
			title: "Orders",
			graphVersion: "v1",
			source: "test",
			snapshots: [],
		});
		const firing = {
			id: "route/2",
			transition: route.id,
			binding: { o: "o1" },
			startedAt: 10,
			completedAt: 42,
			inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
			tests,
			variant: "done",
			value: null,
			outputs: [{ arcId: outputArcId(route.id, "done", 0), place: audit.id, tokens: ["o1"] }],
		};
		const change: LastChange = { kind: "complete", at: 42, started: [], completed: [firing] };
		const frame = frameFromSnapshot({ ...baseSnapshot, lastChange: change }, 37);
		expect(readRecording({ ...pinned, frames: [frame] }).frames).toStrictEqual([frame]);
		for (const corrupt of [
			{ ...firing, tests: [{ ...tests[0], tokens: ["o1", "o2"] }, tests[1], tests[2]] },
			{ ...firing, inputs: firing.outputs },
		]) {
			const snapshot = { ...baseSnapshot, lastChange: { ...change, completed: [corrupt] } };
			const bad = frameFromSnapshot(snapshot, 37);
			expect(() => readRecording({ ...pinned, frames: [bad] })).toThrow(TypeError);
			expect(() =>
				recordingFromSnapshots({ net, title: "Orders", source: "test", snapshots: [{ snapshot }] }),
			).toThrow(/test evidence/i);
		}
	});

	test("export checks each read variable against the binding in order, including repeated names", () => {
		const checked: Net = {
			places: net.places,
			transitions: [
				{
					...route,
					variables: { o: text, reviewer: text },
					reads: [
						{ place: approved, variables: ["o", "reviewer", "o"] },
						{ place: approved, expression: forbidden },
					],
				},
			],
		};
		function exportCompletion(tokens: readonly string[], binding: Readonly<Record<string, string>>): Recording {
			const firing = {
				id: "route/2",
				transition: route.id,
				binding,
				startedAt: 10,
				completedAt: 42,
				inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
				tests: [{ ...tests[0], tokens }, tests[1], tests[2]],
				variant: "done",
				value: null,
				outputs: [],
			};
			const lastChange: LastChange = { kind: "complete", at: 42, started: [], completed: [firing] };
			return recordingFromSnapshots({
				net: checked,
				title: "Review",
				source: "test",
				snapshots: [{ snapshot: { ...baseSnapshot, lastChange } }],
			});
		}
		const binding = { o: "o1", reviewer: "Lee" };
		const correct = ["o1", "Lee", "o1"];
		expect(exportCompletion(correct, binding).frames[0]?.completed).toMatchObject([
			{ tests: [{ ...tests[0], tokens: correct }, tests[1], tests[2]] },
		]);
		for (const wrong of [
			["Lee", "o1", "o1"],
			["o1", "Lee"],
			["o1", "Lee", "o2"],
		]) {
			expect(() => exportCompletion(wrong, binding)).toThrow(/test evidence/i);
		}
		expect(() => exportCompletion(correct, { o: "o1" })).toThrow(/test evidence/i);
	});

	test("preserves enabled inspection errors, external batches, reserve, and budget pause frames", () => {
		const base: NetInstanceSnapshot = {
			net: "orders",
			graphVersion: "v1",
			initialized: true,
			marking: { [paid.id]: ["o1"] },
			enabled: { kind: "error", message: "guard exploded" },
			activeFirings: {
				"route/1": {
					id: "route/1",
					transition: route.id,
					binding: { o: "o1" },
					startedAt: 5,
					inputs: [{ arcId: inputArcId(route.id, 0), place: paid.id, tokens: ["o1"] }],
					tests,
					coordinatorTaskId: 9,
				},
			},
			budget: { ceiling: 1, used: 1, paused: true },
			lastChange: { kind: "reserve", at: 5, started: ["route/1"], completed: [] },
		};
		const reserve = frameFromSnapshot(base, 4);
		expect(reserve.kind).toBe("reserve");
		expect(reserve.enabled).toStrictEqual([]);
		expect(reserve.enabledError).toBe("guard exploded");
		expect(reserve.started).toStrictEqual(["route/1"]);
		expect(reserve.inFlight[0]?.inputs).toHaveLength(1);
		expect(reserve.inFlight[0]?.tests).toStrictEqual(tests);
		expect(reserve.completed).toBeUndefined();
		expect(() =>
			frameFromSnapshot({
				...base,
				lastChange: { kind: "reserve", at: 5, started: ["route/1", "route/2"], completed: [] },
			}),
		).toThrow("reserve change requires an active firing for each start");

		const budget = frameFromSnapshot(
			{ ...base, lastChange: { kind: "budget", at: 6, started: [], completed: [] } },
			5,
		);
		expect(budget.kind).toBe("budget");
		expect(budget.label).toBe("Budget paused");
		expect(
			frameFromSnapshot({
				...base,
				budget: { ...base.budget, paused: false },
				lastChange: { kind: "budget", at: 7, started: [], completed: [] },
			}).label,
		).toBe("Budget updated");
	});
});
