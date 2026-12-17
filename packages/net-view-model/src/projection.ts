import type { HandlerTransition, Marking, Net } from "@petrus/petri-net";
import { enabledElements } from "@petrus/petri-net";
import type { NetGraph, ViewArc, ViewFrame } from "./model.ts";

/** Projects topology without serializing guards. Handler outputs are deduplicated to at most one arc per (handler, place). */
export function projectNet(net: Net): NetGraph {
	const handlers = net.handlers ?? [];
	return {
		nodes: [
			...net.places.map(({ id, colourSet }) => ({
				id: `place:${id}`,
				kind: "place" as const,
				name: id,
				detail: colourSet.name,
			})),
			...net.transitions.map(({ id, variables }) => ({
				id: `transition:${id}`,
				kind: "transition" as const,
				name: id,
				detail: Object.keys(variables).join(", "),
			})),
			...handlers.map(({ id, variables }) => ({
				id: `handler:${id}`,
				kind: "handler" as const,
				name: id,
				detail: Object.keys(variables).join(", "),
			})),
		],
		arcs: [
			...net.transitions.flatMap((transition) => [
				...transition.inputs.map((arc, index) => ({
					id: `${transition.id}:input:${String(index)}`,
					source: `place:${arc.place.id}`,
					target: `transition:${transition.id}`,
					label: arc.variables?.join(", ") ?? "expression",
				})),
				...transition.outputs.map((arc, index) => ({
					id: `${transition.id}:output:${String(index)}`,
					source: `transition:${transition.id}`,
					target: `place:${arc.place.id}`,
					label: "expression",
				})),
			]),
			...handlers.flatMap((handler) => [...handlerInputs(handler), ...handlerOutputs(handler)]),
		],
	};
}

function handlerInputs(handler: HandlerTransition): readonly ViewArc[] {
	return handler.inputs.map((arc, index) => ({
		id: `${handler.id}:input:${String(index)}`,
		source: `place:${arc.place.id}`,
		target: `handler:${handler.id}`,
		label: arc.variables?.join(", ") ?? "expression",
	}));
}

function handlerOutputs(handler: HandlerTransition): readonly ViewArc[] {
	const byPlace = new Map<string, Set<string>>();
	for (const [variantName, variant] of Object.entries(handler.variants)) {
		for (const arc of variant.outputs) {
			const variants = byPlace.get(arc.place.id) ?? new Set<string>();
			variants.add(variantName);
			byPlace.set(arc.place.id, variants);
		}
	}
	return [...byPlace.entries()].map(([dest, variants], index) => ({
		id: `${handler.id}:output:${String(index)}`,
		source: `handler:${handler.id}`,
		target: `place:${dest}`,
		label: [...variants].join(" | "),
	}));
}

/** Inspects a marking through Petrus: the marking itself and its enabled bindings. It does not fire any transition. */
export function inspectMarking(net: Net, marking: Marking): Pick<ViewFrame, "marking" | "enabled"> {
	return { marking, enabled: [...enabledElements(net, marking)] };
}

/** The frame of a marking that no entry of the log made: the first frame of a replay, or the one frame of a static net. */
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
