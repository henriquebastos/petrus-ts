import { bindingArcs } from "./binding.ts";
import { isSourceTransition } from "./fire.ts";
import type { Marking } from "./marking.ts";
import type { ColourSet, HandlerTransition, Net, Place, Transition } from "./net.ts";
import { tokenKey } from "./token.ts";

/**
 * Lists what makes a net unusable: an id used twice, an arc to a place that is not in the net, a transition with
 * neither consuming inputs nor outputs, tests without a consuming input, a variable that is not declared or is on no variable input or read arc, a variable
 * whose colour set is not the colour set of a place it takes from, or a variant domain entry outside its colour set.
 * An empty list means the net is well formed. A runtime refuses a net with problems.
 */
export function netProblems(net: Net): readonly string[] {
	const transitions = [...net.transitions.values()];
	return [
		...duplicateIds(net.places.map((place) => place.id)),
		...duplicateIds(transitions.map((transition) => transition.id)),
		...transitions.flatMap((transition) => arcProblems(net, transition)),
		...transitions.flatMap(isolationProblems),
		...transitions.flatMap(variantProblems),
		...transitions.flatMap(variableProblems),
		...transitions.flatMap(joinKeyProblems),
	];
}

/**
 * Lists what makes a marking wrong for the net: a place that is not in the net, a place listed with no tokens,
 * or a token outside its place's colour set. An empty list means the marking is a marking of the net.
 */
export function markingProblems(net: Net, marking: Marking): readonly string[] {
	return Object.entries(marking).flatMap(([id, tokens]) => {
		const place = net.places.find((candidate) => candidate.id === id);
		if (place === undefined) {
			return [`marking: place ${id} is not in the net`];
		}
		const empty = tokens.length === 0 ? [`marking: place ${id} is listed with no tokens`] : [];
		const outside = tokens
			.filter((token) => !place.colourSet.contains(token))
			.map((token) => `marking: ${tokenKey(token)} on ${id} is not in ${place.colourSet.name}`);
		return [...empty, ...outside];
	});
}

function duplicateIds(ids: readonly string[]): readonly string[] {
	const uses = new Map<string, number>();
	const empty: string[] = [];
	for (const id of ids) {
		if (id.length === 0) {
			empty.push("id must be non-empty");
		}
		uses.set(id, (uses.get(id) ?? 0) + 1);
	}
	return [
		...empty,
		...[...uses].filter(([, count]) => count > 1).map(([id, count]) => `${id}: id used ${String(count)} times`),
	];
}

function outputArcsOf(transition: Transition): readonly { readonly place: Place }[] {
	return transition.variants === undefined
		? transition.outputs
		: Object.values(transition.variants).flatMap((variant) => variant.outputs);
}

function arcProblems(net: Net, transition: Transition): readonly string[] {
	return [bindingArcs(transition), outputArcsOf(transition), transition.inhibitors ?? []]
		.flat()
		.filter((arc) => !net.places.includes(arc.place))
		.map((arc) => `${transition.id}: place ${arc.place.id} is not in the net`);
}

function isolationProblems(transition: Transition): readonly string[] {
	if (transition.inputs.length > 0) return [];
	if (outputArcsOf(transition).length === 0) {
		return [`${transition.id}: transition has neither consuming inputs nor outputs`];
	}
	return isSourceTransition(transition) ? [] : [transition.id + ": read and inhibitor arcs require a consuming input"];
}

function variantProblems(transition: Transition): readonly string[] {
	return transition.variants === undefined ? [] : handlerDomainProblems(transition);
}

function handlerDomainProblems(handler: HandlerTransition): readonly string[] {
	const entries = Object.entries(handler.variants);
	if (entries.length === 0) {
		return [`${handler.id}: handler has no variants`];
	}
	return entries.flatMap(([name, variant]) => [
		...(name.length === 0 ? [`${handler.id}: variant name must be non-empty`] : []),
		...(variant.domain ?? [])
			.filter((token) => !variant.value.contains(token))
			.map((token) => `${handler.id}:${name}: domain ${tokenKey(token)} is not in ${variant.value.name}`),
	]);
}

function joinKeyProblems(transition: Transition): readonly string[] {
	return Object.keys(transition.joinKeys ?? {})
		.filter((name) => !Object.hasOwn(transition.variables, name))
		.map((name) => `${transition.id}: joinKeys variable ${name} is not declared`);
}

type VariableUse = { readonly place: Place; readonly variable: string; readonly colourSet: ColourSet | undefined };

function variableProblems(transition: Transition): readonly string[] {
	const declared = new Map(Object.entries(transition.variables));
	const uses = bindingArcs(transition).flatMap((arc) =>
		arc.variables !== undefined
			? Array.from(arc.variables.values(), (variable) => ({
					place: arc.place,
					variable,
					colourSet: declared.get(variable),
				}))
			: [],
	);
	const unused = [...declared.keys()]
		.filter((variable) => !uses.some((use) => use.variable === variable))
		.map((variable) => `${transition.id}: variable ${variable} is on no variable input or read arc`);
	return [...unused, ...uses.flatMap((use) => useProblems(transition, use))];
}

function useProblems(transition: Transition, use: VariableUse): readonly string[] {
	if (use.colourSet === undefined) {
		return [`${transition.id}: variable ${use.variable} on ${use.place.id} is not declared`];
	}
	if (use.colourSet === use.place.colourSet) {
		return [];
	}
	return [
		`${transition.id}: variable ${use.variable} has colour set ${use.colourSet.name}, place ${use.place.id} has ${use.place.colourSet.name}`,
	];
}
