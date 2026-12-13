import type { InhibitorArc, InputArc, Marking, Net, TransitionId } from "@petrus/petri-net";
import { enabledElements } from "@petrus/petri-net";
import type { NetGraph, ViewArc, ViewFrame } from "./model.ts";

function incoming(
	id: TransitionId,
	arcs: readonly (InputArc | InhibitorArc)[] = [],
	kind?: ViewArc["kind"],
): readonly ViewArc[] {
	return arcs.map((arc, index) => ({
		id: `${id}:${kind ?? "input"}:${String(index)}`,
		source: `place:${arc.place.id}`,
		target: `transition:${id}`,
		label: arc.variables?.join(", ") ?? "expression",
		...(kind === undefined ? {} : { kind }),
	}));
}

/** Projects topology without serializing guards or merging parallel arcs. */
export function projectNet(net: Net): NetGraph {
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
		],
		arcs: net.transitions.flatMap((transition) => [
			...incoming(transition.id, transition.inputs),
			...incoming(transition.id, transition.reads, "read"),
			...incoming(transition.id, transition.inhibitors, "inhibitor"),
			...transition.outputs.map((arc, index) => ({
				id: `${transition.id}:output:${String(index)}`,
				source: `transition:${transition.id}`,
				target: `place:${arc.place.id}`,
				label: "expression",
			})),
		]),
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
