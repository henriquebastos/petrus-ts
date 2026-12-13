import { placeId, transitionId } from "@petrus/petri-net";
import { expect, test } from "vitest";
import { initialFrame, projectNet, readRecording, viewTokens } from "../src/index.ts";

test("displays an empty net and treats prototype names as token keys", () => {
	const net = { places: [], transitions: [] };
	const empty = {
		format: "petrus-recording-1",
		title: "Empty",
		source: "test",
		...projectNet(net),
		frames: [initialFrame(net, {})],
		committedMarking: {},
	};
	expect(readRecording(empty)).toStrictEqual(empty);
	expect(viewTokens({}, "toString")).toStrictEqual([]);
	expect(viewTokens({ constructor: [1, 1] }, "constructor")).toStrictEqual([1, 1]);
	expect(() => readRecording({ ...empty, frames: [] })).toThrow("invalid format");
	expect(() => readRecording({ ...empty, author: "ana" })).toThrow("invalid format");
});

test("projects and reads parallel arcs with and without a kind", () => {
	const place = { id: placeId("p"), colourSet: { name: "JSON", contains: () => true } };
	const graph = projectNet({
		places: [place],
		transitions: [
			{
				id: transitionId("t"),
				variables: { x: place.colourSet },
				guard: () => true,
				inputs: [{ place, variables: ["x"] }],
				reads: [
					{ place, variables: ["x", "x"] },
					{ place, expression: () => [1] },
				],
				inhibitors: [{ place, expression: () => [0] }],
				outputs: [],
			},
		],
	});
	const ends = { source: "place:p", target: "transition:t" };
	expect(graph.arcs).toStrictEqual([
		{ ...ends, id: "t:input:0", label: "x" },
		{ ...ends, id: "t:read:0", kind: "read", label: "x, x" },
		{ ...ends, id: "t:read:1", kind: "read", label: "expression" },
		{ ...ends, id: "t:inhibitor:0", kind: "inhibitor", label: "expression" },
	]);
	const recording = {
		format: "petrus-recording-1",
		title: "Tests",
		source: "test",
		...graph,
		frames: [{ kind: "initial", label: "Empty", at: null, binding: {}, marking: {}, enabled: [] }],
		committedMarking: {},
	};
	expect(readRecording(recording)).toStrictEqual(recording);
	expect(() => readRecording({ ...recording, arcs: [{ ...ends, id: "a", kind: "reset", label: "" }] })).toThrow(
		"invalid format",
	);
});
