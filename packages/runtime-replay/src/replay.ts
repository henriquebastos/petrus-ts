import type { Binding, HandlerTransition, Marking, Net, TransitionId } from "@petrus/petri-net";
import { addTokens, completeHandler, fire, placeId, reserveHandler } from "@petrus/petri-net";
import type { Complete, LogEntry, Reserve } from "@petrus/runtime";
import type { ViewFrame } from "@petrus/net-view-model";
import { initialFrame, inspectMarking } from "@petrus/net-view-model";

/** One in-flight handler activation tracked during replay (satisfies `ViewInFlight` with typed `Binding`). */
export type ReplayInFlight = {
	readonly opId: string;
	readonly transition: TransitionId;
	readonly binding: Binding;
};

/** A marking, in-flight handler activations, and display frame after one log entry. */
export type Replayed = {
	readonly marking: Marking;
	readonly inFlight: readonly ReplayInFlight[];
	readonly frame: ViewFrame;
};

type Applied = {
	readonly marking: Marking;
	readonly inFlight: readonly ReplayInFlight[];
	readonly binding: Binding;
};

/**
 * Applies one log entry to the marking and in-flight activations before it: an ingress adds its tokens, an
 * occurrence fires a plain transition, a reserve consumes a handler's inputs and records the in-flight operation,
 * and a complete produces the chosen variant's outputs and removes the operation from in-flight.
 * Unknown transitions/handlers, unknown/duplicate operation ids, or invalid transitions throw.
 */
export function replayEntry(
	net: Net,
	before: Marking,
	entry: LogEntry,
	inFlight: readonly ReplayInFlight[],
	logIndex: number,
): Replayed {
	const applied = applyEntry(net, before, inFlight, entry, logIndex);
	return {
		marking: applied.marking,
		inFlight: applied.inFlight,
		frame: frameOf(entry, applied, inspectMarking(net, applied.marking)),
	};
}

/** The frame of one log entry, by its kind: `inspected` is the marking after the entry, with its enabled bindings. */
function frameOf(entry: LogEntry, applied: Applied, inspected: Pick<ViewFrame, "marking" | "enabled">): ViewFrame {
	switch (entry.kind) {
		case "ingress":
			return {
				kind: "ingress",
				label: entry.requestId,
				at: entry.at,
				binding: {},
				inFlight: applied.inFlight,
				...inspected,
			};
		case "occurrence":
			return {
				kind: "occurrence",
				label: entry.transition,
				at: entry.at,
				binding: entry.binding,
				inFlight: applied.inFlight,
				...inspected,
			};
		case "reserve":
			return {
				kind: "reserve",
				label: entry.transition,
				opId: entry.opId,
				at: entry.at,
				binding: entry.binding,
				inFlight: applied.inFlight,
				...inspected,
			};
		case "complete":
			return {
				kind: "complete",
				label: entry.transition,
				opId: entry.opId,
				variant: entry.variant,
				value: entry.value,
				at: entry.at,
				binding: applied.binding,
				inFlight: applied.inFlight,
				...inspected,
			};
	}
}

/**
 * Replays the entries from the marking and in-flight state before them: the final marking, in-flight list,
 * and one frame for each entry. It throws where `replayEntry` throws.
 */
export function replayFrom(
	net: Net,
	before: Marking,
	entries: readonly LogEntry[],
	beforeInFlight: readonly ReplayInFlight[] = [],
	startIndex = 0,
): { readonly marking: Marking; readonly inFlight: readonly ReplayInFlight[]; readonly frames: readonly ViewFrame[] } {
	let marking = before;
	let inFlight = beforeInFlight;
	const frames = entries.map((entry, offset) => {
		const next = replayEntry(net, marking, entry, inFlight, startIndex + offset);
		marking = next.marking;
		inFlight = next.inFlight;
		return next.frame;
	});
	return { marking, inFlight, frames };
}

/** Replays the runtime log with Petrus. Intermediate frames are not committed snapshots. */
export function replay(net: Net, log: readonly LogEntry[]): readonly ViewFrame[] {
	return [initialFrame(net, {}), ...replayFrom(net, {}, log, [], 0).frames];
}

function applyEntry(
	net: Net,
	marking: Marking,
	inFlight: readonly ReplayInFlight[],
	entry: LogEntry,
	logIndex: number,
): Applied {
	switch (entry.kind) {
		case "ingress":
			return {
				marking: Object.entries(entry.tokens).reduce(
					(next, [id, tokens]) => addTokens(next, placeId(id), tokens),
					marking,
				),
				inFlight,
				binding: {},
			};
		case "occurrence":
			return applyOccurrence(net, marking, inFlight, entry);
		case "reserve":
			return applyReserve(net, marking, inFlight, entry, logIndex);
		case "complete":
			return applyComplete(net, marking, inFlight, entry);
	}
}

function applyOccurrence(
	net: Net,
	marking: Marking,
	inFlight: readonly ReplayInFlight[],
	entry: Extract<LogEntry, { readonly kind: "occurrence" }>,
): Applied {
	const transition = net.transitions.find(({ id }) => id === entry.transition);
	if (transition === undefined) throw new Error(`Unknown transition: ${entry.transition}`);
	const result = fire(transition, entry.binding, marking);
	if (!result.ok) throw new Error(`Cannot replay ${entry.transition}: ${JSON.stringify(result.error)}`);
	return { marking: result.value, inFlight, binding: entry.binding };
}

function handlerById(net: Net, id: TransitionId): HandlerTransition {
	const handler = net.handlers?.find((candidate) => candidate.id === id);
	if (handler === undefined) throw new Error(`Unknown handler: ${id}`);
	return handler;
}

function checkReserveOpId(entry: Reserve, inFlight: readonly ReplayInFlight[], logIndex: number): void {
	const expected = `${entry.transition}/${String(logIndex)}`;
	if (entry.opId !== expected) {
		throw new Error(`Unexpected operation id ${entry.opId} at log index ${String(logIndex)} (expected ${expected})`);
	}
	if (inFlight.some(({ opId }) => opId === entry.opId)) {
		throw new Error(`Duplicate in-flight operation: ${entry.opId}`);
	}
}

function applyReserve(
	net: Net,
	marking: Marking,
	inFlight: readonly ReplayInFlight[],
	entry: Reserve,
	logIndex: number,
): Applied {
	const handler = handlerById(net, entry.transition);
	checkReserveOpId(entry, inFlight, logIndex);
	const result = reserveHandler(handler, entry.binding, marking);
	if (!result.ok) throw new Error(`Cannot replay reserve ${entry.transition}: ${JSON.stringify(result.error)}`);
	const nextInFlight: readonly ReplayInFlight[] = [
		...inFlight,
		{ opId: entry.opId, transition: entry.transition, binding: entry.binding },
	];
	return { marking: result.value, inFlight: nextInFlight, binding: entry.binding };
}

function applyComplete(net: Net, marking: Marking, inFlight: readonly ReplayInFlight[], entry: Complete): Applied {
	const handler = handlerById(net, entry.transition);
	const reserved = findReserved(inFlight, entry);
	const result = completeHandler(handler, reserved.binding, { variant: entry.variant, value: entry.value }, marking);
	if (!result.ok) throw new Error(`Cannot replay complete ${entry.transition}: ${JSON.stringify(result.error)}`);
	return {
		marking: result.value,
		inFlight: inFlight.filter(({ opId }) => opId !== entry.opId),
		binding: reserved.binding,
	};
}

function findReserved(inFlight: readonly ReplayInFlight[], entry: Complete): ReplayInFlight {
	const reserved = inFlight.find(({ opId }) => opId === entry.opId);
	if (reserved === undefined) throw new Error(`Unknown in-flight operation: ${entry.opId}`);
	if (reserved.transition !== entry.transition) {
		throw new Error(`Mismatched handler for ${entry.opId}: expected ${reserved.transition}, got ${entry.transition}`);
	}
	return reserved;
}
