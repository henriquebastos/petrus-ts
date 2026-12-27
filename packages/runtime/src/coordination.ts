import type { JsonValue } from "@earendil-works/chord/json";
import type {
	ConversationDocFamilyToken,
	ConversationId,
	Task,
	TaskId,
	TaskRecord,
	Tx,
} from "@earendil-works/pi-durable";
import { defineDocFamily, defineTask } from "@earendil-works/pi-durable";
import { compile, obj, str, unknown } from "@earendil-works/pi-schema";
import type { Token } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { Execution, ExecutionInput } from "./execution.ts";
import type { HandlerResult } from "./handlers.ts";
import type { NetInstanceParts, RequestSelection, StartCoordinator } from "./net-instance-commit.ts";
import { checkHeader, completeFiringInTx, safeErrorMessage } from "./net-instance-commit.ts";
import type { NetInstanceRecord, StoredActiveFiring } from "./net-instance-record.ts";
import { netInstanceRecord } from "./net-instance-record.ts";
import { BrokenNetInstance } from "./net-instance.ts";

type Checkpoint = { readonly phase: "launch" } | { readonly phase: "settle"; readonly worker: TaskId };
type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type LaunchReceipt = { initialized: boolean; worker: TaskId | null };

// Terminal task records discard checkpoints. This receipt distinguishes no launch from a missing worker record.
const launchReceipt: ConversationDocFamilyToken<LaunchReceipt, null> = defineDocFamily<LaunchReceipt, null>({
	kind: "petrus.native-launch",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: () => ({ initialized: false, worker: null }),
	checkpointWhen: () => false,
});

const resultShape = compile(obj({ variant: str(), value: unknown() }));

/** The per-firing coordinator and O(1) direct task checks used by host abort and resolution. */
export type Coordination = {
	readonly task: Task<ExecutionInput, Checkpoint, null, object>;
	readonly startCoordinator: StartCoordinator;
	readonly coordinatorTaskIdOf: (tx: Tx, conversationId: ConversationId, firingId: string) => Promise<TaskId>;
	readonly requireEnded: (tx: Tx, conversationId: ConversationId, firingId: string) => Promise<void>;
};

/**
 * Reserves one conversation-owned coordinator per internal firing. Verifies graph version, net identity, active
 * firing ownership, and worker identity before launch, settlement, abort, and manual resolution.
 */
export function createCoordination(
	parts: NetInstanceParts,
	executions: readonly Execution[],
	requestSelection: RequestSelection,
): Coordination {
	const byTransition = new Map(executions.map((registered) => [registered.transition.id, registered]));

	const task = defineTask<ExecutionInput, Checkpoint, null>({
		name: `petrus.coordinator.scheduled-v1:${parts.name}`,
		version: 1,
		initial: () => ({ phase: "launch" }),
		phases: {
			launch: (running, runtime, context) =>
				normalizeCoordinatorPhase(() =>
					runtime.commit(async (tx) => {
						const registered = byTransition.get(running.input.transition);
						if (registered === undefined) {
							throw new Error(`no execution runs ${running.input.transition}`);
						}
						const draft = await tx.doc(netInstanceRecord, runtime.conversationId);
						checkHeader(parts, draft);
						verifyActiveMatchesCoordinator(draft, running.id, running.input);
						const receipt = await tx.doc(launchReceipt, runtime.conversationId, String(running.id), null);
						if (!receipt.initialized || receipt.worker !== null) {
							throw new Error(`inconsistent launch for ${running.input.id}`);
						}
						const worker = await registered.launch(tx, running.input, running.id);
						receipt.worker = worker;
						return {
							status: "waiting",
							on: [worker],
							policy: "allSettled",
							checkpoint: { phase: "settle", worker },
						};
					}, context),
				),
			settle: (running, runtime, context) =>
				normalizeCoordinatorPhase(() =>
					runtime.commit(async (tx) => {
						const receipt = await tx.doc(launchReceipt, runtime.conversationId, String(running.id), null);
						if (receipt.worker !== running.state.checkpoint.worker) {
							throw new Error(`inconsistent execution for ${running.input.id}`);
						}
						await settle(tx, running.id, running.input, runtime.conversationId, runtime.now());
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, context),
				),
		},
		abort: (running, runtime, context) =>
			normalizeCoordinatorPhase(() =>
				runtime.commit(async (tx) => {
					await settle(tx, running.id, running.input, runtime.conversationId, runtime.now());
					return { status: "terminal", outcome: { status: "aborted" } };
				}, context),
			),
	});

	const startCoordinator: StartCoordinator = async (tx, conversationId, input) => {
		const id = await tx.createTask(task, input, {
			ownership: { kind: "conversation" },
			conversationId,
		});
		(await tx.doc(launchReceipt, conversationId, String(id), null)).initialized = true;
		return id;
	};

	async function settle(
		tx: Tx,
		owner: TaskId,
		input: ExecutionInput,
		conversationId: ConversationId,
		at: number,
	): Promise<void> {
		// Table read (`workerOf`) runs strictly before any table write (`requestSelection`).
		const worker = await workerOf(tx, owner, conversationId, input);
		if (worker === undefined) {
			return;
		}
		if (worker.state.status !== "terminal") {
			throw new Error(`execution of ${input.id} has not ended`);
		}
		const draft = await tx.doc(netInstanceRecord, conversationId);
		checkHeader(parts, draft);
		verifyActiveMatchesCoordinator(draft, owner, input);
		const outcome = worker.state.outcome;
		if ("result" in outcome) {
			const result = checkedResult(outcome.result);
			await completeFiringInTx(tx, conversationId, parts, input.id, result, at, requestSelection);
		}
	}

	async function checkedCoordinator(
		tx: Tx,
		conversationId: ConversationId,
		firingId: string,
	): Promise<{ readonly active: Readonly<StoredActiveFiring>; readonly coordinator: StoredTask | undefined }> {
		const draft = await tx.doc(netInstanceRecord, conversationId);
		checkHeader(parts, draft);
		const active = activeOf(draft, firingId);
		const coordinator = await tx.task(active.coordinatorTaskId);
		checkCoordinatorRecord(coordinator, conversationId, task.definition.name, active);
		return { active, coordinator };
	}

	async function coordinatorTaskIdOf(tx: Tx, conversationId: ConversationId, firingId: string): Promise<TaskId> {
		return (await checkedCoordinator(tx, conversationId, firingId)).active.coordinatorTaskId;
	}

	async function requireEnded(tx: Tx, conversationId: ConversationId, firingId: string): Promise<void> {
		const { active, coordinator } = await checkedCoordinator(tx, conversationId, firingId);
		if (coordinator?.state.status !== "terminal") {
			throw new Error(`the coordinator of firing ${firingId} has not ended`);
		}
		const worker = await workerOf(tx, active.coordinatorTaskId, conversationId, coordinator.input);
		if (worker !== undefined && worker.state.status !== "terminal") {
			throw new Error(`the execution of firing ${firingId} has not ended`);
		}
	}

	return { task, startCoordinator, coordinatorTaskIdOf, requireEnded };
}

function activeOf(draft: Readonly<NetInstanceRecord>, firingId: string): Readonly<StoredActiveFiring> {
	const active = Object.hasOwn(draft.activeFirings, firingId) ? draft.activeFirings[firingId] : undefined;
	if (active?.id !== firingId) {
		throw new BrokenNetInstance(`no active firing ${firingId}`);
	}
	return active;
}

async function normalizeCoordinatorPhase<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		// Normalize without attaching a potentially poisoned `cause` so Durable's failure serializer stays safe.
		// eslint-disable-next-line preserve-caught-error -- normalized plain Error prevents throwing getter from failing the Durable session.
		throw new Error(safeErrorMessage(error));
	}
}

function verifyActiveMatchesCoordinator(
	draft: Readonly<NetInstanceRecord>,
	coordinatorId: TaskId,
	input: ExecutionInput,
): void {
	const active = activeOf(draft, input.id);
	if (
		active.coordinatorTaskId !== coordinatorId ||
		active.transition !== input.transition ||
		active.startedAt !== input.startedAt ||
		tokenKey(active.binding) !== tokenKey(input.binding)
	) {
		throw new BrokenNetInstance(`coordinator ${String(coordinatorId)} does not match active firing ${input.id}`);
	}
}

function checkCoordinatorRecord(
	coordinator: StoredTask | undefined,
	conversationId: ConversationId,
	expectedKind: string,
	active: Readonly<StoredActiveFiring>,
): void {
	if (coordinator === undefined) {
		throw new BrokenNetInstance(`missing coordinator task for firing ${active.id}`);
	}
	if (
		coordinator.conversationId !== conversationId ||
		coordinator.kind !== expectedKind ||
		!matchesInput(coordinator.input, active)
	) {
		throw new BrokenNetInstance(`inconsistent coordinator task record for firing ${active.id}`);
	}
}

function matchesInput(input: JsonValue, active: Readonly<StoredActiveFiring>): boolean {
	if (!isObject(input)) {
		return false;
	}
	return (
		input.id === active.id &&
		input.transition === active.transition &&
		input.startedAt === active.startedAt &&
		matchesBinding(input.binding, active.binding)
	);
}

function matchesBinding(actual: JsonValue | undefined, expected: Readonly<Record<string, JsonValue>>): boolean {
	return actual !== undefined && tokenKey(actual) === tokenKey(expected);
}

async function workerOf(
	tx: Tx,
	owner: TaskId,
	conversationId: ConversationId,
	input: Token,
): Promise<StoredTask | undefined> {
	const receipt = await tx.doc(launchReceipt, conversationId, String(owner), null);
	if (!receipt.initialized) {
		throw new Error("missing native launch receipt");
	}
	if (receipt.worker === null) {
		return undefined;
	}
	const worker = await tx.task(receipt.worker);
	if (worker === undefined || !belongsTo(worker, owner, conversationId, input)) {
		throw new Error("missing or inconsistent native execution record");
	}
	return worker;
}

function belongsTo(worker: StoredTask, owner: TaskId, conversationId: ConversationId, input: Token): boolean {
	return (
		worker.owner === owner && worker.conversationId === conversationId && tokenKey(worker.input) === tokenKey(input)
	);
}

function isObject(value: JsonValue): value is Record<string, JsonValue> {
	// Stryker disable next-line ConditionalExpression: JSON primitives have no variant field; this narrows their type.
	const object = typeof value === "object";
	return object && value !== null && !Array.isArray(value);
}

function checkedResult(value: JsonValue): HandlerResult {
	if (!isObject(value)) {
		throw new TypeError("native execution returned an invalid result envelope");
	}
	const { variant, value: result } = value;
	if (!resultShape.check(value) || typeof variant !== "string" || result === undefined) {
		throw new TypeError("native execution returned an invalid result envelope");
	}
	return { variant, value: result };
}
