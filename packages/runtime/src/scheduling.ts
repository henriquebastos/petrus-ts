import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationDocToken,
	ConversationId,
	Harness,
	Task,
	TaskId,
	TaskOutcome,
	Tx,
} from "@earendil-works/pi-durable";
import { defineDoc, defineTask } from "@earendil-works/pi-durable";
import type { NetInstanceParts, RequestSelection, StartCoordinator } from "./net-instance-commit.ts";
import { assertInitialization, checkHeader, reserveStepInTx, safeErrorMessage } from "./net-instance-commit.ts";
import { BrokenNetInstance } from "./net-instance.ts";
import type { NetInstanceRecord } from "./net-instance-record.ts";
import { netInstanceRecord } from "./net-instance-record.ts";
import type { SchedulingStatus } from "./net-instance.ts";

type SchedulerInput = { readonly generation: number };
type SchedulerCheckpoint = { readonly phase: "select"; readonly starts: number };
type SchedulerRecord = { taskId: TaskId | null; generation: number; retiredGeneration: number };

/** Separate `history: "latest"` document holding durable scheduling bookkeeping apart from animation revisions. */
export const schedulerDoc: ConversationDocToken<SchedulerRecord> = defineDoc<SchedulerRecord>({
	kind: "petrus.scheduler",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ taskId: null, generation: 0, retiredGeneration: 0 }),
	checkpointWhen: () => false,
});

/** Harness operations needed to inspect live and registry-blocked scheduling tasks. */
export type SchedulingHost = Pick<Harness, "snapshot" | "getTask" | "inspect">;

type Inspection = {
	readonly stored: Readonly<NetInstanceRecord> | undefined;
	readonly scheduling: SchedulingStatus;
};

/** Durable per-instance selection scheduler. */
export type Scheduler = {
	readonly task: Task<SchedulerInput, SchedulerCheckpoint, null, object>;
	readonly requestSelection: RequestSelection;
	readonly assertConsistentInTx: (tx: Tx, conversationId: ConversationId, initialized: boolean) => Promise<void>;
	readonly inspect: (host: SchedulingHost, conversationId: ConversationId, context: Context) => Promise<Inspection>;
	readonly retryInTx: (tx: Tx, conversationId: ConversationId, expectedTaskId: TaskId) => Promise<TaskId>;
};

/**
 * Creates a single-task-per-run durable scheduler. Each productive reservation step advances the task checkpoint so
 * Pi Durable invokes `select` again on the latest marking without losing concurrent arrivals. Empty selection or a
 * budget pause retires the task and clears its reference atomically.
 */
export function createScheduler(parts: NetInstanceParts, startCoordinator: StartCoordinator): Scheduler {
	const selectionDone = { status: "terminal", outcome: { status: "completed", result: null } } as const;
	const task = defineTask<SchedulerInput, SchedulerCheckpoint, null>({
		name: `petrus.scheduler.scheduled-v1:${parts.name}`,
		version: 1,
		initial: () => ({ phase: "select", starts: 0 }),
		phases: {
			select: (running, runtime, context) =>
				runtime.commit(async (tx) => {
					const sched = await tx.doc(schedulerDoc, runtime.conversationId);
					assertValidSchedulerRecord(sched);
					if (sched.taskId !== running.id || sched.generation !== running.input.generation) {
						return selectionDone;
					}
					const draft = await tx.doc(netInstanceRecord, runtime.conversationId);
					checkSchedulerNetConsistency(draft.initialized, sched);
					const outcome = await runSelectionNormalized(
						tx,
						runtime.conversationId,
						parts,
						runtime.now(),
						startCoordinator,
					);
					if (outcome.kind === "reserved") {
						return {
							status: "running",
							checkpoint: { phase: "select", starts: running.state.checkpoint.starts + outcome.count },
						};
					}
					sched.retiredGeneration = sched.generation;
					sched.taskId = null;
					return selectionDone;
				}, context),
		},
		abort: (_running, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});

	const expectedKind = task.definition.name;

	async function startSelection(tx: Tx, conversationId: ConversationId, sched: SchedulerRecord): Promise<TaskId> {
		const generation = nextSchedulerGeneration(sched.generation);
		const id = await tx.createTask(task, { generation }, { ownership: { kind: "conversation" }, conversationId });
		sched.generation = generation;
		sched.taskId = id;
		return id;
	}

	async function selectOrRetry(tx: Tx, conversationId: ConversationId, expected?: TaskId): Promise<TaskId> {
		const draft = await tx.doc(netInstanceRecord, conversationId);
		if (expected !== undefined) checkHeader(parts, draft);
		const sched = await tx.doc(schedulerDoc, conversationId);
		assertValidSchedulerRecord(sched);
		checkSchedulerNetConsistency(draft.initialized, sched);
		checkExpectedTask(expected, sched.taskId);
		if (sched.taskId !== null) {
			// Await any outstanding task write. Live tasks coalesce; only a fenced retry can replace a fault.
			const existing = await tx.task(sched.taskId);
			if (keepSelection(existing, conversationId, expectedKind, sched.generation, expected)) return sched.taskId;
		}
		return startSelection(tx, conversationId, sched);
	}

	const requestSelection: RequestSelection = async (tx, conversationId) => {
		await selectOrRetry(tx, conversationId);
	};
	async function retryInTx(tx: Tx, conversationId: ConversationId, expectedTaskId: TaskId): Promise<TaskId> {
		assertPositiveSafeTaskId(expectedTaskId);
		return selectOrRetry(tx, conversationId, expectedTaskId);
	}

	async function inspect(host: SchedulingHost, conversationId: ConversationId, context: Context): Promise<Inspection> {
		const { stored, sched } = await readConsistentNetAndScheduler(parts, host, conversationId, context);
		const scheduling =
			sched?.taskId == null
				? idleOrPaused(stored)
				: await inspectTaskStatus(expectedKind, host, conversationId, sched.taskId, sched.generation, context);
		return { stored, scheduling };
	}

	async function assertConsistentInTx(tx: Tx, conversationId: ConversationId, initialized: boolean): Promise<void> {
		const sched = await tx.doc(schedulerDoc, conversationId);
		assertValidSchedulerRecord(sched);
		checkSchedulerNetConsistency(initialized, sched);
	}

	return { task, requestSelection, assertConsistentInTx, inspect, retryInTx };
}

function nextSchedulerGeneration(current: number): number {
	if (current >= Number.MAX_SAFE_INTEGER) {
		throw new BrokenNetInstance("scheduler generation counter exhausted");
	}
	return current + 1;
}

function checkSchedulerNetConsistency(initialized: boolean, sched: Readonly<SchedulerRecord>): void {
	if (initialized && sched.generation === 0) {
		throw new BrokenNetInstance("initialized net instance is missing scheduler bookkeeping");
	}
	if (!initialized && sched.generation > 0) {
		throw new BrokenNetInstance(
			"net instance document is missing or uninitialized despite existing scheduler bookkeeping",
		);
	}
}

function validateOptionalScheduler(
	sched: Readonly<SchedulerRecord> | undefined,
	initialized: boolean,
): Readonly<SchedulerRecord> | undefined {
	if (sched === undefined) {
		if (initialized) {
			throw new BrokenNetInstance("initialized net instance is missing scheduler document");
		}
		return undefined;
	}
	checkSchedulerNetConsistency(initialized, sched);
	return sched;
}

function isValidSchedulerTaskId(taskId: unknown): boolean {
	return taskId === null || (typeof taskId === "number" && Number.isSafeInteger(taskId) && taskId > 0);
}

function validRetirement({ taskId, generation, retiredGeneration }: Readonly<SchedulerRecord>): boolean {
	if (!Number.isSafeInteger(retiredGeneration) || retiredGeneration < 0) return false;
	return taskId === null ? retiredGeneration === generation : retiredGeneration <= generation;
}

function assertValidSchedulerRecord(sched: Readonly<SchedulerRecord>): void {
	if (!isValidSchedulerTaskId(sched.taskId) || !Number.isSafeInteger(sched.generation) || !validRetirement(sched)) {
		throw new BrokenNetInstance("stored scheduler document is malformed");
	}
}

function assertPositiveSafeTaskId(expectedTaskId: TaskId): void {
	if (!Number.isSafeInteger(expectedTaskId) || expectedTaskId <= 0) {
		throw new RangeError(`expectedTaskId must be a positive safe integer, got ${String(expectedTaskId)}`);
	}
}

function isOwnSchedulerTask(
	record: {
		readonly conversationId: ConversationId;
		readonly kind: string;
		readonly owner?: TaskId | undefined;
		readonly input: unknown;
	},
	conversationId: ConversationId,
	expectedKind: string,
	expectedGeneration: number,
): boolean {
	if (record.conversationId !== conversationId || record.kind !== expectedKind || record.owner !== undefined) {
		return false;
	}
	return hasExpectedGeneration(record.input, expectedGeneration);
}

function hasExpectedGeneration(input: unknown, expectedGeneration: number): boolean {
	if (typeof input !== "object" || input === null || Array.isArray(input) || !("generation" in input)) {
		return false;
	}
	return input.generation === expectedGeneration;
}

function checkExpectedTask(expected: TaskId | undefined, actual: TaskId | null): void {
	if (expected !== undefined && actual !== expected) {
		throw new Error(`expected scheduling task ${String(expected)}, found ${String(actual)}`);
	}
}

function keepSelection(
	existing: Awaited<ReturnType<Tx["task"]>>,
	conversationId: ConversationId,
	kind: string,
	generation: number,
	expected: TaskId | undefined,
): boolean {
	if (!isLiveOwnScheduler(existing, conversationId, kind, generation)) return expected === undefined;
	if (expected !== undefined) {
		throw new Error(`scheduling task ${String(expected)} is still live (${existing.state.status})`);
	}
	return true;
}

function isLiveOwnScheduler(
	existing: Awaited<ReturnType<Tx["task"]>>,
	conversationId: ConversationId,
	expectedKind: string,
	expectedGeneration: number,
): existing is NonNullable<Awaited<ReturnType<Tx["task"]>>> {
	return (
		existing !== undefined &&
		isOwnSchedulerTask(existing, conversationId, expectedKind, expectedGeneration) &&
		existing.state.status !== "terminal"
	);
}

/** A task ID can clear, but each new scheduler has a higher generation. Both must stay stable across the net read. */
export async function readConsistentNetAndScheduler(
	parts: NetInstanceParts,
	host: Pick<SchedulingHost, "snapshot">,
	conversationId: ConversationId,
	context: Context,
): Promise<{
	readonly stored: Readonly<NetInstanceRecord> | undefined;
	readonly sched: Readonly<SchedulerRecord> | undefined;
}> {
	let before = await host.snapshot(schedulerDoc, conversationId, context);
	for (;;) {
		const stored = await host.snapshot(netInstanceRecord, conversationId, context);
		const after = await host.snapshot(schedulerDoc, conversationId, context);
		if (sameScheduler(before, after)) {
			assertInitialization(parts, stored);
			return { stored, sched: validateOptionalScheduler(after, stored?.initialized === true) };
		}
		before = after;
	}
}

function sameScheduler(
	before: Readonly<SchedulerRecord> | undefined,
	after: Readonly<SchedulerRecord> | undefined,
): boolean {
	if (after !== undefined) {
		assertValidSchedulerRecord(after);
	}
	if (before === undefined || after === undefined) {
		return before === after;
	}
	return before.generation === after.generation && before.taskId === after.taskId;
}

function idleOrPaused(stored: Readonly<NetInstanceRecord> | undefined): SchedulingStatus {
	return stored?.budget?.paused === true ? { status: "paused" } : { status: "idle" };
}

async function inspectTaskStatus(
	expectedKind: string,
	host: SchedulingHost,
	conversationId: ConversationId,
	taskId: TaskId,
	generation: number,
	context: Context,
): Promise<SchedulingStatus> {
	const record = await host.getTask(taskId, context);
	const faultReason = taskFaultReason(record, conversationId, expectedKind, generation);
	if (faultReason !== undefined) {
		return { status: "faulted", taskId, reason: faultReason };
	}
	const blocked = await blockedReasonOf(host, taskId, context);
	return blocked === undefined ? { status: "scheduled", taskId } : { status: "blocked", taskId, blocked };
}

function taskFaultReason(
	record: Awaited<ReturnType<SchedulingHost["getTask"]>>,
	conversationId: ConversationId,
	expectedKind: string,
	generation: number,
): string | undefined {
	if (record === undefined) {
		return "missing_task_record";
	}
	if (!isOwnSchedulerTask(record, conversationId, expectedKind, generation)) {
		return "invalid_scheduler_reference";
	}
	if (record.state.status === "terminal" || record.state.status === "completing") {
		return outcomeReason(record.state.outcome);
	}
	return undefined;
}

async function blockedReasonOf(host: SchedulingHost, taskId: TaskId, context: Context): Promise<string | undefined> {
	// A retained task graph can miss a registry change during its initial build. Inspect live work on the session line.
	const inspection = await host.inspect(context);
	const state = inspection.tasks.find(({ record }) => record.id === taskId)?.state;
	return state?.kind === "blocked" ? state.reason : undefined;
}

async function runSelectionNormalized(
	tx: Tx,
	conversationId: ConversationId,
	parts: NetInstanceParts,
	now: number,
	startCoordinator: StartCoordinator,
): ReturnType<typeof reserveStepInTx> {
	try {
		return await reserveStepInTx(tx, conversationId, parts, now, startCoordinator);
	} catch (error) {
		// Normalize without attaching a potentially poisoned `cause` so Durable's failure serializer stays safe.
		// eslint-disable-next-line preserve-caught-error -- normalized plain Error prevents throwing getter from failing the Durable session.
		throw new Error(safeErrorMessage(error));
	}
}

function outcomeReason(outcome: TaskOutcome<unknown>): string {
	if (outcome.status === "faulted" || outcome.status === "failed") {
		const msg: unknown = outcome.error.message;
		return typeof msg === "string" && msg.length > 0 ? msg : outcome.status;
	}
	return nonErrorOutcomeReason(outcome);
}

function nonErrorOutcomeReason(
	outcome: Extract<TaskOutcome<unknown>, { readonly status: "aborted" | "orphaned" | "completed" }>,
): string {
	if (outcome.status === "aborted") {
		return outcome.reason ?? "aborted";
	}
	return outcome.status === "orphaned" ? outcome.reason : "unexpectedly_completed";
}
