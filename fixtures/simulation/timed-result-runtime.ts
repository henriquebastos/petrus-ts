// Planted defect: settlement records a completion under a time-based firing id rather than the reserved firing id.
import type { HandlerResult, Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { completeFiringInTx } from "../../packages/runtime/src/net-instance-commit.ts";
import { netInstanceRecord } from "../../packages/runtime/src/net-instance-record.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";

export function createTimedResultRuntime(options: RuntimeOptions): Runtime {
	const { runtime, parts, coordination, scheduler } = nativeFixture(options);
	const broken: typeof coordination.task = {
		definition: {
			...coordination.task.definition,
			phases: {
				...coordination.task.definition.phases,
				settle: (running, taskRuntime, context) =>
					taskRuntime.commit(async (tx) => {
						const worker = await tx.task(running.state.checkpoint.worker);
						if (worker?.state.status === "terminal" && "result" in worker.state.outcome) {
							const result = worker.state.outcome.result as HandlerResult;
							const at = taskRuntime.now();
							await completeFiringInTx(
								tx,
								taskRuntime.conversationId,
								parts,
								running.input.id,
								result,
								at,
								scheduler.requestSelection,
							);
							const draft = await tx.doc(netInstanceRecord, taskRuntime.conversationId);
							if (draft.lastChange?.completed[0] !== undefined) {
								draft.lastChange.completed[0].id = `${running.input.id}@${String(at)}`;
							}
						}
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, context),
			},
		},
	};
	return replaceTask(runtime, coordination.task.definition.name, broken);
}
