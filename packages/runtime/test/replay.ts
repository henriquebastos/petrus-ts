import type { Marking, Net, PlaceId, Token } from "@petrus/petri-net";
import { addTokens, markingProblems, placeId, removeTokens, tokenKey } from "@petrus/petri-net";
import type { NetInstanceSnapshot } from "../src/index.ts";

/** Equal markings: same places with the same token multisets (order ignored). */
export function sameMarking(one: Marking, other: Marking): boolean {
	const places = new Set([...Object.keys(one), ...Object.keys(other)]);
	return [...places].every((place) => canonicalList(one, placeId(place)) === canonicalList(other, placeId(place)));
}

function canonicalList(marking: Marking, place: PlaceId): string {
	const tokens = Object.hasOwn(marking, place) ? (marking[place] ?? []) : [];
	return JSON.stringify(tokens.map(tokenKey).toSorted());
}

/**
 * Verifies a sequence of self-contained revisions from `initial`:
 * - every revision's marking fits `net`;
 * - every ID in `lastChange.started` resolves within that revision alone;
 * - applying `lastChange` arc movements step by step reproduces every revision's exact marking.
 */
export function verifyRevisionHistory(net: Net, history: readonly NetInstanceSnapshot[]): boolean {
	let current: Marking = {};
	for (const snapshot of history) {
		const next = verifyOneRevision(net, current, snapshot);
		if (next === undefined) {
			return false;
		}
		current = next;
	}
	return true;
}

function verifyOneRevision(net: Net, previous: Marking, snapshot: NetInstanceSnapshot): Marking | undefined {
	if (markingProblems(net, snapshot.marking).length > 0 || !startsResolveLocally(snapshot)) {
		return undefined;
	}
	if (snapshot.lastChange === null) {
		return previous;
	}
	const next = applyRevisionChange(previous, snapshot);
	return sameMarking(next, snapshot.marking) ? next : undefined;
}

function startsResolveLocally(snapshot: NetInstanceSnapshot): boolean {
	const change = snapshot.lastChange;
	if (change === null) {
		return true;
	}
	return change.started.every(
		(id) => Object.hasOwn(snapshot.activeFirings, id) || change.completed.some((firing) => firing.id === id),
	);
}

function applyRevisionChange(previous: Marking, snapshot: NetInstanceSnapshot): Marking {
	const change = snapshot.lastChange;
	if (change === null || change.kind === "budget") {
		return previous;
	}
	if (change.kind === "init") {
		return snapshot.marking;
	}
	if (change.kind === "reserve") {
		return applyReservations(previous, snapshot);
	}
	return applyCompletions(previous, change.completed);
}

function applyReservations(previous: Marking, snapshot: NetInstanceSnapshot): Marking {
	let marking = previous;
	for (const id of snapshot.lastChange?.started ?? []) {
		marking = removeInputs(marking, snapshot.activeFirings[id]);
	}
	return marking;
}

function removeInputs(marking: Marking, active: NetInstanceSnapshot["activeFirings"][string] | undefined): Marking {
	if (active === undefined) return marking;
	return active.inputs.reduce((current, arc) => removeTokens(current, arc.place, arc.tokens), marking);
}

function applyCompletions(
	previous: Marking,
	completed: readonly {
		readonly outputs: readonly { readonly place: PlaceId; readonly tokens: readonly Token[] }[];
	}[],
): Marking {
	let marking = previous;
	for (const firing of completed) {
		for (const arc of firing.outputs) {
			marking = addTokens(marking, arc.place, arc.tokens);
		}
	}
	return marking;
}
