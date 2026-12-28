import type { HandlerTransition, InputArc, Marking, Net, PlainTransition, Transition } from "@petrus/petri-net";
import {
	DEFAULT_VARIANT,
	enabledElements,
	inputArcId,
	isHandlerTransition,
	isSourceTransition,
	outputArcId,
	testArcId,
} from "@petrus/petri-net";
import type { NetGraph, ViewArc, ViewFrame, ViewNode } from "./model.ts";

/**
 * Projects an authored net directly into one unified `NetGraph` without synthetic places or serializing guards.
 * Groups distinct handler variants targeting the same destination slot onto one labelled edge while preserving
 * parallel arcs within a variant as distinct edges with stable `arcIds`.
 */
export function projectNet(net: Net): NetGraph {
	return {
		nodes: [...Array.from(net.places.values(), placeNode), ...Array.from(net.transitions.values(), transitionNode)],
		arcs: [...net.transitions.values()].flatMap(transitionArcs),
	};
}

function placeNode(place: Net["places"][number]): ViewNode {
	return {
		id: `place:${place.id}`,
		kind: "place",
		name: place.id,
		detail: place.colourSet.name,
	};
}

function transitionNode(transition: Transition): ViewNode {
	const detail = Object.keys(transition.variables).join(", ");
	const source = isSourceTransition(transition) ? { source: true as const } : {};
	if (isHandlerTransition(transition)) {
		return {
			id: `handler:${transition.id}`,
			kind: "handler",
			name: transition.id,
			detail,
			...source,
			variants: Object.keys(transition.variants),
		};
	}
	return {
		id: `transition:${transition.id}`,
		kind: "transition",
		name: transition.id,
		detail,
		...source,
	};
}

function transitionArcs(transition: Transition): readonly ViewArc[] {
	return isHandlerTransition(transition)
		? [...inputArcsOf(transition, `handler:${transition.id}`), ...handlerOutputArcs(transition)]
		: [...inputArcsOf(transition, `transition:${transition.id}`), ...plainOutputArcs(transition)];
}

function inscription(arc: InputArc, kind: ViewArc["kind"]): Pick<ViewArc, "label" | "readVariables"> {
	if (arc.variables === undefined) return { label: "expression" };
	const variables: string[] = [];
	Array.prototype.forEach.call(arc.variables, (name: string) => variables.push(name));
	const label = variables.join(", ");
	return kind === "read" ? { label, readVariables: variables } : { label };
}

function inputArcsOf(transition: Transition, target: string): readonly ViewArc[] {
	function incoming(arcs: readonly InputArc[], kind?: ViewArc["kind"]): ViewArc[] {
		return Array.from(arcs.values(), (arc, index) => {
			const id = kind === undefined ? inputArcId(transition.id, index) : testArcId(transition.id, kind, index);
			return {
				id,
				source: `place:${arc.place.id}`,
				target,
				arcIds: [id],
				...(kind === undefined ? {} : { kind }),
				...inscription(arc, kind),
			};
		});
	}
	return [
		...incoming(transition.inputs),
		...incoming(transition.reads ?? [], "read"),
		...incoming(transition.inhibitors ?? [], "inhibitor"),
	];
}

function plainOutputArcs(transition: PlainTransition): readonly ViewArc[] {
	return Array.from(transition.outputs.values(), (arc, index) => {
		const id = outputArcId(transition.id, DEFAULT_VARIANT, index);
		return {
			id,
			source: `transition:${transition.id}`,
			target: `place:${arc.place.id}`,
			label: "expression",
			arcIds: [id],
		};
	});
}

type OutputGroup = {
	readonly place: string;
	readonly variants: string[];
	readonly arcIds: string[];
};

/**
 * Groups the k-th output arc to `place` across distinct variants of `handler` so different variants sharing a
 * destination get one grouped label (`pass | warn`) while parallel arcs within one variant stay distinct edges.
 */
function handlerOutputArcs(handler: HandlerTransition): readonly ViewArc[] {
	const groups = new Map<string, OutputGroup>();
	for (const [variantName, variant] of Object.entries(handler.variants)) {
		addVariantOutputGroups(handler, variantName, variant.outputs, groups);
	}
	return [...groups.values()].map((group) => ({
		id: group.arcIds[0] ?? `${handler.id}:output:${group.place}`,
		source: `handler:${handler.id}`,
		target: `place:${group.place}`,
		label: group.variants.join(" | "),
		variants: group.variants,
		arcIds: group.arcIds,
	}));
}

function addVariantOutputGroups(
	handler: HandlerTransition,
	variantName: string,
	outputs: readonly { readonly place: { readonly id: string } }[],
	groups: Map<string, OutputGroup>,
): void {
	const slotCounts = new Map<string, number>();
	for (const [index, arc] of outputs.entries()) {
		const place = arc.place.id;
		const slot = slotCounts.get(place) ?? 0;
		slotCounts.set(place, slot + 1);
		const key = `${place}\0${String(slot)}`;
		const group = groups.get(key) ?? { place, variants: [], arcIds: [] };
		group.variants.push(variantName);
		group.arcIds.push(outputArcId(handler.id, variantName, index));
		groups.set(key, group);
	}
}

/** Inspects a marking through Petrus: the marking itself and its enabled bindings. It does not fire any transition. */
export function inspectMarking(net: Net, marking: Marking): Pick<ViewFrame, "marking" | "enabled"> {
	return { marking, enabled: [...enabledElements(net, marking)] };
}

/** The initial frame of a marking for static preview or an empty net instance. */
export function initialFrame(net: Net, marking: Marking): ViewFrame {
	return {
		kind: "initial",
		label: "Initial marking",
		at: null,
		binding: {},
		inFlight: [],
		...inspectMarking(net, marking),
	};
}
