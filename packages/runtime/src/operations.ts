import type { Binding, HandlerTransition, IndexedMarking, Net, TransitionId } from "@petrus/petri-net";
import { completeHandlerIndexed, resultProblems } from "@petrus/petri-net";
import type { HandlerResult } from "./handlers.ts";
import { completionKeyPrefix } from "./net-instance-record.ts";
import type { Batch, Complete, LogEntry, Reserve } from "./net-instance.ts";
import { BrokenNetInstance } from "./net-instance.ts";
import type { NetInstanceView } from "./net-instance-view.ts";

/**
 * The work that one reservation of a handler transition started. Its id is `<transition>/<logIndex>`, so it stays the
 * same after a restart. A handler gives it to the outside service so a second run can find what the first run did.
 */
export type Operation = { readonly id: string; readonly transition: TransitionId; readonly binding: Binding };

/**
 * `applied`: the completion is new; `completion` is its new log entry, and `indexed` holds its produced outputs.
 * `repeated`: the log already holds a completion for this operation, so nothing changes and `completion` is the
 * recorded one.
 */
export type AdmittedCompletion =
	| { readonly kind: "applied"; readonly completion: Complete; readonly indexed: IndexedMarking }
	| { readonly kind: "repeated"; readonly completion: Complete };

/** Every operation that the log started, in log order. */
export function startedOperations(log: readonly LogEntry[]): readonly Operation[] {
	return log.flatMap((entry) => (entry.kind === "reserve" ? [operationOf(entry)] : []));
}

/** The operations started by new `reserve` log entries. */
export function operationsFromReserves(reserved: readonly Reserve[]): readonly Operation[] {
	return reserved.map(operationOf);
}

/**
 * The operation `operationId`, found from its log index in `t/<index>`: only when the entry there is a `reserve`
 * entry with `opId === operationId`. Otherwise no such operation has started.
 */
export function startedOperation(view: NetInstanceView, operationId: string): Operation | undefined {
	const index = Number(operationId.slice(operationId.lastIndexOf("/") + 1));
	const entry = view.entryAt(index);
	if (entry?.kind !== "reserve") return undefined;
	return matchesReserve(entry, index, operationId) ? operationOf(entry) : undefined;
}

function matchesReserve(entry: Reserve, index: number, operationId: string): boolean {
	return entry.opId === operationId && `${entry.transition}/${String(index)}` === operationId;
}

function operationOf(reserve: Reserve): Operation {
	return { id: reserve.opId, transition: reserve.transition, binding: reserve.binding };
}

/** The started operations whose completion the log does not hold: work that runs now, or must run again after restart. */
export function operationsInFlight(log: readonly LogEntry[]): readonly Operation[] {
	const completed = new Set<string>();
	for (const entry of log) {
		if (entry.kind === "complete") {
			completed.add(entry.opId);
		}
	}
	return startedOperations(log).filter((operation) => !completed.has(operation.id));
}

/**
 * The pure part of completing an operation: validates the operation id and result envelope, checks idempotency via
 * `view.completionOf`, and produces the chosen variant's outputs directly on the authored places. The first valid
 * completion wins; an unknown operation or invalid result always throws, even on duplicates.
 */
export function admitCompletion(
	net: Net,
	handlers: ReadonlyMap<TransitionId, HandlerTransition>,
	view: NetInstanceView,
	operationId: string,
	result: HandlerResult,
	at: number,
): AdmittedCompletion {
	const { operation, handler } = checkedOperationAndResult(handlers, view, operationId, result);
	const recorded = view.completionOf(operationId);
	if (recorded !== undefined) {
		return { kind: "repeated", completion: recorded };
	}
	const completed = completeHandlerIndexed(handler, operation.binding, result, view.indexed(net));
	if (!completed.ok) {
		throw new BrokenNetInstance(`cannot complete ${operationId}: ${completed.error.problems.join("; ")}`);
	}
	return {
		kind: "applied",
		completion: {
			kind: "complete",
			opId: operation.id,
			transition: operation.transition,
			variant: result.variant,
			value: result.value,
			at,
		},
		indexed: completed.value,
	};
}

function checkedOperationAndResult(
	handlers: ReadonlyMap<TransitionId, HandlerTransition>,
	view: NetInstanceView,
	operationId: string,
	result: HandlerResult,
): { readonly operation: Operation; readonly handler: HandlerTransition } {
	const operation = startedOperation(view, operationId);
	if (operation === undefined) {
		throw new BrokenNetInstance(`no operation ${operationId} has started`);
	}
	const handler = handlers.get(operation.transition);
	if (handler === undefined) {
		throw new BrokenNetInstance(`no handler ${operation.transition} in net`);
	}
	const problems = resultProblems(handler, result);
	if (problems.length > 0) {
		throw new Error(`invalid result for ${operationId}: ${problems.join("; ")}`);
	}
	return { operation, handler };
}

/**
 * Why a host's batch would collide with runtime-reserved request id prefixes (`c:` for completion idempotency or
 * `start-limit:` for budget increases). An empty list means the batch is the host's to add.
 */
export function hostBatchProblems(batch: Batch): readonly string[] {
	return [completionKeyPrefix, "start-limit:"].some((prefix) => batch.requestId.startsWith(prefix))
		? ["the request id uses a prefix reserved for completions or start-limit increases"]
		: [];
}
