import { inputArcId, matchesReadBinding, testArcId, transitionId } from "@petrus/petri-net";
import type {
	NetGraph,
	ViewArc,
	ViewArcMovement,
	ViewCompletedFiring,
	ViewFrame,
	ViewInFlight,
	ViewNode,
	ViewTestEvidence,
} from "./model.ts";

type TestArc = Omit<ViewTestEvidence, "tokens"> & Pick<ViewArc, "readVariables">;
type Input = { readonly place: string; readonly position: number };
type Declaration = {
	readonly transition: string;
	readonly inputs: ReadonlyMap<string, Input>;
	readonly tests: readonly TestArc[];
};
type Firing = ViewInFlight | ViewCompletedFiring;
type TestArcs = {
	readonly ids: ReadonlySet<string>;
	readonly sources: ReadonlySet<string>;
	readonly byTransition: ReadonlyMap<string, Declaration> | undefined;
};

function ordered(transition: string, tests: readonly TestArc[]): boolean {
	const counts = { read: 0, inhibitor: 0 };
	for (const { kind, arcId } of tests) {
		if (kind === "read" && counts.inhibitor > 0) return false;
		if (arcId !== testArcId(transitionId(transition), kind, counts[kind])) return false;
		counts[kind]++;
	}
	return true;
}

function isTestTarget(node: ViewNode | undefined): node is ViewNode {
	return node !== undefined && node.kind !== "place" && node.source !== true;
}

function singleId(arc: ViewArc): boolean {
	return arc.arcIds?.length === 1 && arc.arcIds[0] === arc.id;
}

function validEdge(arc: ViewArc, ids: ReadonlySet<string>): boolean {
	if (arc.readVariables !== undefined && arc.kind !== "read") return false;
	if (arc.kind !== undefined) return singleId(arc);
	return isFlowEdge(arc, ids);
}

function isFlowEdge(arc: ViewArc, ids: ReadonlySet<string>): boolean {
	return !ids.has(arc.id) && arc.arcIds?.some((id) => ids.has(id)) !== true;
}

function indexTests(graph: NetGraph): TestArcs | null {
	const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
	const ids = new Set(graph.arcs.filter((arc) => arc.kind !== undefined).map((arc) => arc.id));
	if (!graph.arcs.every((arc) => validEdge(arc, ids))) return null;
	const index = new Map<string, Declaration>();
	for (const [targetId, arcs] of Map.groupBy(graph.arcs, (arc) => arc.target)) {
		if (!arcs.some((arc) => arc.kind !== undefined)) continue;
		const target = nodes.get(targetId);
		const declared = declaration(target, arcs, nodes);
		if (declared === null) return null;
		index.set(declared.transition, declared);
	}
	const sources = new Set(graph.nodes.filter((node) => node.source === true).map((node) => node.name));
	return { ids, sources, byTransition: index };
}

function declaration(
	target: ViewNode | undefined,
	arcs: readonly ViewArc[],
	nodes: ReadonlyMap<string, ViewNode>,
): Declaration | null {
	if (!isTestTarget(target)) return null;
	const transition = target.name;
	const inputs = new Map<string, Input>();
	const tests: TestArc[] = [];
	function add(arc: ViewArc): boolean {
		const place = nodes.get(arc.source);
		if (place?.kind !== "place") return false;
		if (arc.kind === undefined) {
			if (!validInputId(arc, transition, inputs.size)) return false;
			inputs.set(arc.id, { place: place.name, position: inputs.size });
		} else {
			tests.push({ ...arc, arcId: arc.id, kind: arc.kind, place: place.name });
		}
		return true;
	}
	if (!arcs.every(add) || !ordered(transition, tests)) return null;
	return { transition, inputs, tests };
}

function validInputId(arc: ViewArc, transition: string, position: number): boolean {
	return arc.id === inputArcId(transitionId(transition), position) && (arc.arcIds === undefined || singleId(arc));
}

/** Empty input expressions leave gaps in the movement list. */
function matchesInputs(movements: readonly ViewArcMovement[], inputs: ReadonlyMap<string, Input>): boolean {
	let previous = -1;
	for (const movement of movements) {
		const input = inputs.get(movement.arcId);
		if (input?.place !== movement.place || input.position <= previous) return false;
		previous = input.position;
	}
	return true;
}

function sameArc(test: ViewTestEvidence, arc: TestArc): boolean {
	return arc.arcId === test.arcId && arc.kind === test.kind && arc.place === test.place;
}

function matches(
	{ inputs = [], binding }: Firing,
	tests: readonly ViewTestEvidence[],
	expected: Declaration | undefined,
): boolean {
	if (expected === undefined) return tests.length === 0;
	if (tests.length !== expected.tests.length || !matchesInputs(inputs, expected.inputs)) return false;
	return tests.every((test, position) => {
		const arc = expected.tests[position];
		if (arc === undefined || !sameArc(test, arc)) return false;
		return arc.readVariables === undefined || matchesReadBinding(arc.readVariables, binding, test.tokens);
	});
}

function observedTests(frames: readonly ViewFrame[], committed: readonly ViewInFlight[]): TestArcs {
	const ids = new Set<string>();
	function collect(firing: Firing): void {
		for (const test of firing.tests ?? []) ids.add(test.arcId);
	}
	for (const frame of frames) {
		frame.inFlight.forEach(collect);
		frame.completed?.forEach(collect);
	}
	committed.forEach(collect);
	return { ids, sources: new Set(), byTransition: undefined };
}

function movesTest(firing: Firing, ids: ReadonlySet<string>): boolean {
	const isTest = ({ arcId }: ViewArcMovement): boolean => ids.has(arcId);
	return firing.inputs?.some(isTest) === true || ("outputs" in firing && firing.outputs.some(isTest));
}

function validFiring(firing: Firing, { ids, byTransition }: TestArcs): boolean {
	const { transition, tests = [] } = firing;
	if (movesTest(firing, ids)) return false;
	if (!hasRequiredInput(firing)) return false;
	return byTransition === undefined
		? ordered(transition, tests)
		: matches(firing, tests, byTransition.get(transition));
}

function hasRequiredInput({ tests = [], inputs }: Firing): boolean {
	return tests.length === 0 || inputs?.some(({ tokens }) => tokens.length > 0) === true;
}

function displaysBinding(displayed: Firing["binding"], firings: readonly Firing[]): boolean {
	const [firing] = firings;
	if (firing === undefined || firings.length !== 1) return false;
	const names = Object.keys(displayed);
	return (
		names.length === Object.keys(firing.binding).length &&
		matchesReadBinding(names, firing.binding, Object.values(displayed))
	);
}

function tested({ tests = [] }: Firing): boolean {
	return tests.length > 0;
}

function displaysFirstStart({ started, opId, inFlight, binding }: Extract<ViewFrame, { kind: "reserve" }>): boolean {
	if (!inFlight.some(tested)) return true;
	if (started !== undefined && started[0] !== opId) return false;
	return displaysBinding(
		binding,
		inFlight.filter((firing) => firing.opId === opId),
	);
}

function displaysCompletion({ completed = [], opId, binding }: Extract<ViewFrame, { kind: "complete" }>): boolean {
	if (!completed.some(tested)) return true;
	return completed[0]?.id === opId && displaysBinding(binding, completed);
}

function validDisplay(frame: ViewFrame): boolean {
	if (frame.kind === "reserve") return displaysFirstStart(frame);
	if (frame.kind === "complete") return displaysCompletion(frame);
	return true;
}

function validFrame(frame: ViewFrame, index: TestArcs): boolean {
	if (!validDisplay(frame)) return false;
	if (!frame.inFlight.every((firing) => validFiring(firing, index))) return false;
	return (frame.completed ?? []).every((firing) => {
		const source = frame.kind === "external" || index.sources.has(firing.transition);
		if (source && (firing.inputs.length > 0 || firing.tests.length > 0)) return false;
		return validFiring(firing, index);
	});
}

/** Checks test IDs and order. With a graph, also checks consuming inputs, tests and read bindings. */
export function hasValidTestEvidence(
	frames: readonly ViewFrame[],
	graph?: NetGraph,
	committedInFlight: readonly ViewInFlight[] = [],
): boolean {
	const index = graph === undefined ? observedTests(frames, committedInFlight) : indexTests(graph);
	if (index === null) return false;
	return (
		frames.every((frame) => validFrame(frame, index)) &&
		committedInFlight.every((firing) => validFiring(firing, index))
	);
}
