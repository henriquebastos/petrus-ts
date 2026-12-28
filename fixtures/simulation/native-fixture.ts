import type { Transition, TransitionId } from "../../packages/petri-net/src/index.ts";
import { isHandlerTransition, isSourceTransition } from "../../packages/petri-net/src/index.ts";
import type { Execution, ExecutionInput, HandlerResult, Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { createRuntime } from "../../packages/runtime/src/index.ts";
import { authoredTestIds } from "../../packages/runtime/src/runtime.ts";
import type { Coordination } from "../../packages/runtime/src/coordination.ts";
import { createCoordination } from "../../packages/runtime/src/coordination.ts";
import { defaultExecution } from "../../packages/runtime/src/execution.ts";
import { createNetInstanceCache } from "../../packages/runtime/src/net-instance-cache.ts";
import type { NetInstanceParts } from "../../packages/runtime/src/net-instance-commit.ts";
import type { Scheduler } from "../../packages/runtime/src/scheduling.ts";
import { createScheduler } from "../../packages/runtime/src/scheduling.ts";

export function nativeFixture(options: RuntimeOptions): {
	readonly runtime: Runtime;
	readonly parts: NetInstanceParts;
	readonly coordination: Coordination;
	readonly scheduler: Scheduler;
} {
	const runtime = createRuntime(options);
	const transitionsById = new Map<TransitionId, Transition>(
		runtime.net.transitions.map((transition) => [transition.id, transition]),
	);
	const supplied = new Map((options.executions ?? []).map((registered) => [registered.transition.id, registered]));
	const executions: Execution[] = runtime.net.transitions.flatMap((transition) => {
		if (isSourceTransition(transition)) return [];
		const provided = supplied.get(transition.id);
		if (provided !== undefined) return [provided];
		return isHandlerTransition(transition) ? [] : [defaultExecution(options.name, transition)];
	});
	const parts: NetInstanceParts = {
		name: options.name,
		graphVersion: options.graphVersion ?? options.name,
		startLimit: options.startLimit,
		net: runtime.net,
		transitionsById,
		testIds: authoredTestIds(runtime.net),
		policy: options.policy,
		cache: createNetInstanceCache(`${options.nonce}:fixture`),
	};
	const coordination = createCoordination(parts, executions, (tx, cid) => scheduler.requestSelection(tx, cid));
	const scheduler = createScheduler(parts, coordination.startCoordinator);
	return { runtime, parts, coordination, scheduler };
}

export function replaceTask(runtime: Runtime, targetName: string, replacement: NonNullable<Runtime["extension"]["tasks"]>[number]): Runtime {
	return {
		...runtime,
		extension: {
			...runtime.extension,
			tasks: (runtime.extension.tasks ?? []).map((task) =>
				task.definition.name === targetName ? replacement : task,
			),
		},
	};
}

// These fixtures mutate the known native test tasks, not serialized input or a second execution engine.
declare const createTask: Parameters<Execution["launch"]>[0]["createTask"];
type Checkpoint = { readonly phase: string; readonly result?: HandlerResult };
export type Worker = Parameters<typeof createTask<ExecutionInput, Checkpoint, HandlerResult, object>>[0];

export function changeWorkers(options: RuntimeOptions, change: (task: Worker) => Worker): Runtime {
	const runtime = createRuntime(options);
	const names = new Set(
		(options.executions ?? []).flatMap(({ extension }) => (extension.tasks ?? []).map(({ definition }) => definition.name)),
	);
	return {
		...runtime,
		extension: {
			...runtime.extension,
			tasks: (runtime.extension.tasks ?? []).map((task) => (names.has(task.definition.name) ? change(task as Worker) : task)),
		},
	};
}
