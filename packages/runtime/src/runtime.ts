import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Extension, Harness, TaskId, Tx } from "@earendil-works/pi-durable";
import { defineExtension } from "@earendil-works/pi-durable";
import type { Marking, Net, SelectionPolicy, Transition, TransitionId } from "@petrus/petri-net";
import { isHandlerTransition, isSourceTransition, netProblems, testArcId } from "@petrus/petri-net";
import { readStableInstance } from "./consistent-read.ts";
import { createCoordination } from "./coordination.ts";
import type { Execution } from "./execution.ts";
import { defaultExecution } from "./execution.ts";
import type { HandlerResult } from "./handlers.ts";
import { createNetInstanceCache } from "./net-instance-cache.ts";
import type { NetInstanceRecord } from "./net-instance-record.ts";
import type { NetInstanceParts } from "./net-instance-commit.ts";
import {
	checkedSnapshot,
	cloneHandlerResult,
	cloneMarkingInput,
	cloneSourceEvents,
	completeFiringInTx,
	deliverInTx,
	initialBudget,
	initializeInTx,
	raiseStartLimitInTx,
} from "./net-instance-commit.ts";
import type {
	ActiveFiring,
	CompletedFiring,
	Delivered,
	Initialized,
	NetInstanceSnapshot,
	SchedulingStatus,
	SourceEvent,
	StartBudget,
} from "./net-instance.ts";
import { createScheduler, readConsistentNetAndScheduler } from "./scheduling.ts";
import type { Clock } from "./seams.ts";

/** Where net instances live: a Durable Harness whose commits, snapshots, task lookups, and aborts the runtime uses. */
export type NetInstanceHost = Pick<
	Harness,
	"commit" | "snapshot" | "abortTask" | "getTask" | "inspect" | "observeCommits"
>;

/** State and scheduler status from a single inspection of the instance. */
export type InstanceInspection = { readonly state: NetInstanceSnapshot; readonly scheduling: SchedulingStatus };

/** One net instance: the state and operations of one net in one Durable conversation. */
export type NetInstance = {
	/** Durable conversation bound to this net instance handle. */
	readonly conversationId: ConversationId;
	/** Initializes the declared initial marking once and requests selection, even for an empty marking. */
	readonly initialize: (initialMarking: Marking, context: Context) => Promise<Initialized>;
	/** Transaction-composable one-time initialization for hosts committing metadata alongside initial state. */
	readonly initializeInTx: (tx: Tx, initialMarking: Marking, at?: number) => Promise<Initialized>;
	/**
	 * Applies an ordered atomic batch of host-supplied source events and requests selection in the same commit.
	 * Any invalid event rolls back the whole batch.
	 */
	readonly deliver: (events: readonly SourceEvent[], context: Context) => Promise<Delivered>;
	/**
	 * Transaction-composable source delivery so host integrations commit receipts, cursors, metadata, source effects,
	 * and the durable scheduling request together.
	 */
	readonly deliverInTx: (tx: Tx, events: readonly SourceEvent[], at?: number) => Promise<Delivered>;
	/** Current self-contained revision snapshot. A new conversation holds an uninitialized empty snapshot. */
	readonly state: (context: Context) => Promise<NetInstanceSnapshot>;
	/** Active internal firings currently in flight, in reservation order. */
	readonly inFlight: (context: Context) => Promise<readonly ActiveFiring[]>;
	/** Durable start usage and pause state. */
	readonly budget: (context: Context) => Promise<StartBudget>;
	/** Control operation raising the absolute start ceiling and requesting selection when credit increases. */
	readonly raiseStartLimit: (ceiling: number, context: Context) => Promise<StartBudget>;
	/** Reads state and scheduling together, retrying both if selection retires or a retry replaces the task. */
	readonly inspect: (context: Context) => Promise<InstanceInspection>;
	/** Inspects the durable scheduling task for live, paused, registry-blocked, or faulted states. */
	readonly scheduling: (context: Context) => Promise<SchedulingStatus>;
	/**
	 * Atomically replaces a missing or terminal scheduling task only if `expectedTaskId` still matches in the
	 * transaction. Throws if the expected ID changed or the task is still live.
	 */
	readonly retryScheduling: (expectedTaskId: TaskId, context: Context) => Promise<TaskId>;
	/** Requests cancellation of an active firing through its conversation-owned coordinator. */
	readonly abort: (firingId: string, context: Context) => Promise<"marked" | "terminal">;
	/**
	 * Resolves an active firing with a supplied result only after its coordinator and worker are terminal.
	 * Rejects stale or unknown firing IDs and invalid results.
	 */
	readonly resolve: (firingId: string, result: HandlerResult, context: Context) => Promise<CompletedFiring>;
};

/** A net that runs on Pi Durable: the extension that the host installs, and the instances it opens. */
export type Runtime = {
	/** The authored net shared across execution, analysis, and display. */
	readonly net: Net;
	/** Registers scheduler, coordinator, and execution tasks. Install child tasks in the same Harness registry. */
	readonly extension: Extension;
	/** The net instance in one conversation of a Harness that has the extension. */
	readonly instance: (host: NetInstanceHost, conversationId: ConversationId) => NetInstance;
};

/**
 * Runtime name, optional immutable graph version, nonce, authored net, selection policy, shared clock, executions,
 * and initial start ceiling. Ordinary consuming routes and sinks receive automatic default workers when omitted from
 * `executions`. Explicit variant handlers require a matching execution. Source transitions must not have executions.
 */
export type RuntimeOptions = {
	/** Reject missing state instead of allowing the first delivery to initialize a conversation. */
	readonly requireInitialization?: boolean;
	readonly name: string;
	readonly graphVersion?: string | undefined;
	/** Unique for this runtime object, including across process restarts. */
	readonly nonce: string;
	readonly net: Net;
	readonly policy: SelectionPolicy;
	readonly clock: Clock;
	readonly executions?: readonly Execution[] | undefined;
	/** A finite, nonnegative integer ceiling for committed internal starts. */
	readonly startLimit: number;
};

/**
 * Builds a scheduled two-phase runtime on Pi Durable: host source events, durable reservation steps, per-firing
 * coordinators with owned workers, individual completions, and rewindable single-revision playback state.
 */
export function createRuntime(options: RuntimeOptions): Runtime {
	const { name, policy, clock, startLimit, net } = options;
	const graphVersion = options.graphVersion ?? name;
	checkRuntimeIdentity(name, graphVersion);
	checkCeiling(startLimit);
	const problems = netProblems(net);
	if (problems.length > 0) {
		throw new Error(`invalid net: ${problems.join("; ")}`);
	}
	const transitionsById = new Map<TransitionId, Transition>(
		Array.from(net.transitions.values(), (transition) => [transition.id, transition]),
	);
	const executions = resolveExecutions(name, transitionsById, options.executions ?? []);
	const parts: NetInstanceParts = {
		requireInitialization: options.requireInitialization === true,
		name,
		graphVersion,
		startLimit,
		net,
		transitionsById,
		testIds: authoredTestIds(net),
		policy,
		cache: createNetInstanceCache(options.nonce),
	};
	const coordination = createCoordination(parts, executions, (tx, cid) => scheduler.requestSelection(tx, cid));
	const scheduler = createScheduler(parts, coordination.startCoordinator);
	const emptyBudget = initialBudget(parts);

	function instance(host: NetInstanceHost, conversationId: ConversationId): NetInstance {
		function snapshot(stored: Readonly<NetInstanceRecord> | undefined): NetInstanceSnapshot {
			return stored === undefined ? emptySnapshot(name, graphVersion, emptyBudget) : checkedSnapshot(parts, stored);
		}
		async function state(context: Context): Promise<NetInstanceSnapshot> {
			const { stored } = await readConsistentNetAndScheduler(parts, host, conversationId, context);
			return snapshot(stored);
		}
		async function inspect(context: Context): Promise<InstanceInspection> {
			const { stored, scheduling } = await readStableInstance(host, conversationId, () =>
				scheduler.inspect(host, conversationId, context),
			);
			return { state: snapshot(stored), scheduling };
		}
		return {
			conversationId,
			initialize: (initialMarking, context) => {
				const detached = cloneMarkingInput(initialMarking);
				return host.commit(
					(tx) => initializeInTx(tx, conversationId, parts, detached, clock.now(), scheduler.requestSelection),
					context,
				);
			},
			initializeInTx: (tx, initialMarking, at) =>
				initializeInTx(
					tx,
					conversationId,
					parts,
					cloneMarkingInput(initialMarking),
					at ?? clock.now(),
					scheduler.requestSelection,
				),
			deliver: (events, context) => {
				const detached = cloneSourceEvents(events);
				return host.commit(
					(tx) => deliverInTx(tx, conversationId, parts, detached, clock.now(), scheduler.requestSelection),
					context,
				);
			},
			deliverInTx: (tx, events, at) =>
				deliverInTx(
					tx,
					conversationId,
					parts,
					cloneSourceEvents(events),
					at ?? clock.now(),
					scheduler.requestSelection,
				),
			state,
			inFlight: async (context) => Object.values((await state(context)).activeFirings),
			budget: async (context) => (await state(context)).budget,
			raiseStartLimit: (ceiling, context) => {
				checkCeiling(ceiling);
				return host.commit(
					(tx) =>
						raiseStartLimitInTx(
							tx,
							conversationId,
							parts,
							ceiling,
							clock.now(),
							scheduler.requestSelection,
							scheduler.assertConsistentInTx,
						),
					context,
				);
			},
			inspect,
			scheduling: async (context) => (await inspect(context)).scheduling,
			retryScheduling: (expectedTaskId, context) =>
				host.commit((tx) => scheduler.retryInTx(tx, conversationId, expectedTaskId), context),
			abort: async (firingId, context) => {
				const taskId = await host.commit(
					(tx) => coordination.coordinatorTaskIdOf(tx, conversationId, firingId),
					context,
				);
				return host.abortTask(taskId, context);
			},
			resolve: (firingId, result, context) => {
				const detached = cloneHandlerResult(result);
				return host.commit(async (tx) => {
					await coordination.requireEnded(tx, conversationId, firingId);
					return completeFiringInTx(
						tx,
						conversationId,
						parts,
						firingId,
						detached,
						clock.now(),
						scheduler.requestSelection,
					);
				}, context);
			},
		};
	}

	return {
		net,
		extension: defineExtension({
			name: `petrus.scheduled-v1:${name}`,
			tasks: [
				scheduler.task,
				coordination.task,
				...executions.flatMap((registered) => registered.extension.tasks ?? []),
			],
		}),
		instance,
	};
}

function emptySnapshot(name: string, graphVersion: string, budget: StartBudget): NetInstanceSnapshot {
	return {
		net: name,
		graphVersion,
		initialized: false,
		marking: {},
		enabled: { kind: "ok", elements: [] },
		activeFirings: {},
		budget: { ...budget },
		lastChange: null,
	};
}

function resolveExecutions(
	runtimeName: string,
	declared: ReadonlyMap<TransitionId, Transition>,
	supplied: readonly Execution[],
): readonly Execution[] {
	const byId = new Map<TransitionId, Execution>();
	for (const registered of supplied) {
		checkSuppliedExecution(registered, declared, byId);
		byId.set(registered.transition.id, registered);
	}
	return [...declared.values()].flatMap((transition) => executionForTransition(runtimeName, transition, byId));
}

function checkSuppliedExecution(
	registered: Execution,
	declared: ReadonlyMap<TransitionId, Transition>,
	seen: ReadonlyMap<TransitionId, Execution>,
): void {
	const id = registered.transition.id;
	if (seen.has(id)) {
		throw new Error(`duplicate execution for transition ${id}`);
	}
	const expected = declared.get(id);
	if (expected === undefined) {
		throw new Error(`execution for ${id} has no matching transition in net`);
	}
	if (expected !== registered.transition) {
		throw new Error(`execution for ${id} does not match the transition declared in net`);
	}
	if (isSourceTransition(expected)) {
		throw new Error(`source transition ${id} cannot have an execution worker`);
	}
}

function executionForTransition(
	runtimeName: string,
	transition: Transition,
	supplied: ReadonlyMap<TransitionId, Execution>,
): readonly Execution[] {
	if (isSourceTransition(transition)) {
		return [];
	}
	const provided = supplied.get(transition.id);
	if (provided !== undefined) {
		return [provided];
	}
	if (isHandlerTransition(transition)) {
		throw new Error(`handler ${transition.id} in net has no matching execution`);
	}
	return [defaultExecution(runtimeName, transition)];
}

function checkRuntimeIdentity(name: string, graphVersion: string): void {
	if (name.length === 0 || graphVersion.length === 0) {
		throw new RangeError("runtime name and graphVersion must be non-empty strings");
	}
}

export function authoredTestIds(net: Net): ReadonlySet<string> {
	return new Set([...net.transitions.values()].flatMap(testIds));
}

function testIds({ id, reads = [], inhibitors = [] }: Transition): readonly string[] {
	return [
		...Array.from(reads.values(), (_, i) => testArcId(id, "read", i)),
		...Array.from(inhibitors.values(), (_, i) => testArcId(id, "inhibitor", i)),
	];
}

function checkCeiling(ceiling: number): void {
	if (!Number.isSafeInteger(ceiling) || ceiling < 0) {
		throw new RangeError("the start ceiling must be a nonnegative safe integer");
	}
}
