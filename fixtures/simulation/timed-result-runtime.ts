// Planted defect: settlement records a terminal completion under a time-based id rather than the operation's id.
import type { HandlerResult, Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { commitCompletionToNetInstance } from "../../packages/runtime/src/net-instance-commit.ts";
import { admitCompletion } from "../../packages/runtime/src/operations.ts";
import { nativeFixture } from "./native-fixture.ts";

export function createTimedResultRuntime(options: RuntimeOptions): Runtime {
	const { runtime, task, parts } = nativeFixture(options);
	const broken: typeof task = { definition: { ...task.definition, phases: { ...task.definition.phases,
		settle: (running, taskRuntime, context) => taskRuntime.commit(async (tx) => {
			const worker = await tx.task(running.state.checkpoint.worker);
			if (worker?.state.status === "terminal" && "result" in worker.state.outcome) {
				const result = worker.state.outcome.result as HandlerResult;
				const at = taskRuntime.now();
				await commitCompletionToNetInstance(tx, taskRuntime.conversationId, parts, (view) => {
					const admitted = admitCompletion(runtime.net, parts.handlers, view, running.input.id, result, at);
					return admitted.kind === "applied"
						? { ...admitted, completion: { ...admitted.completion, opId: `${running.input.id}@${String(at)}` } }
						: admitted;
				}, at);
			}
			return { status: "terminal", outcome: { status: "completed", result: null } };
		}, context),
	} } };
	return { ...runtime, extension: { ...runtime.extension, tasks: [broken, ...(runtime.extension.tasks ?? []).slice(1)] } };
}
