import type { Extension, Task, TaskId, Tx } from "@earendil-works/pi-durable";
import { defineExtension, defineTask } from "@earendil-works/pi-durable";
import type { Binding, PlainTransition, Transition, TransitionId } from "@petrus/petri-net";
import { DEFAULT_RESULT } from "@petrus/petri-net";
import type { HandlerResult } from "./handlers.ts";

/** The serializable firing passed to a native execution task. */
export type ExecutionInput = {
	readonly id: string;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly startedAt: number;
};

/** Registers and launches one consuming transition's native task without exposing its checkpoints or hooks. */
export type Execution = {
	readonly transition: Transition;
	readonly extension: Extension;
	readonly launch: (tx: Tx, input: ExecutionInput, owner: TaskId) => Promise<TaskId<HandlerResult>>;
};

/** Keeps the supplied task's phases, retries, results, and abort behavior under that task's control. */
export function execution<S extends { readonly phase: string }, H extends object>(
	transition: Transition,
	task: Task<ExecutionInput, S, HandlerResult, H>,
): Execution {
	return {
		transition,
		extension: defineExtension({ name: `petrus.execution:${task.definition.name}`, tasks: [task] }),
		launch: (tx, input, owner) => tx.createTask(task, input, { ownership: { kind: "task", taskId: owner } }),
	};
}

/**
 * Automatic worker for concise consuming transitions (ordinary routes and sinks) that do not register a custom
 * execution. Uses the same coordinator-plus-worker protocol as external handlers and completes with `DEFAULT_RESULT`.
 */
export function defaultExecution(runtimeName: string, transition: PlainTransition): Execution {
	const task = defineTask<ExecutionInput, { readonly phase: "complete" }, HandlerResult>({
		name: `petrus.route.scheduled-v1:${JSON.stringify([runtimeName, transition.id])}`,
		version: 1,
		initial: () => ({ phase: "complete" }),
		phases: {
			complete: (_running, runtime, context) =>
				runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: DEFAULT_RESULT } }),
					context,
				),
		},
		abort: (_running, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
	return execution(transition, task);
}
