import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import { withCancel } from "@earendil-works/pi-roam/v1";
import type { CommitChange, ConversationId, Harness, TaskId, Tx } from "@earendil-works/pi-roam/v1/worker";
import { compile, equal, map, obj, str, unknown } from "@earendil-works/pi-schema";
import type { PendingOp, PendingOpsState, SignalDelivery } from "@petrus/drivers";
import { AgentSettled, cloneJsonIterative, PendingOpsDoc } from "@petrus/drivers";

/** One agent worker waiting for this operation under its firing coordinator. */
export type Ticket = {
	readonly run: ConversationId;
	readonly operation: string;
	readonly worker: TaskId;
	readonly coordinator: TaskId;
	readonly target: string;
	readonly deadline: number;
	readonly binding: JsonValue;
};
type Refusal = Extract<SignalDelivery, { accepted: false }>;
type Task = NonNullable<Awaited<ReturnType<Tx["task"]>>>;
const closed: Refusal = { accepted: false, status: "closed" };
const invalid: Refusal = { accepted: false, status: "invalid" };
const execution = compile(obj({ id: str(), transition: str(), binding: map(unknown()) }, { open: true }));

function current(state: PendingOpsState, operation: string): PendingOp | undefined {
	if (!Object.hasOwn(state.ops, operation) || Object.hasOwn(state.settled, operation)) return undefined;
	const op = state.ops[operation];
	return op && isClosed(op) ? undefined : op;
}

function isClosed(op: PendingOp): boolean {
	return op.delivered === true || op.dispatchFailed === true;
}

function matches(op: PendingOp, run: ConversationId, operation: string): boolean {
	return op.instanceId === run && op.operationId === operation && op.kind === "agent" && op.binding !== undefined;
}

function bindingFor(task: Task, op: PendingOp): JsonValue | undefined {
	const input = execution.validate(task.input);
	if (!input.ok || input.value.id !== op.operationId || input.value.transition !== op.transition) return undefined;
	if (!equal(input.value.binding, op.binding)) return undefined;
	return detachedBinding(input.value.binding);
}

// A document draft cannot leave the commit. Copy the binding from the matching worker input.
function detachedBinding(value: unknown): JsonValue | undefined {
	const binding = cloneJsonIterative(value);
	return binding.ok ? binding.value : undefined;
}

function waiting(task: Task, operation: string): boolean {
	const { state } = task;
	return (
		!task.abortRequested &&
		state.status === "sleeping" &&
		state.signals?.some(({ signal, key }) => signal === AgentSettled.name && key === operation) === true
	);
}

function supervising(task: Task, worker: TaskId): boolean {
	return !task.abortRequested && task.state.status === "waiting" && task.state.on.includes(worker);
}

async function supervised(tx: Tx, op: PendingOp, ownerId: TaskId): Promise<boolean> {
	const owner = await tx.task(ownerId);
	return owner?.conversationId === op.instanceId && supervising(owner, op.taskId);
}

async function workerFor(tx: Tx, op: PendingOp): Promise<Task | undefined> {
	const worker = await tx.task(op.taskId);
	if (worker?.conversationId !== op.instanceId || worker.owner === undefined) return undefined;
	return (await supervised(tx, op, worker.owner)) ? worker : undefined;
}

/** Read before a grant, claim or signal. Only the sleeping worker can accept this result. */
export async function readTicket(tx: Tx, run: ConversationId, operation: string): Promise<Ticket | Refusal> {
	const state = await tx.doc(PendingOpsDoc, run);
	const op = current(state, operation);
	if (!op)
		return Object.hasOwn(state.ops, operation) || Object.hasOwn(state.settled, operation)
			? closed
			: { accepted: false, status: "not_found" };
	if (!matches(op, run, operation)) return invalid;
	return ticketFor(tx, op);
}

async function ticketFor(tx: Tx, op: PendingOp): Promise<Ticket | Refusal> {
	const task = await workerFor(tx, op);
	if (task?.owner === undefined || !waiting(task, op.operationId)) return closed;
	const binding = bindingFor(task, op);
	if (binding === undefined) return invalid;
	return identify(op, task.owner, binding);
}

function identify(op: PendingOp, coordinator: TaskId, binding: JsonValue): Ticket | Refusal {
	const target = op.targetConversationId;
	if (!target || op.conversationId !== target || op.deadlineAt === undefined) return invalid;
	return {
		run: op.instanceId,
		operation: op.operationId,
		worker: op.taskId,
		coordinator,
		target,
		deadline: op.deadlineAt,
		binding,
	};
}

function interrupted(change: CommitChange, ticket: Ticket): boolean {
	if (change.type !== "task") return false;
	const task = change.value;
	if (task.id === ticket.worker) return !waiting(task, ticket.operation);
	return task.id === ticket.coordinator && !supervising(task, ticket.worker);
}

function stillOpen(state: PendingOpsState, ticket: Ticket): boolean {
	const op = current(state, ticket.operation);
	return (
		op !== undefined &&
		matches(op, ticket.run, ticket.operation) &&
		op.taskId === ticket.worker &&
		sameTarget(op, ticket)
	);
}

function sameTarget(op: PendingOp, ticket: Ticket): boolean {
	return op.targetConversationId === ticket.target && op.conversationId === ticket.target;
}

function failure(ctx: Context): Refusal {
	return ctx.abortSignal?.aborted === true ? closed : invalid;
}

/** Stop the VM on a cancellation mark, without waiting for the worker's abort handler. */
export async function whileOpen<T>(
	h: Harness,
	ticket: Ticket,
	ctx: Context,
	run: (ctx: Context) => Promise<T>,
): Promise<T | Refusal> {
	const { context, cancel } = withCancel(ctx);
	const commits = h.observeCommits({
		advance: ({ changes }) => {
			if (changes.some((change) => interrupted(change, ticket))) cancel();
		},
		end: () => {
			cancel();
		},
	});
	try {
		const ops = await h.observeDoc(
			PendingOpsDoc,
			ticket.run,
			{
				advance: (call) => {
					if (call.kind === "failed" || call.retired || !stillOpen(call.value, ticket)) cancel();
				},
				end: () => {
					cancel();
				},
			},
			context,
		);
		if (!ops) return closed;
		try {
			if (!stillOpen(ops.value, ticket)) return closed;
			return await run(context);
		} finally {
			ops.detach();
		}
	} catch {
		return failure(context);
	} finally {
		commits.detach();
		cancel();
	}
}
