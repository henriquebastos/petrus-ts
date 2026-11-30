import type { Marking, Net } from "@petrus/petri-net";
import { addTokens, fire, placeId } from "@petrus/petri-net";
import type { LogEntry } from "@petrus/runtime";
import type { ViewFrame } from "@petrus/net-view-model";
import { initialFrame, inspectMarking } from "@petrus/net-view-model";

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
			kind: entry.kind,
			// By kind: the request id of an ingress, or the name of the transition that occurred.
			label: entry.kind === "ingress" ? entry.requestId : entry.transition,
			at: entry.at,
			binding: entry.kind === "occurrence" ? entry.binding : {},
			...inspectMarking(net, marking),
		},
	};
}

/**
 * Replays the entries from the marking before them: the marking after the last entry, and one frame for each
 * entry. It throws where `replayEntry` throws.
 */
export function replayFrom(
	net: Net,
	before: Marking,
	entries: readonly LogEntry[],
): { readonly marking: Marking; readonly frames: readonly ViewFrame[] } {
	let marking = before;
	const frames = entries.map((entry) => {
		const next = replayEntry(net, marking, entry);
		marking = next.marking;
		return next.frame;
	});
	return { marking, frames };
}

/** Replays the runtime log with Petrus. Intermediate frames are not committed snapshots. */
export function replay(net: Net, log: readonly LogEntry[]): readonly ViewFrame[] {
	return [initialFrame(net, {}), ...replayFrom(net, {}, log).frames];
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
