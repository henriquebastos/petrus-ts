import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Extension, Harness } from "@earendil-works/pi-durable";
import { defineExtension } from "@earendil-works/pi-durable";
import type { HandlerTransition, Net, SelectionPolicy, TransitionId } from "@petrus/petri-net";
import { netProblems } from "@petrus/petri-net";
import { admit } from "./admit.ts";
import { createCoordination } from "./coordination.ts";
import type { Execution } from "./execution.ts";
import type { HandlerResult } from "./handlers.ts";
import { createNetInstanceCache } from "./net-instance-cache.ts";
import type { Committed, CommittedCompletion } from "./net-instance-commit.ts";
import { checkedState, commitCompletionToNetInstance, commitToNetInstance } from "./net-instance-commit.ts";
import { netInstanceRecord } from "./net-instance-record.ts";
import type { Batch, NetInstanceState, StartBudget } from "./net-instance.ts";
import { viewOf } from "./net-instance-view.ts";
import type { Operation } from "./operations.ts";
import { admitCompletion, hostBatchProblems, operationsInFlight, startedOperation } from "./operations.ts";
import type { Clock } from "./seams.ts";

/** Where net instances live: a Durable Harness, whose commits, committed reads and task aborts a net instance uses. */
export type NetInstanceHost = Pick<Harness, "commit" | "snapshot" | "abortTask">;

/** One net instance: the state of the net in one Durable conversation. */
export type NetInstance = {
	/**
	 * Admits tokens, fires enabled plain transitions atomically, and reserves enabled handlers with coordinators in one
	 * commit. Returns before handler execution. A repeated request returns its recorded ingress without allocating again.
	 */
	readonly enqueue: (batch: Batch, context: Context) => Promise<Committed>;
	/** The committed state. A conversation with no instance yet has no tokens and an empty log. */
	readonly state: (context: Context) => Promise<NetInstanceState>;
	/** The handler operations that the committed log reserved and has no completion for, in log order. */
	readonly inFlight: (context: Context) => Promise<readonly Operation[]>;
	/** Durable handler-start usage and pause state, separate from the marking and log. */
	readonly budget: (context: Context) => Promise<StartBudget>;
	/** Raises the absolute handler-start ceiling. Repeated increases do not grant additional credit. */
	readonly raiseStartLimit: (ceiling: number, context: Context) => Promise<Committed>;
	/**
	 * Requests cancellation through the coordinator's ownership tree. A mark does not promise a domain-aborted result.
	 * Native task code chooses the result. Cancellation before launch creates no worker and leaves the inputs held.
	 */
	readonly abort: (operationId: string, context: Context) => Promise<"marked" | "terminal">;
	/**
	 * Records a supplied result only after the coordinator and its worker have ended. Preserves their outcomes.
	 * Validates every call, including duplicates. The first valid recorded result wins without restarting execution.
	 */
	readonly resolve: (operationId: string, result: HandlerResult, context: Context) => Promise<CommittedCompletion>;
};

/** A net that runs on Pi Durable: the extension that the host installs, and the instances it opens. */
export type Runtime = {
	/** The authored net (places, plain transitions, and first-class handlers) used by replay and inspection. */
	readonly net: Net;
	/** Registers coordinators and execution tasks. Install additional native child tasks in the same Harness registry. */
	readonly extension: Extension;
	/** The net instance in one conversation of a Harness that has the extension. */
	readonly instance: (host: NetInstanceHost, conversationId: ConversationId) => NetInstance;
};

/**
 * A runtime name, authored net, selection policy, shared Harness clock, native executions, and initial start ceiling.
 * Native task names must be unique in the Harness registry. Stored budgets override the initial ceiling on reopen.
 */
export type RuntimeOptions = {
	readonly name: string;
	/** Unique for this runtime object, including across process restarts. A host can use a random UUID. */
	readonly nonce: string;
	readonly net: Net;
	readonly policy: SelectionPolicy;
	readonly clock: Clock;
	readonly executions?: readonly Execution[];
	/** A finite, nonnegative integer ceiling for the instance's committed handler reservations. */
	readonly startLimit: number;
};

/**
 * Runs an authored net directly on Pi Durable: plain transitions execute atomically up to `stepLimit`, while declared
 * handler transitions reserve inputs, launch owned native tasks, and settle terminal results directly to output places.
 */
export function createRuntime(options: RuntimeOptions): Runtime {
	const { name, policy, clock, startLimit } = options;
	checkCeiling(startLimit);
	const executions = options.executions ?? [];
	const net = reconcileNet(options.net, executions);
	const problems = netProblems(net);
	if (problems.length > 0) {
		throw new Error(`invalid net: ${problems.join("; ")}`);
	}
	const handlers = new Map<TransitionId, HandlerTransition>((net.handlers ?? []).map((h) => [h.id, h]));
	const handlerIds = new Set(handlers.keys());
	const { task, parts, taskOf, requireEnded } = createCoordination(
		{
			name,
			startLimit,
			cache: createNetInstanceCache(options.nonce),
			net,
			policy,
			handlers,
			handlerIds,
		},
		executions,
	);
	const initialBudget: StartBudget = { ceiling: startLimit, used: 0, paused: false };

	function instance(host: NetInstanceHost, conversationId: ConversationId): NetInstance {
		async function state(context: Context): Promise<NetInstanceState> {
			const stored = await host.snapshot(netInstanceRecord, conversationId, context);
			return stored === undefined ? { marking: {}, log: [] } : checkedState(parts, stored);
		}
		return {
			enqueue: (batch, context) => {
				const reserved = hostBatchProblems(batch);
				if (reserved.length > 0) {
					return Promise.reject(new Error(`invalid batch ${batch.requestId}: ${reserved.join("; ")}`));
				}
				// The time is read inside the commit, so the log's times never go back in log order.
				return host.commit((tx) => {
					const at = clock.now();
					return commitToNetInstance(tx, conversationId, parts, (current) => admit(net, current, batch, at), at);
				}, context);
			},
			state,
			inFlight: async (context) => operationsInFlight((await state(context)).log),
			budget: async (context) => {
				const stored = await host.snapshot(netInstanceRecord, conversationId, context);
				if (stored === undefined) return initialBudget;
				checkedState(parts, stored);
				return stored.budget ?? initialBudget;
			},
			raiseStartLimit: (ceiling, context) =>
				host.commit(async (tx) => {
					checkCeiling(ceiling);
					const draft = await tx.doc(netInstanceRecord, conversationId);
					const current = checkedState(parts, draft);
					const budget = draft.budget ?? initialBudget;
					const requestId = `start-limit:${String(ceiling)}`;
					if (viewOf(current).ingressOf(requestId) === undefined && ceiling < budget.ceiling) {
						throw new RangeError("the start ceiling cannot decrease");
					}
					if (ceiling > budget.ceiling) {
						draft.budget = { ...budget, ceiling, paused: false };
					}
					const at = clock.now();
					return commitToNetInstance(
						tx,
						conversationId,
						parts,
						(view) => admit(net, view, { requestId, tokens: {} }, at),
						at,
					);
				}, context),
			resolve: (operationId, result, context) =>
				host.commit(async (tx) => {
					await requireEnded(tx, conversationId, operationId);
					const at = clock.now();
					return commitCompletionToNetInstance(
						tx,
						conversationId,
						parts,
						(view) => admitCompletion(net, handlers, view, operationId, result, at),
						at,
					);
				}, context),
			abort: async (operationId, context) => {
				const operation = startedOperation(viewOf(await state(context)), operationId);
				if (operation === undefined) {
					throw new Error(`no operation ${operationId} has started`);
				}
				const taskId = await host.commit((tx) => taskOf(tx, conversationId, operationId), context);
				return host.abortTask(taskId, context);
			},
		};
	}

	return {
		net,
		extension: defineExtension({
			name: `petrus.boundary-v1:${name}`,
			tasks: [task, ...executions.flatMap((registered) => registered.extension.tasks ?? [])],
		}),
		instance,
	};
}

function reconcileNet(rawNet: Net, executions: readonly Execution[]): Net {
	const execHandlers = executions.map((registered) => registered.transition);
	if (rawNet.handlers === undefined) {
		return execHandlers.length === 0
			? { places: rawNet.places, transitions: rawNet.transitions }
			: { places: rawNet.places, transitions: rawNet.transitions, handlers: execHandlers };
	}
	verifyDeclaredHandlers(rawNet.handlers, execHandlers);
	return rawNet;
}

function verifyDeclaredHandlers(
	declaredList: readonly HandlerTransition[],
	providedList: readonly HandlerTransition[],
): void {
	const declared = new Map(declaredList.map((handler) => [handler.id, handler]));
	const provided = new Set<TransitionId>();
	for (const handler of providedList) {
		checkProvidedHandler(handler, declared, provided);
	}
	for (const handler of declaredList) {
		if (!provided.has(handler.id)) {
			throw new Error(`handler ${handler.id} in net.handlers has no matching execution`);
		}
	}
}

function checkProvidedHandler(
	handler: HandlerTransition,
	declared: ReadonlyMap<TransitionId, HandlerTransition>,
	provided: Set<TransitionId>,
): void {
	if (provided.has(handler.id)) {
		throw new Error(`duplicate execution for handler ${handler.id}`);
	}
	provided.add(handler.id);
	const expected = declared.get(handler.id);
	if (expected === undefined) {
		throw new Error(`execution for ${handler.id} has no matching handler in net.handlers`);
	}
	if (expected !== handler) {
		throw new Error(`execution for ${handler.id} does not match the handler transition declared in net.handlers`);
	}
}

function checkCeiling(ceiling: number): void {
	if (!Number.isSafeInteger(ceiling) || ceiling < 0) {
		throw new RangeError("the start ceiling must be a nonnegative safe integer");
	}
}
