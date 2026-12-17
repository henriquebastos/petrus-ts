import type { BindingElement, IndexedMarking, SelectionPolicy, TransitionId } from "@petrus/petri-net";
import { stepIndexed } from "@petrus/petri-net";
import type { Occurrence, Reserve, StartBudget } from "./net-instance.ts";
import { BrokenNetInstance } from "./net-instance.ts";

/** What one pure step fired: its occurrences, in firing order, and the marking after it. */
export type Stepped = { readonly fired: readonly Occurrence[]; readonly indexed: IndexedMarking };

/** What advancing operations produced: ordered log entries, split plain occurrences and handler reserves, and budget. */
export type AdvancedOperations = {
	readonly entries: readonly (Occurrence | Reserve)[];
	readonly fired: readonly Occurrence[];
	readonly reserved: readonly Reserve[];
	readonly indexed: IndexedMarking;
	readonly budget: StartBudget;
};

/**
 * Fires what the policy selects and stamps each occurrence with `at`. Consumes the index even when nothing fires.
 */
export function advance(policy: SelectionPolicy, indexed: IndexedMarking, at: number): Stepped {
	const step = stepIndexed(indexed, policy);
	const fired = step.fired.map(({ transition, binding }) => ({
		kind: "occurrence" as const,
		transition,
		binding,
		at,
	}));
	return { fired, indexed: step.indexed };
}

/** The most steps that one commit fires. A net that still fires after them would hold the Session line for ever. */
export const stepLimit = 1_000;

/**
 * Steps until the policy selects nothing, so that every commit leaves the net quiet. It returns every occurrence, in
 * firing order, and the marking after the last step. A net that fires `stepLimit` steps and can still fire is a bug in
 * the net, so it throws.
 */
export function advanceUntilQuiet(policy: SelectionPolicy, indexed: IndexedMarking, at: number): Stepped {
	const fired: Occurrence[] = [];
	let current = indexed;
	for (let steps = 0; ; steps += 1) {
		const stepped = advance(policy, current, at);
		if (stepped.fired.length === 0) {
			return { fired, indexed: stepped.indexed };
		}
		if (steps === stepLimit) {
			throw new BrokenNetInstance(`the net did not become quiet after ${String(stepLimit)} steps`);
		}
		fired.push(...stepped.fired);
		current = stepped.indexed;
	}
}

function plainOnlyPolicy(policy: SelectionPolicy, handlerIds: ReadonlySet<TransitionId>): SelectionPolicy {
	return (enabled) => policy(enabled.filter((element) => !handlerIds.has(element.transition)));
}

type AdvanceAcc = {
	readonly entries: (Occurrence | Reserve)[];
	readonly fired: Occurrence[];
	readonly reserved: Reserve[];
	logIndex: number;
};

/**
 * Advances plain transitions (atomic `occurrence`, bounded by `stepLimit`) and handler transitions (`reserve`, bounded
 * by `budget`) until the net is quiet. When handler starts pause on `budget`, plain transitions still execute atomically.
 * `nextIndex` is the log index of the first entry this call emits.
 */
export function advanceOperations(
	policy: SelectionPolicy,
	indexed: IndexedMarking,
	at: number,
	handlerIds: ReadonlySet<TransitionId>,
	budget: StartBudget,
	nextIndex: number,
): AdvancedOperations {
	const acc: AdvanceAcc = { entries: [], fired: [], reserved: [], logIndex: nextIndex };
	let current = indexed;
	let paused = budget.paused;
	const isHandler = (element: BindingElement): boolean => handlerIds.has(element.transition);
	const plainOnly = plainOnlyPolicy(policy, handlerIds);

	for (let steps = 0; ; steps += 1) {
		const used = budget.used + acc.reserved.length;
		const step = stepIndexed(current, paused ? plainOnly : policy, budget.ceiling - used, isHandler);
		if (step.limited) {
			paused = true;
			current = step.indexed;
			continue;
		}
		if (step.fired.length === 0) {
			return { ...acc, indexed: step.indexed, budget: { ceiling: budget.ceiling, used, paused } };
		}
		checkStepLimit(steps);
		appendStepElements(step.fired, handlerIds, at, acc);
		current = step.indexed;
	}
}

function checkStepLimit(steps: number): void {
	if (steps === stepLimit) {
		throw new BrokenNetInstance(`the net did not become quiet after ${String(stepLimit)} steps`);
	}
}

function appendStepElements(
	elements: readonly BindingElement[],
	handlerIds: ReadonlySet<TransitionId>,
	at: number,
	acc: AdvanceAcc,
): void {
	for (const element of elements) {
		if (handlerIds.has(element.transition)) {
			const entry: Reserve = {
				kind: "reserve",
				opId: `${element.transition}/${String(acc.logIndex)}`,
				transition: element.transition,
				binding: element.binding,
				at,
			};
			acc.entries.push(entry);
			acc.reserved.push(entry);
		} else {
			const entry: Occurrence = { kind: "occurrence", transition: element.transition, binding: element.binding, at };
			acc.entries.push(entry);
			acc.fired.push(entry);
		}
		acc.logIndex += 1;
	}
}
