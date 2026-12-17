import type { ColourSet, Net, Place, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import type { LiveView, Recording, ViewFrame, ViewHandler } from "../src/index.ts";
import {
	createAuthoredProjector,
	projectAuthoredNet,
	projectNet,
	readLiveMessage,
	readRecording,
	remapAuthoredNotes,
	runtimeToAuthoredIndex,
	toAuthoredLiveView,
	toAuthoredRecording,
} from "../src/index.ts";

const unit: ColourSet = { name: "Unit", contains: (value) => value === null };
const always = (): boolean => true;
const emitUnit = (): readonly null[] => [null];

function place(name: string): Place {
	return { id: placeId(name), colourSet: unit };
}

function completionTransition(name: string, busy: Place, result: Place, outputs: readonly Place[]): Transition {
	return {
		id: transitionId(name),
		variables: { busy: unit, result: unit },
		guard: always,
		inputs: [
			{ place: busy, variables: ["busy"] },
			{ place: result, variables: ["result"] },
		],
		outputs: outputs.map((target) => ({ place: target, expression: emitUnit })),
	};
}

function expandedNetFixture(): {
	readonly net: Net;
	readonly handlerVariants: Readonly<Record<string, readonly string[]>>;
} {
	const decision = place("decision");
	const outbox = place("outbox");
	const decided = place("decided");
	const approveBusy = place("approve_action:busy");
	const approveResult = place("approve_action:result");
	const plainBusy = place("join:busy");
	const plainResult = place("join:result");
	const delayBusy = place("wait:busy");
	const delayResult = place("wait:result");

	const net: Net = {
		places: [decision, outbox, decided, approveBusy, approveResult, plainBusy, plainResult, delayBusy, delayResult],
		transitions: [
			{
				id: transitionId("approve_action"),
				variables: { d: unit },
				guard: always,
				inputs: [{ place: decision, variables: ["d"] }],
				outputs: [{ place: approveBusy, expression: emitUnit }],
			},
			completionTransition("approve_action:publish", approveBusy, approveResult, [outbox]),
			completionTransition("approve_action:request_changes", approveBusy, approveResult, [decided]),
			completionTransition("approve_action:hold", approveBusy, approveResult, [decided]),
			completionTransition("approve_action:noop", approveBusy, approveResult, []),
			{
				id: transitionId("join"),
				variables: { c: unit },
				guard: always,
				inputs: [{ place: decided, variables: ["c"] }],
				outputs: [{ place: plainBusy, expression: emitUnit }],
			},
			completionTransition("join:done", plainBusy, plainResult, [decision]),
			{
				id: transitionId("wait"),
				variables: {},
				guard: always,
				inputs: [{ place: outbox, expression: emitUnit }],
				outputs: [{ place: delayBusy, expression: emitUnit }],
			},
			completionTransition("wait:done", delayBusy, delayResult, [decided]),
			{
				id: transitionId("raw_step"),
				variables: {},
				guard: always,
				inputs: [{ place: decided, expression: emitUnit }],
				outputs: [{ place: decision, expression: emitUnit }],
			},
		],
	};

	return {
		net,
		handlerVariants: {
			approve_action: ["publish", "request_changes", "hold", "noop"],
			wait: ["done"],
		},
	};
}

describe("authored projection", () => {
	test("projectAuthoredNet groups same-target handler variants into one arc and preserves variant order", () => {
		const decision = place("decision");
		const outbox = place("outbox");
		const decided = place("decided");
		const handler: ViewHandler = {
			id: "approve_action",
			variables: { d: unit },
			inputs: [{ place: decision, variables: ["d"] }],
			variants: {
				publish: { outputs: [{ place: outbox }] },
				request_changes: { outputs: [{ place: decided }, { place: decided }] },
				hold: { outputs: [{ place: decided }] },
				noop: { outputs: [] },
			},
		};
		const graph = projectAuthoredNet({
			net: {
				places: [decision, outbox, decided],
				transitions: [
					{
						id: transitionId("join"),
						variables: {},
						guard: always,
						inputs: [{ place: decided, expression: emitUnit }],
						outputs: [{ place: decision, expression: emitUnit }],
					},
				],
			},
			handlers: [handler],
		});

		const approveNode = graph.nodes.find((node) => node.name === "approve_action");
		expect(approveNode?.variants).toStrictEqual(["publish", "request_changes", "hold", "noop"]);
		const joinNode = graph.nodes.find((node) => node.name === "join");
		expect(joinNode?.variants).toBeUndefined();

		const approveOutputs = graph.arcs.filter((arc) => arc.source === "transition:approve_action");
		expect(approveOutputs).toStrictEqual([
			{
				id: "approve_action:output:0",
				source: "transition:approve_action",
				target: "place:outbox",
				label: "publish",
				variants: ["publish"],
			},
			{
				id: "approve_action:output:1",
				source: "transition:approve_action",
				target: "place:decided",
				label: "request_changes | hold",
				variants: ["request_changes", "hold"],
			},
		]);
	});

	test("toAuthoredRecording strips 2PL plumbing, distinguishes handler done vs pureExecution, and folds frames", () => {
		const { net, handlerVariants } = expandedNetFixture();
		const graph = projectNet(net, handlerVariants);
		const frames: readonly ViewFrame[] = [
			{
				kind: "initial",
				label: "Initial marking",
				at: null,
				binding: {},
				marking: { decision: [1] },
				enabled: [{ transition: "approve_action", binding: { d: 1 } }],
			},
			{
				kind: "occurrence",
				label: "approve_action",
				at: 10,
				binding: { d: 1 },
				marking: { "approve_action:busy": [{ d: 1 }] },
				enabled: [],
			},
			{
				kind: "ingress",
				label: "result:op-1",
				at: 20,
				binding: {},
				marking: {
					"approve_action:busy": [{ d: 1 }],
					"approve_action:result": [{ binding: { d: 1 }, variant: "hold", value: 0 }],
				},
				enabled: [{ transition: "approve_action:hold", binding: { busy: { d: 1 } } }],
			},
			{
				kind: "occurrence",
				label: "approve_action:hold",
				at: 20,
				binding: {
					busy: { d: 1 },
					result: { binding: { d: 1 }, variant: "hold", value: 0 },
				},
				marking: { decided: [1] },
				enabled: [{ transition: "join", binding: { c: 1 } }],
			},
			{
				kind: "occurrence",
				label: "join",
				at: 30,
				binding: { c: 1 },
				marking: { "join:busy": [{ c: 1 }] },
				enabled: [],
			},
			{
				kind: "ingress",
				label: "result:op-2",
				at: 31,
				binding: {},
				marking: {
					"join:busy": [{ c: 1 }],
					"join:result": [{ binding: { c: 1 }, variant: "done", value: null }],
				},
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "join:done",
				at: 31,
				binding: {
					busy: { c: 1 },
					result: { binding: { c: 1 }, variant: "done", value: null },
				},
				marking: { decision: [1] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "wait:done",
				at: 40,
				binding: {
					busy: {},
					result: { binding: {}, variant: "done", value: false },
				},
				marking: { decided: [1] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "raw_step",
				at: 50,
				binding: {},
				marking: { decision: [1] },
				enabled: [],
			},
		];

		const runtimeRecording: Recording = {
			format: "petrus-recording-1",
			title: "Human gate",
			source: "test",
			...graph,
			frames,
			committedMarking: { decision: [1], "join:busy": [{ c: 1 }] },
		};
		expect(readRecording(runtimeRecording)).toStrictEqual(runtimeRecording);

		const authored = toAuthoredRecording(runtimeRecording);
		expect(readRecording(authored)).toStrictEqual(authored);

		expect(authored.nodes.map((node) => node.name)).toStrictEqual([
			"decision",
			"outbox",
			"decided",
			"approve_action",
			"join",
			"wait",
			"raw_step",
		]);
		expect(authored.nodes.find((node) => node.name === "approve_action")?.variants).toStrictEqual([
			"publish",
			"request_changes",
			"hold",
			"noop",
		]);
		expect(authored.nodes.find((node) => node.name === "wait")?.variants).toStrictEqual(["done"]);
		expect(authored.nodes.find((node) => node.name === "join")?.variants).toBeUndefined();

		const approveOutputs = authored.arcs.filter((arc) => arc.source === "transition:approve_action");
		expect(approveOutputs).toStrictEqual([
			{
				id: "approve_action:output:0",
				source: "transition:approve_action",
				target: "place:outbox",
				label: "publish",
				variants: ["publish"],
			},
			{
				id: "approve_action:output:1",
				source: "transition:approve_action",
				target: "place:decided",
				label: "request_changes | hold",
				variants: ["request_changes", "hold"],
			},
		]);
		const joinOutput = authored.arcs.find((arc) => arc.source === "transition:join");
		expect(joinOutput).toStrictEqual({
			id: "join:output:0",
			source: "transition:join",
			target: "place:decision",
			label: "expression",
		});
		const waitOutput = authored.arcs.find((arc) => arc.source === "transition:wait");
		expect(waitOutput).toStrictEqual({
			id: "wait:output:0",
			source: "transition:wait",
			target: "place:decided",
			label: "done",
			variants: ["done"],
		});

		expect(authored.committedMarking).toStrictEqual({ decision: [1] });
		expect(authored.frames).toHaveLength(7);

		expect(authored.frames[1]).toMatchObject({
			kind: "occurrence",
			label: "approve_action",
			phase: "start",
			marking: {},
			busy: { approve_action: [{ d: 1 }] },
		});
		expect(authored.frames[2]).toStrictEqual({
			kind: "occurrence",
			label: "approve_action",
			at: 20,
			binding: { d: 1 },
			phase: "complete",
			variant: "hold",
			result: 0,
			marking: { decided: [1] },
			enabled: [{ transition: "join", binding: { c: 1 } }],
		});
		expect(authored.frames[4]).toStrictEqual({
			kind: "occurrence",
			label: "join",
			at: 31,
			binding: { c: 1 },
			phase: "complete",
			marking: { decision: [1] },
			enabled: [],
		});
		expect(authored.frames[5]).toStrictEqual({
			kind: "occurrence",
			label: "wait",
			at: 40,
			binding: {},
			phase: "complete",
			variant: "done",
			result: false,
			marking: { decided: [1] },
			enabled: [],
		});
		expect(authored.frames[6]).toStrictEqual({
			kind: "occurrence",
			label: "raw_step",
			at: 50,
			binding: {},
			marking: { decision: [1] },
			enabled: [],
		});
	});

	test("keeps atypical result: ingresses that touch authored places and preserves empty-string or null results", () => {
		const { net, handlerVariants } = expandedNetFixture();
		const graph = projectNet(net, handlerVariants);
		const projector = createAuthoredProjector(graph);
		const runtimeFrames: readonly ViewFrame[] = [
			{ kind: "initial", label: "Initial", at: null, binding: {}, marking: {}, enabled: [] },
			{
				kind: "ingress",
				label: "result:leaked",
				at: 5,
				binding: {},
				marking: { decision: [1], "approve_action:result": [{ binding: {}, variant: "hold", value: "" }] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve_action:hold",
				at: 6,
				binding: { busy: { d: 2 }, result: { binding: { d: 2 }, variant: "hold", value: "" } },
				marking: { decided: [1] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve_action:noop",
				at: 7,
				binding: { raw: 1 },
				marking: { decided: [1] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve_action:publish",
				at: 8,
				binding: { busy: { d: 3 }, result: { binding: { d: 3 }, variant: "publish", value: null } },
				marking: { outbox: [1] },
				enabled: [],
			},
			{
				kind: "occurrence",
				label: "approve_action:publish",
				at: 9,
				binding: { busy: { d: 4 }, result: { noValueKey: true } },
				marking: { outbox: [1] },
				enabled: [],
			},
		];

		let fold = projector.initial;
		for (const frame of runtimeFrames) fold = projector.foldFrame(fold, frame);

		expect(fold.frames).toHaveLength(6);
		expect(fold.frames[1]).toMatchObject({ kind: "ingress", label: "result:leaked", marking: { decision: [1] } });
		expect(fold.frames[2]).toMatchObject({ variant: "hold", result: "" });
		expect(fold.frames[3]).toMatchObject({ binding: { raw: 1 }, variant: "noop" });
		expect("result" in (fold.frames[3] ?? {})).toBe(false);
		expect("result" in (fold.frames[4] ?? {})).toBe(false);
		expect("result" in (fold.frames[5] ?? {})).toBe(false);
	});

	test("toAuthoredLiveView remaps note positions and handles null recordings and index helpers", () => {
		const emptyView: LiveView = { instance: null, recording: null, notes: [], status: { type: "starting" } };
		expect(toAuthoredLiveView(emptyView)).toBe(emptyView);
		expect(runtimeToAuthoredIndex([0], 0)).toBe(0);

		const { net, handlerVariants } = expandedNetFixture();
		const graph = projectNet(net, handlerVariants);
		const runtimeRecording: Recording = {
			format: "petrus-recording-1",
			title: "Live",
			source: "test",
			...graph,
			frames: [
				{ kind: "initial", label: "Initial", at: null, binding: {}, marking: { decision: [1] }, enabled: [] },
				{
					kind: "occurrence",
					label: "approve_action",
					at: 1,
					binding: { d: 1 },
					marking: { "approve_action:busy": [{ d: 1 }] },
					enabled: [],
				},
				{
					kind: "ingress",
					label: "result:op-1",
					at: 2,
					binding: {},
					marking: {
						"approve_action:busy": [{ d: 1 }],
						"approve_action:result": [{ binding: { d: 1 }, variant: "publish", value: null }],
					},
					enabled: [],
				},
				{
					kind: "occurrence",
					label: "approve_action:publish",
					at: 2,
					binding: { busy: { d: 1 }, result: { binding: { d: 1 }, variant: "publish", value: null } },
					marking: { outbox: [1] },
					enabled: [],
				},
			],
			committedMarking: { outbox: [1] },
		};

		const view: LiveView = {
			instance: "1",
			recording: runtimeRecording,
			notes: [
				{ position: 0, at: 0, source: "host", text: "boot" },
				{ position: 3, at: 2, source: "host", text: "after result ingress" },
				{ position: 4, at: 2, source: "host", text: "after complete" },
			],
			status: { type: "following" },
		};

		const authoredView = toAuthoredLiveView(view);
		expect(authoredView.recording?.frames).toHaveLength(3);
		expect(authoredView.notes.map((note) => note.position)).toStrictEqual([0, 2, 3]);

		expect(
			remapAuthoredNotes([{ position: 99, at: 1, source: "h", text: "clamped" }], [0, 1, 2, 2, 3]),
		).toStrictEqual([{ position: 3, at: 1, source: "h", text: "clamped" }]);
		expect(runtimeToAuthoredIndex([0, 1, 2, 2, 3], 0)).toBe(0);
		expect(runtimeToAuthoredIndex([0, 1, 2, 2, 3], 2)).toBe(1);
		expect(runtimeToAuthoredIndex([0, 1, 2, 2, 3], 3)).toBe(2);
		expect(readLiveMessage({ type: "recording", instance: "1", recording: authoredView.recording })).toBeDefined();
	});

	test("does not mistake a handler completion for a wrapped transition when a place matches its :busy suffix", () => {
		const start = place("start");
		const shipBusy = place("ship:busy");
		const shipResult = place("ship:result");
		const collision = place("ship:ok:busy");
		const net: Net = {
			places: [start, shipBusy, shipResult, collision],
			transitions: [
				{
					id: transitionId("ship"),
					variables: {},
					guard: always,
					inputs: [{ place: start, expression: emitUnit }],
					outputs: [{ place: shipBusy, expression: emitUnit }],
				},
				completionTransition("ship:ok", shipBusy, shipResult, [collision]),
			],
		};
		const runtimeRecording: Recording = {
			format: "petrus-recording-1",
			title: "Collision",
			source: "test",
			...projectNet(net, { ship: ["ok"] }),
			frames: [
				{
					kind: "initial",
					label: "Initial",
					at: null,
					binding: {},
					marking: { "ship:ok:busy": [null] },
					enabled: [],
				},
			],
			committedMarking: { "ship:ok:busy": [null] },
		};
		const authored = toAuthoredRecording(runtimeRecording);
		expect(authored.nodes.map((node) => node.name)).toStrictEqual(["start", "ship:ok:busy", "ship"]);
		expect(authored.arcs).toContainEqual({
			id: "ship:output:0",
			source: "transition:ship",
			target: "place:ship:ok:busy",
			label: "ok",
			variants: ["ok"],
		});
		expect(authored.frames[0]?.marking).toStrictEqual({ "ship:ok:busy": [null] });
	});

	test("foldFrames handles empty batches and rejects explicit undefined in readRecording/readLiveMessage", () => {
		const { net, handlerVariants } = expandedNetFixture();
		const graph = projectNet(net, handlerVariants);
		const projector = createAuthoredProjector(graph);
		expect(projector.foldFrames(projector.initial, [])).toBe(projector.initial);

		const badNodeRecording = {
			format: "petrus-recording-1",
			title: "Bad",
			source: "test",
			nodes: [{ id: "transition:a", kind: "transition", name: "a", detail: "", variants: undefined }],
			arcs: [],
			frames: [{ kind: "initial", label: "Initial", at: null, binding: {}, marking: {}, enabled: [] }],
			committedMarking: {},
		};
		expect(() => readRecording(badNodeRecording)).toThrow("The recording has an invalid format");
		const nonEnumerableBusy = {
			kind: "initial",
			label: "Initial",
			at: null,
			binding: {},
			marking: {},
			enabled: [],
		};
		Object.defineProperty(nonEnumerableBusy, "busy", { value: undefined, enumerable: false });
		expect(() =>
			readLiveMessage({
				type: "frames",
				from: 0,
				frames: [nonEnumerableBusy],
				committedMarking: {},
			}),
		).toThrow("The live message has an invalid format");
	});
});
