import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { HandlerTransition, IndexedMarking, Net, SelectionPolicy, TransitionId } from "@petrus/petri-net";
import { clearJournalIndexed, markingProblems } from "@petrus/petri-net";
import type { Admitted } from "./admit.ts";
import { advanceOperations } from "./advance.ts";
import type { NetInstanceCache } from "./net-instance-cache.ts";
import type { NetInstanceRecord } from "./net-instance-record.ts";
import { netInstanceRecord, readNetInstance, readNetInstanceView, writeNetInstance } from "./net-instance-record.ts";
import type {
	Complete,
	Ingress,
	LogEntry,
	NetInstanceState,
	Occurrence,
	Reserve,
	StartBudget,
} from "./net-instance.ts";
import { BrokenNetInstance } from "./net-instance.ts";
import type { NetInstanceView } from "./net-instance-view.ts";
import type { AdmittedCompletion, Operation } from "./operations.ts";
import { operationsFromReserves } from "./operations.ts";

/**
 * Starts the work of one operation in the commit that reserved it: a Durable task in the instance's conversation.
 * `startedAt` is the time of that commit, which its reserve entry shares.
 */
export type StartOperation = (
	tx: Tx,
	conversationId: ConversationId,
	operation: Operation,
	startedAt: number,
) => Promise<unknown>;

/** What a commit of a net instance needs: the net's name, authored net, policy, handlers, start hook, and cache. */
export type NetInstanceParts = {
	readonly name: string;
	readonly startLimit: number;
	readonly net: Net;
	readonly policy: SelectionPolicy;
	readonly handlers: ReadonlyMap<TransitionId, HandlerTransition>;
	readonly handlerIds: ReadonlySet<TransitionId>;
	readonly start: StartOperation;
	readonly cache: NetInstanceCache;
};

/** What an ingress commit did: its ingress, plain occurrences, and handler reserves. A repeated ingress does nothing. */
export type Committed = {
	readonly ingress: Ingress;
	readonly fired: readonly Occurrence[];
	readonly reserved: readonly Reserve[];
};

/** What a completion commit did: its completion, plain occurrences, and handler reserves. A repeated one does nothing. */
export type CommittedCompletion = {
	readonly completion: Complete;
	readonly fired: readonly Occurrence[];
	readonly reserved: readonly Reserve[];
};

/** An ingress change of the instance, found from the view that the commit reads. */
export type Change = (view: NetInstanceView) => Admitted;

/** A handler completion change of the instance, found from the view that the commit reads. */
export type CompletionChange = (view: NetInstanceView) => AdmittedCompletion;

type PlannedEntry<TEntry extends Ingress | Complete> =
	| { readonly kind: "repeated"; readonly entry: TEntry }
	| {
			readonly kind: "applied";
			readonly entry: TEntry;
			readonly fired: readonly Occurrence[];
			readonly reserved: readonly Reserve[];
			readonly indexed: IndexedMarking;
			readonly appended: readonly LogEntry[];
			readonly started: readonly Operation[];
			readonly budget: StartBudget;
	  };

/** Planned outcome of an ingress commit. */
export type Planned =
	| { readonly kind: "repeated"; readonly ingress: Ingress }
	| {
			readonly kind: "applied";
			readonly ingress: Ingress;
			readonly fired: readonly Occurrence[];
			readonly reserved: readonly Reserve[];
			readonly indexed: IndexedMarking;
			readonly appended: readonly LogEntry[];
			readonly started: readonly Operation[];
			readonly budget: StartBudget;
	  };

/**
 * The pure part of an ingress commit: a new batch, then steps until quiet or paused, the log entries to append
 * (the ingress, then occurrences/reserves in order), and the handler operations reserved. A repeated batch plans nothing.
 */
export function plan(
	parts: NetInstanceParts,
	view: NetInstanceView,
	admitted: Admitted,
	at: number,
	budget: StartBudget | null = null,
): Planned {
	const planned = planEntry(
		parts,
		view,
		admitted.kind === "repeated"
			? { kind: "repeated", entry: admitted.ingress }
			: { kind: "applied", entry: admitted.ingress, indexed: admitted.indexed },
		at,
		budget,
	);
	return toPlanned(planned);
}

function toPlanned(planned: PlannedEntry<Ingress>): Planned {
	return planned.kind === "repeated"
		? { kind: "repeated", ingress: planned.entry }
		: {
				kind: "applied",
				ingress: planned.entry,
				fired: planned.fired,
				reserved: planned.reserved,
				indexed: planned.indexed,
				appended: planned.appended,
				started: planned.started,
				budget: planned.budget,
			};
}

function planEntry<TEntry extends Ingress | Complete>(
	parts: NetInstanceParts,
	view: NetInstanceView,
	admitted:
		| { readonly kind: "repeated"; readonly entry: TEntry }
		| { readonly kind: "applied"; readonly entry: TEntry; readonly indexed: IndexedMarking },
	at: number,
	budget: StartBudget | null,
): PlannedEntry<TEntry> {
	if (admitted.kind === "repeated") {
		return admitted;
	}
	const stepped = advanceOperations(
		parts.policy,
		admitted.indexed,
		at,
		parts.handlerIds,
		budget ?? { ceiling: parts.startLimit, used: 0, paused: false },
		view.logLength + 1,
	);
	const appended: readonly LogEntry[] = [admitted.entry, ...stepped.entries];
	const started = operationsFromReserves(stepped.reserved);
	return {
		kind: "applied",
		entry: admitted.entry,
		fired: stepped.fired,
		reserved: stepped.reserved,
		indexed: stepped.indexed,
		appended,
		started,
		budget: stepped.budget,
	};
}

/**
 * One ingress commit of a net instance inside a Durable transaction: applies the batch, advances plain transitions and
 * handler reservations, writes the marking and log, and creates one coordinator task per reserved handler operation.
 */
export async function commitToNetInstance(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	change: Change,
	at: number,
): Promise<Committed> {
	const planned = await commitLeading(
		tx,
		conversationId,
		parts,
		(view) => {
			const admitted = change(view);
			return admitted.kind === "repeated"
				? { kind: "repeated", entry: admitted.ingress }
				: { kind: "applied", entry: admitted.ingress, indexed: admitted.indexed };
		},
		at,
	);
	return planned.kind === "repeated"
		? { ingress: planned.entry, fired: [], reserved: [] }
		: { ingress: planned.entry, fired: planned.fired, reserved: planned.reserved };
}

/**
 * One completion commit of a net instance inside a Durable transaction: applies the variant's outputs, advances plain
 * transitions and handler reservations, writes the marking and log, and creates coordinator tasks for new reserves.
 */
export async function commitCompletionToNetInstance(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	change: CompletionChange,
	at: number,
): Promise<CommittedCompletion> {
	const planned = await commitLeading(
		tx,
		conversationId,
		parts,
		(view) => {
			const admitted = change(view);
			return admitted.kind === "repeated"
				? { kind: "repeated", entry: admitted.completion }
				: { kind: "applied", entry: admitted.completion, indexed: admitted.indexed };
		},
		at,
	);
	return planned.kind === "repeated"
		? { completion: planned.entry, fired: [], reserved: [] }
		: { completion: planned.entry, fired: planned.fired, reserved: planned.reserved };
}

async function commitLeading<TEntry extends Ingress | Complete>(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	change: (
		view: NetInstanceView,
	) =>
		| { readonly kind: "repeated"; readonly entry: TEntry }
		| { readonly kind: "applied"; readonly entry: TEntry; readonly indexed: IndexedMarking },
	at: number,
): Promise<PlannedEntry<TEntry>> {
	const draft = await tx.doc(netInstanceRecord, conversationId);
	const planned = applyToRecord(parts, draft, change, at, conversationId);
	if (planned.kind === "applied") {
		for (const operation of planned.started) {
			await parts.start(tx, conversationId, operation, at);
		}
	}
	return planned;
}

/**
 * The part of an ingress commit on the stored instance: reads a checked view, plans the change, and writes an applied
 * change. Exposed for direct unit and cache tests.
 */
export function commitToRecord(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	change: Change,
	at: number,
	conversationId: ConversationId,
): Planned {
	const planned = applyToRecord(
		parts,
		draft,
		(view) => {
			const admitted = change(view);
			return admitted.kind === "repeated"
				? { kind: "repeated", entry: admitted.ingress }
				: { kind: "applied", entry: admitted.ingress, indexed: admitted.indexed };
		},
		at,
		conversationId,
	);
	return toPlanned(planned);
}

/** The part of a completion commit on the stored instance. Exposed for direct cost and unit tests. */
export function commitCompletionToRecord(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	change: CompletionChange,
	at: number,
	conversationId: ConversationId,
): PlannedEntry<Complete> {
	return applyToRecord(
		parts,
		draft,
		(view) => {
			const admitted = change(view);
			return admitted.kind === "repeated"
				? { kind: "repeated", entry: admitted.completion }
				: { kind: "applied", entry: admitted.completion, indexed: admitted.indexed };
		},
		at,
		conversationId,
	);
}

function applyToRecord<TEntry extends Ingress | Complete>(
	parts: NetInstanceParts,
	draft: NetInstanceRecord,
	change: (
		view: NetInstanceView,
	) =>
		| { readonly kind: "repeated"; readonly entry: TEntry }
		| { readonly kind: "applied"; readonly entry: TEntry; readonly indexed: IndexedMarking },
	at: number,
	conversationId: ConversationId,
): PlannedEntry<TEntry> {
	const cached = parts.cache.take(conversationId);
	checkName(parts, draft);
	const stored = readNetInstanceView(draft);
	const indexed = draft.stamp !== "" && cached?.stamp === draft.stamp ? cached.indexed : stored.indexed(parts.net);
	const view = { ...stored, indexed: () => indexed };
	const planned = planEntry(parts, view, change(view), at, draft.budget);
	if (planned.kind === "applied") {
		draft.budget = planned.budget;
		writeNetInstance(draft, parts.name, planned.indexed.journal, planned.appended);
		const committed = clearJournalIndexed(planned.indexed);
		draft.stamp = parts.cache.nextStamp();
		parts.cache.put(conversationId, { stamp: draft.stamp, indexed: committed });
		return { ...planned, indexed: committed };
	}
	parts.cache.put(conversationId, { stamp: draft.stamp, indexed });
	return planned;
}

/**
 * The state of a stored instance. An instance of another net, or a stored marking that does not fit the net (see
 * `markingProblems`), is a bug in the host or the store, so it throws.
 */
export function checkedState(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): NetInstanceState {
	checkName(parts, stored);
	const copy = readNetInstance(stored);
	const wrong = markingProblems(parts.net, copy.marking);
	if (wrong.length > 0) {
		throw new BrokenNetInstance(`invalid stored marking: ${wrong.join("; ")}`);
	}
	return copy;
}

function checkName(parts: NetInstanceParts, stored: Readonly<NetInstanceRecord>): void {
	if (stored.model !== "boundary-v1") {
		throw new BrokenNetInstance("the instance uses another execution model; create a fresh boundary-v1 instance");
	}
	if (stored.net !== "" && stored.net !== parts.name) {
		throw new BrokenNetInstance(`the conversation holds an instance of the net ${stored.net}, not ${parts.name}`);
	}
}
