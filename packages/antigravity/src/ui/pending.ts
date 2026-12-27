import type { NetGraph } from "@petrus/net-view-model";
import type { DecisionChoice, PendingOperation } from "@petrus/net-viewer-react";
import type { WireBudget, WireFaultedOp, WireInstance, WireInstanceSnapshot, WirePendingOp } from "./wire.ts";

/** The choices of a human operation: its labelled options, or else one per allowed variant, named by the variant. */
export function choicesOf(operation: Pick<WirePendingOp, "options" | "allowedVariants">): readonly DecisionChoice[] {
	return operation.options ?? operation.allowedVariants.map((variant) => ({ variant, label: variant }));
}

export function requiresValue(operation: WirePendingOp, variant: string): boolean {
	return operation.nullAcceptedVariants !== undefined && !operation.nullAcceptedVariants.includes(variant);
}

/** The ceiling the panel offers for a paused budget: twice the old one, and always above what is used. */
export function suggestedCeiling(budget: WireBudget): number {
	return Math.max(budget.ceiling * 2, budget.used + 1);
}

/** The absolute path of the instance's `.pnet` file, when the sidecar recorded one in the metadata. */
export function netFileOf(instance: WireInstance | undefined): string | undefined {
	const netFile = instance?.metadata?.netFile;
	return typeof netFile === "string" ? netFile : undefined;
}

/**
 * A person decides a human operation, so only it offers choices on the canvas. Any other kind of pending operation
 * is at work.
 */
function pendingOperationOf(operation: WirePendingOp): PendingOperation {
	const human = operation.kind === "human";
	return {
		id: operation.operationId,
		node: operation.transition,
		kind: operation.kind,
		status: human ? "pending" : "running",
		prompt: operation.prompt,
		options: human ? choicesOf(operation) : undefined,
		conversationId: operation.conversationId,
		createdAt: operation.createdAt,
		deadlineAt: operation.deadlineAt,
	};
}

function faultedOperationOf(operation: WireFaultedOp): PendingOperation {
	const variants = operation.allowedVariants ?? [];
	return {
		id: operation.operationId,
		node: operation.transition,
		kind: "fault",
		status: "faulted",
		options: variants.map((variant) => ({ variant, label: variant })),
	};
}

/**
 * The operations the canvas marks on the instance's transitions: the pending ones, the faulted ones of the inbox,
 * and the other handler tasks in flight, which run with no one to wait for.
 */
export function pendingOperationsOf(
	snapshot: WireInstanceSnapshot,
	faulted: readonly WireFaultedOp[],
	nodes: NetGraph["nodes"],
): readonly PendingOperation[] {
	const ofInstance = faulted.filter((operation) => operation.instanceId === snapshot.instanceId);
	const known = new Set([
		...snapshot.pendingOps.map((operation) => operation.operationId),
		...ofInstance.map((operation) => operation.operationId),
	]);
	const running = snapshot.inFlight
		.filter((operation) => !known.has(operation.id))
		.map(
			(operation): PendingOperation => ({
				id: operation.id,
				node: operation.transition,
				kind: "handler",
				status: "running",
			}),
		);
	const operations = [
		...snapshot.pendingOps.map(pendingOperationOf),
		...ofInstance.map(faultedOperationOf),
		...running,
	];
	const transitions = new Map(nodes.filter(({ kind }) => kind !== "place").map(({ name, id }) => [name, id]));
	return operations.flatMap((operation) => {
		const node = transitions.get(operation.node);
		return node === undefined ? [] : [{ ...operation, node }];
	});
}
