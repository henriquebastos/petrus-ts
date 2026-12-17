import type { Binding, HandlerTransition, Marking, Net, TransitionId } from "@petrus/petri-net";
import { addTokens, completeHandler, fire, placeId, reserveHandler } from "@petrus/petri-net";
import type { Complete, LogEntry, Occurrence, Reserve } from "../src/index.ts";

/** The marking with every token of `tokens` added, place by place. */
export function withAdded(marking: Marking, tokens: Marking): Marking {
	return Object.entries(tokens).reduce((sum, [place, more]) => addTokens(sum, placeId(place), more), marking);
}

type ReplayState = {
	readonly marking: Marking;
	readonly inFlight: ReadonlyMap<string, { readonly transition: TransitionId; readonly binding: Binding }>;
};

/** Replays the log on `net` one entry at a time, from `first`. `undefined` when any step fails. */
export function replay(net: Net, first: Marking, log: readonly LogEntry[]): Marking | undefined {
	const result = log.reduce<ReplayState | undefined>(
		(state, entry) => (state === undefined ? undefined : replayEntry(net, state, entry)),
		{ marking: first, inFlight: new Map() },
	);
	return result?.marking;
}

function replayEntry(net: Net, state: ReplayState, entry: LogEntry): ReplayState | undefined {
	switch (entry.kind) {
		case "ingress":
			return { ...state, marking: withAdded(state.marking, entry.tokens) };
		case "occurrence":
			return replayOccurrence(net, state, entry);
		case "reserve":
			return replayReserve(net, state, entry);
		case "complete":
			return replayComplete(net, state, entry);
	}
}

function replayOccurrence(net: Net, state: ReplayState, entry: Occurrence): ReplayState | undefined {
	const transition = net.transitions.find((candidate) => candidate.id === entry.transition);
	const fired = transition === undefined ? undefined : fire(transition, entry.binding, state.marking);
	return fired?.ok === true ? { ...state, marking: fired.value } : undefined;
}

function findHandler(net: Net, id: TransitionId): HandlerTransition | undefined {
	return (net.handlers ?? []).find((candidate) => candidate.id === id);
}

function replayReserve(net: Net, state: ReplayState, entry: Reserve): ReplayState | undefined {
	const handler = findHandler(net, entry.transition);
	if (handler === undefined || state.inFlight.has(entry.opId)) {
		return undefined;
	}
	const reserved = reserveHandler(handler, entry.binding, state.marking);
	if (!reserved.ok) {
		return undefined;
	}
	const next = new Map(state.inFlight);
	next.set(entry.opId, { transition: entry.transition, binding: entry.binding });
	return { marking: reserved.value, inFlight: next };
}

function replayComplete(net: Net, state: ReplayState, entry: Complete): ReplayState | undefined {
	const active = state.inFlight.get(entry.opId);
	const handler = findHandler(net, entry.transition);
	if (active === undefined || handler === undefined || active.transition !== entry.transition) {
		return undefined;
	}
	return finishComplete(handler, active.binding, state, entry);
}

function finishComplete(
	handler: NonNullable<ReturnType<typeof findHandler>>,
	binding: Binding,
	state: ReplayState,
	entry: Complete,
): ReplayState | undefined {
	const completed = completeHandler(handler, binding, { variant: entry.variant, value: entry.value }, state.marking);
	if (!completed.ok) {
		return undefined;
	}
	const next = new Map(state.inFlight);
	next.delete(entry.opId);
	return { marking: completed.value, inFlight: next };
}

/** Equal markings: the same places with the same token lists. The order of places in the object does not count. */
export function sameMarking(left: Marking | undefined, right: Marking): boolean {
	const sorted = (marking: Marking): string =>
		JSON.stringify(Object.entries(marking).sort(([a], [b]) => a.localeCompare(b)));
	return left !== undefined && sorted(left) === sorted(right);
}
