import type { Marking, Net } from "@petrus/petri-net";
import { enabledElements } from "@petrus/petri-net";
import type { LiveView } from "./live.ts";
import { markingChange } from "./marking-change.ts";
import type {
	AuthoredNet,
	NetGraph,
	Recording,
	ViewArc,
	ViewBusy,
	ViewFrame,
	ViewHandler,
	ViewMarking,
	ViewNode,
	ViewNote,
} from "./model.ts";
import { viewTokens } from "./model.ts";

/** Map from handler transition name to its declared variant names in `.pnet` order. */
export type HandlerVariants = Readonly<Record<string, readonly string[]>>;

/** Incremental state for folding runtime frames of one graph into its authored projection. */
export type AuthoredFold = {
	readonly frames: readonly ViewFrame[];
	/** Authored frame count after each runtime frame count `0..runtimeCount`. */
	readonly counts: readonly number[];
	/** Source runtime frame index for each emitted authored frame index. */
	readonly runtimeIndexes: readonly number[];
	/** Last runtime marking inspected while folding (used to check `result:` ingress deltas). */
	readonly lastRuntimeMarking: ViewMarking | undefined;
};

/** Projects a runtime graph and its stream of frames onto the authored net. */
export type AuthoredProjector = {
	readonly graph: NetGraph;
	readonly initial: AuthoredFold;
	readonly foldFrame: (state: AuthoredFold, frame: ViewFrame) => AuthoredFold;
	readonly foldFrames: (state: AuthoredFold, frames: readonly ViewFrame[]) => AuthoredFold;
	readonly filterMarking: (marking: ViewMarking) => ViewMarking;
};

type CompletionInfo = {
	readonly transition: string;
	readonly handler: boolean;
	readonly variant: string;
};

type AuthoredPlan = {
	readonly graph: NetGraph;
	readonly authoredPlaces: ReadonlySet<string>;
	readonly busyPlaces: ReadonlyMap<string, string>;
	readonly resultPlaces: ReadonlySet<string>;
	readonly wrappedTransitions: ReadonlySet<string>;
	readonly completions: ReadonlyMap<string, CompletionInfo>;
};

const emptyFold: AuthoredFold = {
	frames: [],
	counts: [0],
	runtimeIndexes: [],
	lastRuntimeMarking: undefined,
};

function variantsOf(handlerVariants: HandlerVariants | undefined, id: string): readonly string[] | undefined {
	if (handlerVariants === undefined || !Object.hasOwn(handlerVariants, id)) return undefined;
	return handlerVariants[id];
}

function transitionNode(
	id: string,
	variables: Readonly<Record<string, unknown>>,
	variants: readonly string[] | undefined,
): ViewNode {
	return {
		id: `transition:${id}`,
		kind: "transition",
		name: id,
		detail: Object.keys(variables).join(", "),
		...(variants !== undefined ? { variants: [...variants] } : {}),
	};
}

function inputArcsOf(
	id: string,
	inputs: readonly { readonly place: { readonly id: string }; readonly variables?: readonly string[] }[],
): readonly ViewArc[] {
	return inputs.map((arc, index) => ({
		id: `${id}:input:${String(index)}`,
		source: `place:${arc.place.id}`,
		target: `transition:${id}`,
		label: arc.variables?.join(", ") ?? "expression",
	}));
}

function groupedVariantArcs(
	transitionName: string,
	transitionNodeId: string,
	targets: ReadonlyMap<string, readonly string[]>,
): readonly ViewArc[] {
	return [...targets.entries()].map(([target, names], index) => ({
		id: `${transitionName}:output:${String(index)}`,
		source: transitionNodeId,
		target,
		label: names.join(" | "),
		variants: names,
	}));
}

function addTargetVariant(targets: Map<string, string[]>, target: string, variant: string): void {
	const existing = targets.get(target);
	if (existing === undefined) {
		targets.set(target, [variant]);
		return;
	}
	if (!existing.includes(variant)) existing.push(variant);
}

function handlerOutputArcs(handler: ViewHandler): readonly ViewArc[] {
	const targets = new Map<string, string[]>();
	for (const [variantName, variant] of Object.entries(handler.variants)) {
		for (const arc of variant.outputs) addTargetVariant(targets, `place:${arc.place.id}`, variantName);
	}
	return groupedVariantArcs(handler.id, `transition:${handler.id}`, targets);
}

/** Projects topology without serializing guards or merging parallel arcs. */
export function projectNet(net: Net, handlerVariants?: HandlerVariants): NetGraph {
	return {
		nodes: [
			...net.places.map(({ id, colourSet }) => ({
				id: `place:${id}`,
				kind: "place" as const,
				name: id,
				detail: colourSet.name,
			})),
			...net.transitions.map(({ id, variables }) => transitionNode(id, variables, variantsOf(handlerVariants, id))),
		],
		arcs: net.transitions.flatMap((transition) => [
			...inputArcsOf(transition.id, transition.inputs),
			...transition.outputs.map((arc, index) => ({
				id: `${transition.id}:output:${String(index)}`,
				source: `transition:${transition.id}`,
				target: `place:${arc.place.id}`,
				label: "expression",
			})),
		]),
	};
}

/** Projects an authored net (plain transitions plus handler declarations) directly onto its authored graph. */
export function projectAuthoredNet(authored: AuthoredNet): NetGraph {
	const base = projectNet(authored.net);
	return {
		nodes: [
			...base.nodes,
			...authored.handlers.map((handler) =>
				transitionNode(handler.id, handler.variables, Object.keys(handler.variants)),
			),
		],
		arcs: [
			...base.arcs,
			...authored.handlers.flatMap((handler) => [
				...inputArcsOf(handler.id, handler.inputs),
				...handlerOutputArcs(handler),
			]),
		],
	};
}

/** Inspects a marking through Petrus: the marking itself and its enabled bindings. It does not fire any transition. */
export function inspectMarking(net: Net, marking: Marking): Pick<ViewFrame, "marking" | "enabled"> {
	return { marking, enabled: [...enabledElements(net, marking)] };
}

/** The frame of a marking that no entry of the log made: the first frame of a replay, or the one frame of a static net. */
export function initialFrame(net: Net, marking: Marking): ViewFrame {
	return { kind: "initial", label: "Initial marking", at: null, binding: {}, ...inspectMarking(net, marking) };
}

function collectPlaceNames(nodes: readonly ViewNode[]): ReadonlySet<string> {
	return new Set(nodes.filter((node) => node.kind === "place").map((node) => node.name));
}

function registerWrapped(
	node: ViewNode,
	places: ReadonlySet<string>,
	wrappedTransitions: Set<string>,
	busyPlaces: Map<string, string>,
	resultPlaces: Set<string>,
	completions: Map<string, CompletionInfo>,
): void {
	const busyName = `${node.name}:busy`;
	const resultName = `${node.name}:result`;
	if (!places.has(busyName) || !places.has(resultName)) return;
	wrappedTransitions.add(node.name);
	busyPlaces.set(busyName, node.name);
	resultPlaces.add(resultName);
	registerCompletions(completions, node);
}

function isWrappedPlain(
	node: ViewNode,
	completions: ReadonlyMap<string, CompletionInfo>,
	transitionNames: ReadonlySet<string>,
): boolean {
	return node.variants === undefined && !completions.has(node.name) && transitionNames.has(`${node.name}:done`);
}

function registerPlainWrapped(
	transitions: readonly ViewNode[],
	transitionNames: ReadonlySet<string>,
	places: ReadonlySet<string>,
	wrappedTransitions: Set<string>,
	busyPlaces: Map<string, string>,
	resultPlaces: Set<string>,
	completions: Map<string, CompletionInfo>,
): void {
	for (const node of transitions) {
		if (isWrappedPlain(node, completions, transitionNames)) {
			registerWrapped(node, places, wrappedTransitions, busyPlaces, resultPlaces, completions);
		}
	}
}

function collectWrapped(
	nodes: readonly ViewNode[],
	places: ReadonlySet<string>,
): {
	readonly wrappedTransitions: Set<string>;
	readonly busyPlaces: Map<string, string>;
	readonly resultPlaces: Set<string>;
	readonly completions: Map<string, CompletionInfo>;
} {
	const wrappedTransitions = new Set<string>();
	const busyPlaces = new Map<string, string>();
	const resultPlaces = new Set<string>();
	const completions = new Map<string, CompletionInfo>();
	const transitions = nodes.filter((node) => node.kind === "transition");
	const transitionNames = new Set(transitions.map((node) => node.name));
	for (const node of transitions.filter((item) => item.variants !== undefined)) {
		registerWrapped(node, places, wrappedTransitions, busyPlaces, resultPlaces, completions);
	}
	registerPlainWrapped(
		transitions,
		transitionNames,
		places,
		wrappedTransitions,
		busyPlaces,
		resultPlaces,
		completions,
	);
	return { wrappedTransitions, busyPlaces, resultPlaces, completions };
}

function registerCompletions(completions: Map<string, CompletionInfo>, node: ViewNode): void {
	if (node.variants !== undefined) {
		for (const variant of node.variants) {
			completions.set(`${node.name}:${variant}`, { transition: node.name, handler: true, variant });
		}
		return;
	}
	completions.set(`${node.name}:done`, { transition: node.name, handler: false, variant: "done" });
}

function isInternalNode(
	node: ViewNode,
	busyPlaces: ReadonlyMap<string, string>,
	resultPlaces: ReadonlySet<string>,
	completions: ReadonlyMap<string, CompletionInfo>,
): boolean {
	if (node.kind === "place") return busyPlaces.has(node.name) || resultPlaces.has(node.name);
	return completions.has(node.name);
}

function collectVariantTargets(
	targets: Map<string, string[]>,
	sourceId: string,
	variant: string,
	arcs: readonly ViewArc[],
	internalNodeIds: ReadonlySet<string>,
): void {
	for (const arc of arcs) {
		if (arc.source === sourceId && !internalNodeIds.has(arc.target)) {
			addTargetVariant(targets, arc.target, variant);
		}
	}
}

function rewriteHandlerOutputs(
	node: ViewNode,
	arcs: readonly ViewArc[],
	internalNodeIds: ReadonlySet<string>,
	transitionIds: ReadonlyMap<string, string>,
): readonly ViewArc[] {
	const targets = new Map<string, string[]>();
	for (const variant of node.variants ?? []) {
		const sourceId = transitionIds.get(`${node.name}:${variant}`);
		if (sourceId !== undefined) collectVariantTargets(targets, sourceId, variant, arcs, internalNodeIds);
	}
	return groupedVariantArcs(node.name, node.id, targets);
}

function rewritePlainOutputs(
	node: ViewNode,
	arcs: readonly ViewArc[],
	internalNodeIds: ReadonlySet<string>,
	transitionIds: ReadonlyMap<string, string>,
): readonly ViewArc[] {
	const sourceId = transitionIds.get(`${node.name}:done`);
	if (sourceId === undefined) return [];
	return arcs
		.filter((arc) => arc.source === sourceId && !internalNodeIds.has(arc.target))
		.map((arc, index) => ({
			id: `${node.name}:output:${String(index)}`,
			source: node.id,
			target: arc.target,
			label: arc.label,
		}));
}

function buildAuthoredPlan(graph: NetGraph): AuthoredPlan {
	const places = collectPlaceNames(graph.nodes);
	const transitionIds = new Map(
		graph.nodes.filter((node) => node.kind === "transition").map((node) => [node.name, node.id] as const),
	);
	const { wrappedTransitions, busyPlaces, resultPlaces, completions } = collectWrapped(graph.nodes, places);
	const internalNodeIds = new Set(
		graph.nodes.filter((node) => isInternalNode(node, busyPlaces, resultPlaces, completions)).map((node) => node.id),
	);
	const nodes = graph.nodes.filter((node) => !internalNodeIds.has(node.id));
	const authoredPlaces = collectPlaceNames(nodes);
	const directArcs = graph.arcs.filter((arc) => !internalNodeIds.has(arc.source) && !internalNodeIds.has(arc.target));
	const wrappedNodes = nodes.filter((node) => node.kind === "transition" && wrappedTransitions.has(node.name));
	const rewrittenArcs = wrappedNodes.flatMap((node) =>
		node.variants !== undefined
			? rewriteHandlerOutputs(node, graph.arcs, internalNodeIds, transitionIds)
			: rewritePlainOutputs(node, graph.arcs, internalNodeIds, transitionIds),
	);
	return {
		graph: { nodes, arcs: [...directArcs, ...rewrittenArcs] },
		authoredPlaces,
		busyPlaces,
		resultPlaces,
		wrappedTransitions,
		completions,
	};
}

function filterMarkingBy(marking: ViewMarking, allowed: ReadonlySet<string>): ViewMarking {
	return Object.fromEntries(
		Object.entries(marking).filter(([place, tokens]) => allowed.has(place) && tokens.length > 0),
	);
}

function extractBusy(marking: ViewMarking, busyPlaces: ReadonlyMap<string, string>): ViewBusy | undefined {
	const entries: (readonly [string, readonly unknown[]])[] = [];
	for (const [busyPlace, transition] of busyPlaces) {
		const tokens = viewTokens(marking, busyPlace);
		if (tokens.length > 0) entries.push([transition, tokens]);
	}
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function isResultOnlyIngress(
	frame: ViewFrame,
	previous: ViewMarking | undefined,
	resultPlaces: ReadonlySet<string>,
): boolean {
	if (frame.kind !== "ingress" || !frame.label.startsWith("result:") || previous === undefined) return false;
	const change = markingChange(previous, frame.marking);
	const touched = [...Object.keys(change.added), ...Object.keys(change.removed)];
	return touched.length > 0 && touched.every((place) => resultPlaces.has(place));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapBusyBinding(binding: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	return Object.hasOwn(binding, "busy") && isRecord(binding.busy) ? binding.busy : binding;
}

function unwrapResultValue(binding: Readonly<Record<string, unknown>>): unknown {
	if (!Object.hasOwn(binding, "result") || !isRecord(binding.result)) return undefined;
	const value = Object.hasOwn(binding.result, "value") ? binding.result.value : undefined;
	return value === null ? undefined : value;
}

function projectOccurrence(
	frame: Extract<ViewFrame, { kind: "occurrence" }>,
	base: Pick<ViewFrame, "marking" | "busy" | "enabled">,
	plan: AuthoredPlan,
): ViewFrame {
	const completion = plan.completions.get(frame.label);
	if (completion !== undefined) return projectCompletion(frame, base, completion);
	const phase = plan.wrappedTransitions.has(frame.label) ? ("start" as const) : undefined;
	return {
		...base,
		kind: "occurrence",
		label: frame.label,
		at: frame.at,
		binding: frame.binding,
		...(phase !== undefined ? { phase } : {}),
	};
}

function projectCompletion(
	frame: Extract<ViewFrame, { kind: "occurrence" }>,
	base: Pick<ViewFrame, "marking" | "busy" | "enabled">,
	completion: CompletionInfo,
): ViewFrame {
	const binding = unwrapBusyBinding(frame.binding);
	const result = completion.handler ? unwrapResultValue(frame.binding) : undefined;
	return {
		...base,
		kind: "occurrence",
		label: completion.transition,
		at: frame.at,
		binding,
		phase: "complete",
		...(completion.handler ? { variant: completion.variant } : {}),
		...(result !== undefined ? { result } : {}),
	};
}

function projectFrame(frame: ViewFrame, plan: AuthoredPlan): ViewFrame {
	const busy = extractBusy(frame.marking, plan.busyPlaces);
	const base: Pick<ViewFrame, "marking" | "busy" | "enabled"> = {
		marking: filterMarkingBy(frame.marking, plan.authoredPlaces),
		...(busy !== undefined ? { busy } : {}),
		enabled: frame.enabled.filter((item) => !plan.completions.has(item.transition)),
	};
	if (frame.kind === "occurrence") return projectOccurrence(frame, base, plan);
	return { ...frame, ...base };
}

function foldBatchWithPlan(plan: AuthoredPlan, state: AuthoredFold, incoming: readonly ViewFrame[]): AuthoredFold {
	if (incoming.length === 0) return state;
	const frames = [...state.frames];
	const counts = [...state.counts];
	const runtimeIndexes = [...state.runtimeIndexes];
	let lastRuntimeMarking = state.lastRuntimeMarking;
	for (const frame of incoming) {
		const runtimeIndex = counts.length - 1;
		if (!isResultOnlyIngress(frame, lastRuntimeMarking, plan.resultPlaces)) {
			frames.push(projectFrame(frame, plan));
			runtimeIndexes.push(runtimeIndex);
		}
		counts.push(frames.length);
		lastRuntimeMarking = frame.marking;
	}
	return { frames, counts, runtimeIndexes, lastRuntimeMarking };
}

/** Creates an incremental projector that folds a runtime graph and frame stream onto its authored view. */
export function createAuthoredProjector(graph: NetGraph): AuthoredProjector {
	const plan = buildAuthoredPlan(graph);
	return {
		graph: plan.graph,
		initial: emptyFold,
		foldFrame: (state, frame) => foldBatchWithPlan(plan, state, [frame]),
		foldFrames: (state, frames) => foldBatchWithPlan(plan, state, frames),
		filterMarking: (marking) => filterMarkingBy(marking, plan.authoredPlaces),
	};
}

/** Maps host note positions from runtime frame counts to authored frame counts. */
export function remapAuthoredNotes(notes: readonly ViewNote[], counts: readonly number[]): readonly ViewNote[] {
	const maxIndex = Math.max(0, counts.length - 1);
	return notes.map((note) => ({
		...note,
		position: counts[Math.min(Math.max(0, note.position), maxIndex)] ?? 0,
	}));
}

/** Maps a runtime frame index to the corresponding authored frame index. */
export function runtimeToAuthoredIndex(counts: readonly number[], runtimeIndex: number): number {
	if (counts.length <= 1) return 0;
	const clamped = Math.min(Math.max(0, runtimeIndex), counts.length - 2);
	const count = counts[clamped + 1] ?? 0;
	return Math.max(0, count - 1);
}

/** Projects a runtime recording onto its authored graph and folded frames. */
export function toAuthoredRecording(recording: Recording): Recording {
	const projector = createAuthoredProjector(recording);
	const state = projector.foldFrames(projector.initial, recording.frames);
	return {
		...recording,
		nodes: projector.graph.nodes,
		arcs: projector.graph.arcs,
		frames: state.frames,
		committedMarking: projector.filterMarking(recording.committedMarking),
	};
}

/** Projects a live view onto its authored recording and remapped host notes. */
export function toAuthoredLiveView(view: LiveView): LiveView {
	if (view.recording === null) return view;
	const projector = createAuthoredProjector(view.recording);
	const state = projector.foldFrames(projector.initial, view.recording.frames);
	return {
		...view,
		recording: {
			...view.recording,
			nodes: projector.graph.nodes,
			arcs: projector.graph.arcs,
			frames: state.frames,
			committedMarking: projector.filterMarking(view.recording.committedMarking),
		},
		notes: remapAuthoredNotes(view.notes, state.counts),
	};
}
