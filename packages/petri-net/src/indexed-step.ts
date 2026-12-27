import type { Candidate, EvaluatedArc, EvaluatedDemand, TransitionIndex } from "./candidate-binding.ts";
import { compareCandidates, validDemand } from "./candidate-binding.ts";
import type { NotABinding, NotEnabled } from "./fire.ts";
import { isSourceTransition, outputArcTokens } from "./fire.ts";
import type { NotAResult } from "./handlers.ts";
import { evaluateCompletion } from "./handlers.ts";
import type { PlaceId } from "./ids.ts";
import type { Changes } from "./index-notify.ts";
import { changed, createCandidates, notify } from "./index-notify.ts";
import type { IndexState } from "./index-state.ts";
import { countAt, placeIn } from "./index-state.ts";
import type { IndexedMarking } from "./indexed-marking.ts";
import { appendToIndex, consumeIndex, ownIndex, readIndex } from "./indexed-marking.ts";
import type { ArcMovement, Binding, HandlerResult, Transition } from "./net.ts";
import { removeIndexed } from "./place-index.ts";
import type { Result } from "./result.ts";
import { ok } from "./result.ts";
import type { BindingElement, ReservedElement, SelectionPolicy } from "./step.ts";
import type { Token } from "./token.ts";
import { materializeBinding } from "./token.ts";

type Demand = ReadonlyMap<PlaceId, ReadonlyMap<string, number>>;
type Allocation = {
	readonly element: BindingElement;
	readonly transition: Transition;
	readonly arcs: readonly EvaluatedArc[];
};

/** Result of an indexed reservation step: the updated owner, reserved firings with actual per-arc inputs, and budget flag. */
export type IndexedReservedStep = {
	readonly indexed: IndexedMarking;
	readonly reserved: readonly ReservedElement[];
	readonly limited: boolean;
	/** Set when refreshing candidates for the post-consumption marking threw; the reservation itself succeeded. */
	readonly refreshError?: unknown;
};

/** Result of completing a transition or firing a source on an indexed marking. */
export type IndexedCompletedTransition = {
	readonly indexed: IndexedMarking;
	readonly outputs: readonly ArcMovement[];
};

/** Lists all enabled elements (including sources) in the same order as the pure engine without consuming the owner. */
export function enabledElementsIndexed(indexed: IndexedMarking): readonly BindingElement[] {
	return list(readIndex(indexed), false);
}

/** Lists enabled elements eligible for automatic scheduling (excluding sources) without consuming the owner. */
export function enabledAutomaticElementsIndexed(indexed: IndexedMarking): readonly BindingElement[] {
	return list(readIndex(indexed), true);
}

function list(state: IndexState, automaticOnly: boolean): readonly BindingElement[] {
	return state.transitions.flatMap((owner) => {
		if (isSourceTransition(owner.transition)) {
			if (automaticOnly) return [];
			owner.listed ??= listSourceElements(state, owner);
			return owner.listed;
		}
		owner.listed ??= [...owner.enabled]
			.sort((left, right) => compareCandidates(left, right, state.places))
			.map((candidate) => elementFor(state, candidate));
		return owner.listed;
	});
}

function listSourceElements(state: IndexState, owner: TransitionIndex): readonly BindingElement[] {
	// A source has no variable inputs, so only the empty binding can be enabled.
	createCandidates(state, owner, undefined);
	return [...owner.enabled].map((candidate) => elementFor(state, candidate));
}

function elementFor(state: IndexState, candidate: Candidate): BindingElement {
	state.bindings.set(candidate.binding, candidate);
	return { transition: candidate.owner.transition.id, binding: candidate.binding };
}

/**
 * Reserves one compatible automatic step without evaluating any output arcs. Excludes source transitions from the
 * policy input and rejects any source or unknown transition returned by `policy` before mutating the index.
 * Counts every reserved firing against `limit`. If allocations exceed `limit`, reserves nothing and returns an unchanged
 * owner with `limited: true`. Throws a RangeError for negative or NaN limits.
 */
export function reserveStepIndexed(
	indexed: IndexedMarking,
	policy: SelectionPolicy,
	limit: number = Number.POSITIVE_INFINITY,
): IndexedReservedStep {
	const { state, taken } = selectIndexed(indexed, policy, limit);
	if (taken === undefined) {
		return { indexed: ownIndex(state), reserved: [], limited: true };
	}
	const changes: Changes = new Map();
	const reserved = consumeAllocations(state, taken, changes);
	try {
		notify(state, changes);
		return { indexed: ownIndex(state), reserved, limited: false };
	} catch (refreshError) {
		state.refreshFailed = true;
		return { indexed: ownIndex(state), reserved, limited: false, refreshError };
	}
}

/**
 * Consumes the owner and allocates against pre-step counts for a synchronous plain-net step. Plain transitions produce
 * outputs immediately; explicit variant transitions only reserve inputs. Excludes and rejects source transitions.
 */
export function stepIndexed(
	indexed: IndexedMarking,
	policy: SelectionPolicy,
	limit: number = Number.POSITIVE_INFINITY,
): {
	readonly indexed: IndexedMarking;
	readonly fired: readonly BindingElement[];
	readonly limited: boolean;
} {
	const { state, taken } = selectIndexed(indexed, policy, limit);
	if (taken === undefined) {
		return { indexed: ownIndex(state), fired: [], limited: true };
	}
	const changes: Changes = new Map();
	consumeAllocations(state, taken, changes);
	appendPlainOutputs(state, taken, changes);
	notify(state, changes);
	return { indexed: ownIndex(state), fired: taken.map(({ element }) => element), limited: false };
}

function selectIndexed(
	indexed: IndexedMarking,
	policy: SelectionPolicy,
	limit: number,
): { readonly state: IndexState; readonly taken: readonly Allocation[] | undefined } {
	checkLimit(limit);
	const state = consumeIndex(indexed);
	const taken = allocate(state, policy(list(state, true)));
	return { state, taken: taken.length > limit ? undefined : taken };
}

function checkLimit(limit: number): void {
	if (Number.isNaN(limit) || limit < 0) {
		throw new RangeError(`step limit must be a nonnegative number, got ${String(limit)}`);
	}
}

function appendPlainOutputs(state: IndexState, taken: readonly Allocation[], changes: Changes): void {
	for (const { transition, element } of taken) {
		if (transition.variants !== undefined) {
			continue;
		}
		for (const arc of transition.outputs) {
			appendToIndex(state, arc.place.id, outputArcTokens(transition, arc, element.binding), changes);
		}
	}
}

/**
 * Completes a reserved consuming transition on an indexed marking. All validation and output evaluation run before
 * mutating the index, so a returned error leaves `indexed` unspent and untouched.
 */
export function completeTransitionIndexed(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	indexed: IndexedMarking,
): Result<IndexedCompletedTransition, NotABinding | NotAResult> {
	if (isSourceTransition(transition)) {
		throw new Error(`${transition.id}: source transition must fire through fireSourceIndexed`);
	}
	return completeIndexed(transition, binding, result, indexed);
}

/**
 * Fires a source (environment) transition atomically on an indexed marking. Validates enablement and result before
 * mutating the index, so a returned error leaves `indexed` unspent and untouched.
 */
export function fireSourceIndexed(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	indexed: IndexedMarking,
): Result<IndexedCompletedTransition, NotABinding | NotEnabled | NotAResult> {
	if (!isSourceTransition(transition)) {
		throw new Error(`${transition.id}: not a source transition`);
	}
	return completeIndexed(transition, binding, result, indexed);
}

function completeIndexed(
	transition: Transition,
	binding: Binding,
	result: HandlerResult,
	indexed: IndexedMarking,
): Result<IndexedCompletedTransition, NotABinding | NotAResult> {
	readIndex(indexed);
	const evaluated = evaluateCompletion(transition, binding, result);
	return evaluated.ok ? ok(applyIndexedOutputs(indexed, evaluated.value)) : evaluated;
}

function applyIndexedOutputs(indexed: IndexedMarking, outputs: readonly ArcMovement[]): IndexedCompletedTransition {
	const state = consumeIndex(indexed);
	const changes: Changes = new Map();
	for (const movement of outputs) {
		appendToIndex(state, movement.place, movement.tokens, changes);
	}
	notify(state, changes);
	return { indexed: ownIndex(state), outputs };
}

function allocate(state: IndexState, elements: readonly BindingElement[]): readonly Allocation[] {
	const byId = new Map(state.transitions.map((owner) => [owner.transition.id, owner]));
	const reserved = new Map<PlaceId, Map<string, number>>();
	const taken: Allocation[] = [];
	for (const { transition, binding } of elements) {
		const element = { transition, binding };
		const owner = ownerOf(byId, element);
		const resolved = demandFor(state, owner, element);
		if (resolved !== undefined && fits(state, reserved, resolved.demand.counts)) {
			mergeDemand(reserved, resolved.demand.counts);
			taken.push({ element: resolved.element, transition: owner.transition, arcs: resolved.demand.arcs });
		}
	}
	return taken;
}

function ownerOf(byId: ReadonlyMap<string, TransitionIndex>, element: BindingElement): TransitionIndex {
	const owner = byId.get(element.transition);
	if (owner === undefined) {
		throw new Error(`the policy chose ${element.transition}, which is not a transition of the net`);
	}
	if (isSourceTransition(owner.transition)) {
		throw new Error(
			`the policy chose source transition ${element.transition}, which cannot be scheduled automatically`,
		);
	}
	return owner;
}

function demandFor(
	state: IndexState,
	owner: TransitionIndex,
	element: BindingElement,
): { readonly element: BindingElement; readonly demand: EvaluatedDemand } | undefined {
	const candidate = state.bindings.get(element.binding);
	if (candidate?.owner === owner) {
		const demand = cachedDemand(candidate);
		return demand === undefined ? undefined : { element, demand };
	}
	const binding = materializeBinding(element.binding, `${owner.transition.id}: policy binding`);
	const demand = validDemand(owner.transition, binding);
	return demand === undefined ? undefined : { element: { transition: element.transition, binding }, demand };
}

function cachedDemand(candidate: Candidate): EvaluatedDemand | undefined {
	return candidate.arcs !== undefined && candidate.demand !== undefined
		? { arcs: candidate.arcs, counts: candidate.demand }
		: undefined;
}

function fits(state: IndexState, reserved: Demand, demand: Demand): boolean {
	return [...demand].every(([place, counts]) =>
		[...counts].every(([key, need]) => countAt(state, place, key) - (reserved.get(place)?.get(key) ?? 0) >= need),
	);
}

function mergeDemand(total: Map<PlaceId, Map<string, number>>, demand: Demand): void {
	for (const [place, counts] of demand) {
		const combined = total.get(place) ?? new Map<string, number>();
		for (const [key, count] of counts) {
			combined.set(key, (combined.get(key) ?? 0) + count);
		}
		total.set(place, combined);
	}
}

function consumeAllocations(
	state: IndexState,
	taken: readonly Allocation[],
	changes: Changes,
): readonly ReservedElement[] {
	const reserved: ReservedElement[] = [];
	for (const { element, arcs } of taken) {
		reserved.push({
			transition: element.transition,
			binding: element.binding,
			inputs: consumeArcsIndexed(state, arcs, changes),
		});
	}
	return reserved;
}

function consumeArcsIndexed(
	state: IndexState,
	arcs: readonly EvaluatedArc[],
	changes: Changes,
): readonly ArcMovement[] {
	const inputs: ArcMovement[] = [];
	for (const arc of arcs) {
		inputs.push({ arcId: arc.arcId, place: arc.place, tokens: takeArcIndexed(state, arc, changes) });
	}
	return inputs;
}

function takeArcIndexed(state: IndexState, arc: EvaluatedArc, changes: Changes): readonly Token[] {
	const taken: Token[] = [];
	const indexedPlace = placeIn(state, arc.place);
	for (const key of arc.keys) {
		const removed = removeIndexed(indexedPlace, key);
		state.journal.push({ kind: "remove", place: arc.place, index: removed.index });
		changed(changes, arc.place, key);
		taken.push(removed.token);
	}
	if (indexedPlace.tokens.size === 0 && state.placeOrder.delete(arc.place)) {
		state.journal.push({ kind: "drop", place: arc.place });
	}
	return taken;
}
