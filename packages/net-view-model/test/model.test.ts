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

test("copies read variables by index rather than using their iterator or parsing the label", () => {
	const place = { id: placeId("permit"), colourSet: { name: "JSON", contains: () => true } };
	class Names<T> extends Array<T> {
		override [Symbol.iterator](): ArrayIterator<T> {
			return [].values();
		}
	}
	const variables = ["status, code"];
	Object.defineProperty(variables, Symbol.iterator, { value: () => ["status", "code"].values() });
	Object.defineProperty(variables, "slice", { value: () => ["different"] });
	const graph = projectNet({
		places: [place],
		transitions: [
			{
				id: transitionId("dispatch"),
				guard: () => true,
				variables: { "status, code": place.colourSet },
				inputs: [{ place, expression: () => [1] }],
				reads: new Names({ place, variables }),
				outputs: [],
			},
		],
	});
	variables[0] = "changed";
	expect(graph.arcs[1]).toMatchObject({ label: "status, code", readVariables: ["status, code"] });
});

test("projects and reads parallel arcs with and without a kind", () => {
	const place = { id: placeId("p"), colourSet: { name: "JSON", contains: () => true } };
	const incoming = {
		variables: { x: place.colourSet, y: place.colourSet },
		guard: () => true,
		inputs: [{ place, variables: ["x"] }],
		reads: [
			{ place, variables: ["y", "y"] },
			{ place, expression: () => [1] },
		],
		inhibitors: [{ place, expression: () => [0] }],
	};
	const net: Net = {
		places: [place],
		transitions: [
			{ ...incoming, id: transitionId("t:%"), outputs: [] },
			{ ...incoming, id: transitionId("t%3A%"), variants: { done: { value: place.colourSet, outputs: [] } } },
		],
	};
	const graph = projectNet(net);
	const ends = { source: "place:p", target: "transition:t:%" };
	expect(graph.arcs.slice(0, 4)).toStrictEqual([
		{ ...ends, id: "input:t%3A%25:0", arcIds: ["input:t%3A%25:0"], label: "x" },
		{
			...ends,
			id: "read:t%3A%25:0",
			arcIds: ["read:t%3A%25:0"],
			kind: "read",
			label: "y, y",
			readVariables: ["y", "y"],
		},
		{ ...ends, id: "read:t%3A%25:1", arcIds: ["read:t%3A%25:1"], kind: "read", label: "expression" },
		{ ...ends, id: "inhibitor:t%3A%25:0", arcIds: ["inhibitor:t%3A%25:0"], kind: "inhibitor", label: "expression" },
	]);
	expect(graph.arcs.slice(4)).toMatchObject([
		{ target: "handler:t%3A%", id: "input:t%253A%25:0" },
		{ target: "handler:t%3A%", id: "read:t%253A%25:0", kind: "read" },
		{ target: "handler:t%3A%", id: "read:t%253A%25:1", kind: "read" },
		{ target: "handler:t%3A%", id: "inhibitor:t%253A%25:0", kind: "inhibitor" },
	]);
	const recording = {
		format: "petrus-recording-2",
		title: "Tests",
		source: "test",
		...graph,
		frames: [initialFrame(net, {})],
		committedMarking: {},
		committedInFlight: [],
	};
	expect(readRecording(recording)).toStrictEqual(recording);
	expect(() => readRecording({ ...recording, arcs: [{ ...ends, id: "a", kind: "reset", label: "" }] })).toThrow(
		"invalid format",
	);
});
