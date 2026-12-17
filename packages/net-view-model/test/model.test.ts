import type { ColourSet, Net } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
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
	expect(() => readRecording({ ...empty, frames: [] })).toThrow("invalid format");
	expect(() => readRecording({ ...empty, author: "ana" })).toThrow("invalid format");
});

test("projects first-class handlers with at most one outgoing arc per (handler, place) pair", () => {
	const Str: ColourSet = { name: "Str", contains: (value) => typeof value === "string" };
	const inbox = { id: placeId("inbox"), colourSet: Str };
	const reports = { id: placeId("reports"), colourSet: Str };
	const failed = { id: placeId("failed"), colourSet: Str };
	const net: Net = {
		places: [inbox, reports, failed],
		transitions: [],
		handlers: [
			{
				id: transitionId("check"),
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
				},
			},
		],
	};
	const graph = projectNet(net);
	expect(graph.nodes).toStrictEqual([
		{ id: "place:inbox", kind: "place", name: "inbox", detail: "Str" },
		{ id: "place:reports", kind: "place", name: "reports", detail: "Str" },
		{ id: "place:failed", kind: "place", name: "failed", detail: "Str" },
		{ id: "handler:check", kind: "handler", name: "check", detail: "item" },
	]);
	expect(graph.arcs).toStrictEqual([
		{ id: "check:input:0", source: "place:inbox", target: "handler:check", label: "item" },
		{ id: "check:output:0", source: "handler:check", target: "place:reports", label: "pass | warn" },
		{ id: "check:output:1", source: "handler:check", target: "place:failed", label: "fail" },
	]);
});
