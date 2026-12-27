import type { Binding, Marking, Net, Token, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { HandlerTransition } from "@petrus/runtime";
import type { Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, lit, nul, obj, str, union } from "@earendil-works/pi-schema";
import { parse } from "./parse.ts";
import { colour, current, initial, net, reports } from "./net.ts";

// The host keeps the demo's Adopt, Select and Review. Its tokens add fields to the demo's tokens; the demo's objects
// are open, so its colour sets still hold them, and the host parses them with these closed schemas.
const headFields = { seq: int({ minimum: 1 }), sha: str(), base: str() };
export const Head = obj(headFields);
const common = { id: str(), note: str(), since: str() };
/** `since` names the commit whose review first reported the finding. */
export const HostFinding = union([
	obj({
		...common,
		kind: lit("line"),
		path: str(),
		startLine: int({ minimum: 1 }),
		line: int({ minimum: 1 }),
		suggestion: str(),
	}),
	obj({ ...common, kind: lit("design") }),
]);
const HostFindings = arr(HostFinding);
export const HostWork = obj({
	c: Head,
	m: obj({ reviewedSeq: int({ minimum: 0 }), findings: HostFindings }),
});
export const HostReport = obj({ ...headFields, findings: HostFindings });
const Mode = obj({ publish: bool() });
export const Posted = union([nul(), obj({ id: int(), url: str() })]);
export type HostFinding = Static<typeof HostFinding>;
export type HostReport = Static<typeof HostReport>;
export type Posted = Static<typeof Posted>;

const report = reports.colourSet;
const outbox = { id: placeId("Outbox"), colourSet: colour("Report {seq, sha, base, findings}", HostReport) };
export const withheld = { id: placeId("Withheld"), colourSet: report };
export const published = {
	id: placeId("Published"),
	colourSet: colour("Published {seq, sha, review}", obj({ seq: int(), sha: str(), review: Posted })),
};
const mode = { id: placeId("Mode"), colourSet: colour("Mode {publish}", Mode) };

/** A report holds more than its `seq`, which is all that the guard reads. */
const seqPart = compile(obj({ seq: int() }, { open: true }));
const seqOf = (token: unknown): number => parse(seqPart, token).seq;
const hostReportOf = compile(HostReport);

/**
 * Classify and Withhold are the publication cutoff, as Select is the selection cutoff. Each reserves Current with the
 * report. A report is fresh when no newer head was adopted first. A head adopted after this reservation cannot change
 * the decision; GitHub then shows the published comments as outdated.
 */
function classification(id: string, fresh: boolean, place: typeof outbox): Transition<"r" | "c"> {
	return {
		id: transitionId(id),
		variables: { r: report, c: current.colourSet },
		guard: ({ r, c }) => (seqOf(r) === seqOf(c)) === fresh,
		inputs: [
			{ place: reports, variables: ["r"] },
			{ place: current, variables: ["c"] },
		],
		outputs: [
			{ place: current, expression: ({ c }) => [c] },
			{ place, expression: ({ r, c }) => (fresh ? [r] : [{ ...parse(hostReportOf, r), supersededBy: seqOf(c) }]) },
		],
	};
}

/** Mode stays held while a review posts, so reviews post one at a time in report order. */
export const publish: HandlerTransition<"o" | "m"> = {
	id: transitionId("Publish"),
	variables: { o: outbox.colourSet, m: mode.colourSet },
	guard: () => true,
	inputs: [
		{ place: outbox, variables: ["o"] },
		{ place: mode, variables: ["m"] },
	],
	variants: {
		published: {
			value: colour("Posted review {id, url} or null", Posted),
			outputs: [
				{ place: mode, expression: ({ m }) => [m] },
				{
					place: published,
					expression: ({ o }: Binding<"o" | "m">, review: Token): readonly Token[] => {
						const { seq, sha } = parse(hostReportOf, o);
						return [{ seq, sha, review }];
					},
				},
			],
		},
	},
};

/** A stale report goes to Withheld. Its findings already reached Memory, so the next review rechecks them. */
export const hostNet: Net = {
	places: [...net.places, outbox, withheld, published, mode],
	transitions: [
		...net.transitions,
		classification("Classify", true, outbox),
		classification("Withhold", false, withheld),
		publish,
	],
};

/** Mode is part of the initial marking, so a state directory either previews reviews or posts them, never both. */
export function hostInitial(publishing: boolean): Marking {
	return { ...initial, [mode.id]: [{ publish: publishing }] };
}
