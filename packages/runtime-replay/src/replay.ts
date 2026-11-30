import type { Marking, Net } from "@petrus/petri-net";
import { addTokens, fire, placeId } from "@petrus/petri-net";
import type { LogEntry } from "@petrus/runtime";
import type { ViewFrame } from "@petrus/net-view-model";
import { inspectMarking } from "@petrus/net-view-model";

/** A marking after one log entry, and its display frame. */
export type Replayed = { readonly marking: Marking; readonly frame: ViewFrame };

/**
 * Applies one log entry to the marking before it: an ingress adds its tokens, and an occurrence fires through Petrus.
 * An unknown transition or an invalid firing throws. `replay` is the fold of this over a log.
 */
export function replayEntry(net: Net, before: Marking, entry: LogEntry): Replayed {
	const marking = applyEntry(net, before, entry);
	return {
		marking,
		frame: {
			...inspectMarking(net, marking),
			kind: entry.kind,
			// By kind: the request id of an ingress, or the name of the transition that occurred.
			label: entry.kind === "ingress" ? entry.requestId : entry.transition,
			at: entry.at,
			binding: entry.kind === "occurrence" ? entry.binding : {},
		},
	};
}

/** Replays the runtime log with Petrus. Intermediate frames are not committed snapshots. */
export function replay(net: Net, log: readonly LogEntry[]): readonly ViewFrame[] {
	let marking: Marking = {};
	const frames: ViewFrame[] = [inspectMarking(net, marking)];
	for (const entry of log) {
		const next = replayEntry(net, marking, entry);
		marking = next.marking;
		frames.push(next.frame);
	}
	return frames;
}

function applyEntry(net: Net, marking: Marking, entry: LogEntry): Marking {
	if (entry.kind === "ingress") {
		return Object.entries(entry.tokens).reduce((next, [id, tokens]) => addTokens(next, placeId(id), tokens), marking);
	}
	const transition = net.transitions.find(({ id }) => id === entry.transition);
	if (transition === undefined) throw new Error(`Unknown transition: ${entry.transition}`);
	const result = fire(transition, entry.binding, marking);
	if (!result.ok) throw new Error(`Cannot replay ${entry.transition}: ${JSON.stringify(result.error)}`);
	return result.value;
}
