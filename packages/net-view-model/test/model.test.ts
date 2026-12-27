import type { ColourSet, Net } from "@petrus/petri-net";
import { inputArcId, outputArcId, placeId, transitionId } from "@petrus/petri-net";
import { expect, test } from "vitest";
import { initialFrame, projectNet, readRecording, viewTokens } from "../src/index.ts";

test("displays an empty net and treats prototype names as token keys", () => {
	const net = { places: [], transitions: [] };
	const empty = {
		format: "petrus-recording-2",
		title: "Empty",
		source: "test",
		...projectNet(net),
		frames: [initialFrame(net, {})],
		committedMarking: {},
		committedInFlight: [],
	};
	expect(readRecording(empty)).toStrictEqual(empty);
	expect(viewTokens({}, "toString")).toStrictEqual([]);
	expect(viewTokens({ constructor: [1, 1] }, "constructor")).toStrictEqual([1, 1]);
	expect(() => readRecording({ ...empty, frames: [] })).toThrow(TypeError);
	expect(() => readRecording({ ...empty, author: "ana" })).toThrow(TypeError);
});

test("projects sources, outputless variants, grouped multi-variant edges, and distinct parallel arcs", () => {
	const Str: ColourSet = { name: "Str", contains: (value) => typeof value === "string" };
	const inbox = { id: placeId("inbox"), colourSet: Str };
	const reports = { id: placeId("reports"), colourSet: Str };
	const failed = { id: placeId("failed"), colourSet: Str };
	const arriveId = transitionId("arrive");
	const checkId = transitionId("check");
	const net: Net = {
		places: [inbox, reports, failed],
		transitions: [
			{
				id: arriveId,
				variables: {},
				guard: () => true,
				inputs: [],
				variants: { ok: { value: Str, outputs: [{ place: inbox, expression: (_b, value) => [value] }] } },
			},
			{
				id: checkId,
				variables: { item: Str },
				guard: () => true,
				inputs: [{ place: inbox, variables: ["item"] }],
				variants: {
					pass: {
						value: Str,
						outputs: [
							{ place: reports, expression: () => ["ok"] },
							{ place: reports, expression: () => ["extra"] },
						],
					},
					warn: {
						value: Str,
						outputs: [{ place: reports, expression: () => ["warn"] }],
					},
					fail: {
						value: Str,
						outputs: [{ place: failed, expression: () => ["err"] }],
					},
					drop: {
						value: Str,
						outputs: [],
					},
				},
			},
		],
	};
	const graph = projectNet(net);
	expect(graph.nodes).toStrictEqual([
		{ id: "place:inbox", kind: "place", name: "inbox", detail: "Str" },
		{ id: "place:reports", kind: "place", name: "reports", detail: "Str" },
		{ id: "place:failed", kind: "place", name: "failed", detail: "Str" },
		{ id: "handler:arrive", kind: "handler", name: "arrive", detail: "", source: true, variants: ["ok"] },
		{
			id: "handler:check",
			kind: "handler",
			name: "check",
			detail: "item",
			variants: ["pass", "warn", "fail", "drop"],
		},
	]);
	expect(graph.arcs).toStrictEqual([
		{
			id: outputArcId(arriveId, "ok", 0),
			source: "handler:arrive",
			target: "place:inbox",
			label: "ok",
			variants: ["ok"],
			arcIds: [outputArcId(arriveId, "ok", 0)],
		},
		{
			id: inputArcId(checkId, 0),
			source: "place:inbox",
			target: "handler:check",
			label: "item",
			arcIds: [inputArcId(checkId, 0)],
		},
		{
			id: outputArcId(checkId, "pass", 0),
			source: "handler:check",
			target: "place:reports",
			label: "pass | warn",
			variants: ["pass", "warn"],
			arcIds: [outputArcId(checkId, "pass", 0), outputArcId(checkId, "warn", 0)],
		},
		{
			id: outputArcId(checkId, "pass", 1),
			source: "handler:check",
			target: "place:reports",
			label: "pass",
			variants: ["pass"],
			arcIds: [outputArcId(checkId, "pass", 1)],
		},
		{
			id: outputArcId(checkId, "fail", 0),
			source: "handler:check",
			target: "place:failed",
			label: "fail",
			variants: ["fail"],
			arcIds: [outputArcId(checkId, "fail", 0)],
		},
	]);
});
