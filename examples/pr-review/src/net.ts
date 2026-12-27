import type { ColourSet, Marking, Net, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { HandlerTransition } from "@petrus/runtime";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, compile, int, obj, str } from "@earendil-works/pi-schema";
import { parse } from "./parse.ts";

// A revision and a finding are open objects: the host's tokens add fields to them (see `host-net.ts`), and the
// demo's colour sets still hold those tokens. Review copies a revision with its other fields into a report.
const revisionFields = { seq: int({ minimum: 0 }), sha: str() };
const Revision = obj(revisionFields, { open: true });
export const Findings = arr(obj({ id: str(), note: str() }, { open: true }));
const Memory = obj({ reviewedSeq: int({ minimum: 0 }), findings: Findings });
export const Work = obj({ c: Revision, m: Memory });
const revisionOf = compile(Revision);
const memoryOf = compile(Memory);
const workOf = compile(Work);
export type ReviewWork = Readonly<Static<typeof Work>>;
export type ReviewFindings = Static<typeof Findings>;

export function colour(name: string, schema: Schema): ColourSet {
	return { name, contains: compile(schema).check };
}

const revision = colour("Revision {seq, sha}", Revision);
const memory = colour("Memory {reviewedSeq, findings}", Memory);
const work = colour("Work {c, m}", Work);
const commits = { id: placeId("Commits"), colourSet: revision };
export const current = { id: placeId("Current"), colourSet: revision };
export const memories = { id: placeId("Memory"), colourSet: memory };
const workItems = { id: placeId("Work"), colourSet: work };
export const reports = {
	id: placeId("Reports"),
	colourSet: colour("Report {seq, sha, findings}", obj({ ...revisionFields, findings: Findings }, { open: true })),
};

export const arrive: HandlerTransition<never> = {
	id: transitionId("Arrive"),
	variables: {},
	inputs: [],
	guard: () => true,
	variants: { ok: { value: revision, outputs: [{ place: commits, expression: (_binding, value) => [value] }] } },
};

const adopt: Transition<"c" | "n"> = {
	id: transitionId("Adopt"),
	variables: { c: revision, n: revision },
	guard: ({ c, n }) => parse(revisionOf, n).seq === parse(revisionOf, c).seq + 1,
	inputs: [
		{ place: commits, variables: ["n"] },
		{ place: current, variables: ["c"] },
	],
	outputs: [{ place: current, expression: ({ n }) => [n] }],
};

const select: Transition<"c" | "m"> = {
	id: transitionId("Select"),
	variables: { c: revision, m: memory },
	guard: ({ c, m }) => parse(revisionOf, c).seq > parse(memoryOf, m).reviewedSeq,
	inputs: [
		{ place: current, variables: ["c"] },
		{ place: memories, variables: ["m"] },
	],
	outputs: [
		{ place: current, expression: ({ c }) => [c] },
		{ place: workItems, expression: ({ c, m }) => [{ c, m }] },
	],
};

/** Review holds memory inside Work, never the token that lets Adopt advance Current. */
export const review: HandlerTransition<"w"> = {
	id: transitionId("Review"),
	variables: { w: work },
	guard: () => true,
	inputs: [{ place: workItems, variables: ["w"] }],
	variants: {
		reviewed: {
			value: colour("Findings", Findings),
			outputs: [
				{
					place: memories,
					expression: ({ w }, findings) => [{ reviewedSeq: parse(workOf, w).c.seq, findings }],
				},
				{ place: reports, expression: ({ w }, findings) => [{ ...parse(workOf, w).c, findings }] },
			],
		},
	},
};

/** Definition order gives Adopt priority over Select when they compete for Current. */
export const net: Net = {
	places: [commits, current, memories, workItems, reports],
	transitions: [arrive, adopt, select, review],
};

export const initial: Marking = {
	[current.id]: [{ seq: 0, sha: "base" }],
	[memories.id]: [{ reviewedSeq: 0, findings: [] }],
};
