import fc from "fast-check";
import type {
	Binding,
	BindingElement,
	InputArc,
	Marking,
	Net,
	PlaceId,
	PlainTransition,
	SelectionPolicy,
	Token,
	Transition,
} from "../src/index.ts";
import type { fire } from "../src/index.ts";
import type { Choice } from "./arbitraries.ts";
import {
	canonical,
	choiceArbitrary,
	chooseBinding,
	markingArbitrary,
	places,
	ordinaryTransition,
} from "./arbitraries.ts";

/** Any function with the shape of `fire`. Gate fixtures pass broken versions here. */
export type Fire = typeof fire;

/** The reference model: a mutable list of tokens per place, written in the plainest possible way. */
export type Model = { tokens: Map<PlaceId, Token[]> };

type Real = { marking: Marking };

/** The model's own read of a marking, kept apart from `tokensAt` so a bug there cannot agree with itself. */
export function ownTokens(marking: Marking, place: PlaceId): readonly Token[] {
	return new Map(Object.entries(marking)).get(place) ?? [];
}

function count(tokens: readonly Token[], token: Token): number {
	return tokens.filter((candidate) => canonical(candidate) === canonical(token)).length;
}

/** The tokens each input place must give, in arc order: a variable arc's values, or an expression arc's result. */
function modelDemand(arcs: readonly InputArc[], binding: Binding): ReadonlyMap<PlaceId, readonly Token[]> {
	const demand = new Map<PlaceId, Token[]>();
	for (const arc of arcs.values()) {
		const taken = demand.get(arc.place.id) ?? [];
		if (arc.variables !== undefined) {
			taken.push(...Array.from(arc.variables.values(), (variable) => binding[variable] ?? null));
		} else {
			taken.push(...arc.expression(binding).values());
		}
		demand.set(arc.place.id, taken);
	}
	return demand;
}

/** A binding has a value in the variable's colour set for each variable and nothing else, and its guard holds. */
function modelIsBinding(transition: Transition, binding: Binding): boolean {
	const variables = Object.entries(transition.variables);
	const exactNames =
		Object.keys(binding).length === variables.length && variables.every(([name]) => Object.hasOwn(binding, name));
	return (
		exactNames &&
		variables.every(([name, colourSet]) => colourSet.contains(binding[name] ?? null)) &&
		transition.guard(binding)
	);
}

type Tokens = ReadonlyMap<PlaceId, readonly Token[]>;

function supplies(tokens: Tokens, demand: Tokens): boolean {
	return [...demand].every(([place, taken]) =>
		taken.every((token) => count(tokens.get(place) ?? [], token) >= count(taken, token)),
	);
}

function combinedDemand(inputs: Tokens, transition: Transition, binding: Binding): Tokens {
	const required = new Map(inputs);
	for (const [place, read] of modelDemand(transition.reads ?? [], binding)) {
		required.set(place, [...(required.get(place) ?? []), ...read]);
	}
	return required;
}

function unblocked(tokens: Tokens, transition: Transition, binding: Binding): boolean {
	return (transition.inhibitors ?? []).every((arc) =>
		arc.expression(binding).every((token) => count(tokens.get(arc.place.id) ?? [], token) === 0),
	);
}

/** Only inputs count toward the minimum demand of an automatic firing. */
export function modelEnables(tokens: Tokens, transition: Transition, binding: Binding): boolean {
	if (!modelIsBinding(transition, binding)) return false;
	const consumed = modelDemand(transition.inputs, binding);
	if (transition.inputs.length > 0 && [...consumed.values()].every((taken) => taken.length === 0)) return false;
	return supplies(tokens, combinedDemand(consumed, transition, binding)) && unblocked(tokens, transition, binding);
}

function distinct(tokens: readonly Token[]): readonly Token[] {
	const values = new Map<string, Token>();
	for (const token of tokens) {
		const key = canonical(token);
		if (!values.has(key)) values.set(key, token);
	}
	return [...values.values()];
}

/** Keep the first representative of each value in input order, then read order. */
export function modelBindings(tokens: Tokens, transition: Transition): readonly Binding[] {
	const arcs = [...transition.inputs.values(), ...(transition.reads ?? []).values()];
	let partials: Binding[] = [{}];
	for (const name of Object.keys(transition.variables)) {
		const sources = arcs.filter((arc) => arc.variables?.includes(name) === true);
		const values = distinct(sources.flatMap((arc) => tokens.get(arc.place.id) ?? []));
		partials = partials.flatMap((partial) => values.map((token) => ({ ...partial, [name]: token })));
	}
	return partials.filter((binding) => modelEnables(tokens, transition, binding));
}

type Mode = "reserve" | "fire";
type Occurrence = { readonly candidate: BindingElement; readonly transition: Transition };

function shares(
	left: Occurrence,
	tests: readonly InputArc[] | undefined,
	right: Occurrence,
	effects: readonly InputArc[],
): boolean {
	if (tests === undefined) return false;
	const wanted = modelDemand(tests, left.candidate.binding);
	const changed = modelDemand(effects, right.candidate.binding);
	return [...wanted].some(([place, tokens]) => tokens.some((token) => count(changed.get(place) ?? [], token) > 0));
}

function before(left: Occurrence, right: Occurrence, mode: Mode): boolean {
	if (left === right) return false;
	if (shares(left, left.transition.reads, right, right.transition.inputs)) return true;
	return (
		mode === "fire" &&
		right.transition.variants === undefined &&
		shares(left, left.transition.inhibitors, right, right.transition.outputs)
	);
}

/** Try the whole order again after each choice, comparing pairs directly. */
function replayOrder(choices: readonly Occurrence[], mode: Mode): Occurrence[] | undefined {
	const left = [...choices];
	const order: Occurrence[] = [];
	while (left.length > 0) {
		const ready = left.findIndex((choice) => !left.some((other) => before(other, choice, mode)));
		if (ready === -1) return undefined;
		order.push(...left.splice(ready, 1));
	}
	return order;
}

function automaticTransition(net: Net, candidate: BindingElement): Transition {
	const transition = net.transitions.find((each) => each.id === candidate.transition);
	if (transition === undefined || transition.inputs.length === 0) {
		throw new Error(`invalid candidate ${candidate.transition}`);
	}
	return transition;
}

/** Test the original marking, then allocate only inputs. A reservation never evaluates outputs. */
export function modelAllocation(tokens: Tokens, net: Net, policy: SelectionPolicy, mode: Mode): readonly Occurrence[] {
	const eligible = [...net.transitions.values()]
		.filter((transition) => transition.inputs.length > 0)
		.flatMap((transition) =>
			modelBindings(tokens, transition).map((binding) => ({ transition: transition.id, binding })),
		);
	const remaining: Model = { tokens: new Map([...tokens].map(([place, list]) => [place, [...list]])) };
	const taken: Occurrence[] = [];
	let order: Occurrence[] = [];
	for (const candidate of policy(eligible).values()) {
		const transition = automaticTransition(net, candidate);
		if (!modelEnables(tokens, transition, candidate.binding)) continue;
		if (!supplies(remaining.tokens, modelDemand(transition.inputs, candidate.binding))) continue;
		const choice = { candidate, transition };
		const trial = replayOrder([...taken, choice], mode);
		if (trial === undefined) continue;
		order = trial;
		taken.push(choice);
		modelTake(remaining, transition, candidate.binding);
	}
	return order;
}

function modelFire(model: Model, transition: PlainTransition, binding: Binding): void {
	modelTake(model, transition, binding);
	modelGive(model, transition, binding);
}

export function modelGive(model: Model, transition: PlainTransition, binding: Binding): void {
	for (const arc of transition.outputs.values()) {
		model.tokens.set(arc.place.id, [...(model.tokens.get(arc.place.id) ?? []), ...arc.expression(binding).values()]);
	}
}

export function modelTake(model: Model, transition: Transition, binding: Binding): void {
	for (const [place, taken] of modelDemand(transition.inputs, binding)) {
		const left = [...(model.tokens.get(place) ?? [])];
		for (const token of taken) {
			left.splice(
				left.findIndex((candidate) => canonical(candidate) === canonical(token)),
				1,
			);
		}
		model.tokens.set(place, left);
	}
}

function assertSameTokens(model: Model, marking: Marking): void {
	for (const place of places) {
		const actual = canonical(ownTokens(marking, place.id));
		const expected = canonical(model.tokens.get(place.id) ?? []);
		if (actual !== expected) {
			throw new Error(`place ${place.id}: fire gave ${actual}, the model gave ${expected}`);
		}
	}
	const listed = Object.entries(marking).filter(([, tokens]) => tokens.length > 0).length;
	if (listed !== Object.keys(marking).length) {
		throw new Error(`fire gave an empty place: ${JSON.stringify(marking)}`);
	}
}

class FireCommand implements fc.Command<Model, Real> {
	readonly #fire: Fire;
	readonly transition: PlainTransition;
	readonly choice: Choice;
	binding: Binding = {};

	constructor(fireUnderTest: Fire, transition: PlainTransition, choice: Choice) {
		this.#fire = fireUnderTest;
		this.transition = transition;
		this.choice = choice;
	}

	check(): boolean {
		return true;
	}

	run(model: Model, real: Real): void {
		this.binding = chooseBinding(this.transition, (place) => model.tokens.get(place) ?? [], this.choice);
		const enabled = modelEnables(model.tokens, this.transition, this.binding);
		const fired = this.#fire(this.transition, this.binding, real.marking);
		if (fired.ok !== enabled) {
			throw new Error(`fire said ok=${String(fired.ok)}, the model said enabled=${String(enabled)}`);
		}
		if (!fired.ok) {
			return;
		}
		modelFire(model, this.transition, this.binding);
		real.marking = fired.value;
		assertSameTokens(model, real.marking);
	}

	toString(): string {
		return `fire(${this.transition.id}, ${canonical(this.binding)})`;
	}
}

/** The gate fixtures model ordinary arcs only. Test the real engine with all arc kinds. */
export function modelProperty(
	fireUnderTest: Fire,
	transitions: fc.Arbitrary<PlainTransition> = ordinaryTransition,
): fc.IProperty<[Marking, Iterable<fc.Command<Model, Real>>]> {
	const command = fc
		.tuple(transitions, choiceArbitrary)
		.map(([transition, choice]) => new FireCommand(fireUnderTest, transition, choice));
	return fc.property(markingArbitrary, fc.commands([command], { maxCommands: 30 }), (initial, commands) => {
		const setup = (): { model: Model; real: Real } => ({
			model: { tokens: new Map(places.map((place) => [place.id, [...ownTokens(initial, place.id)]])) },
			real: { marking: initial },
		});
		fc.modelRun(setup, commands);
	});
}
