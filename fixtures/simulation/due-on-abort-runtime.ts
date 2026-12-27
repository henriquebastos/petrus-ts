// Planted defect: abort settles the sleeping checkpoint's result instead of the authored abort result.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { completeFiringInTx } from "../../packages/runtime/src/net-instance-commit.ts";
import { changeWorkers, nativeFixture } from "./native-fixture.ts";

export function createDueOnAbortRuntime(options: RuntimeOptions): Runtime {
	const { parts, scheduler } = nativeFixture(options);
	return changeWorkers(options, (task) => ({
		definition: {
			...task.definition,
			abort: (running, taskRuntime, context) => {
				const result = running.state.checkpoint.result;
				if (running.state.checkpoint.phase !== "due" || result === undefined) {
					return task.definition.abort(running, taskRuntime, context);
				}
				return task.definition.abort(
					running,
					{
						...taskRuntime,
						commit: (change, callContext) =>
							taskRuntime.commit(async (tx, hooks) => {
								const state = await change(tx, hooks);
								await completeFiringInTx(
									tx,
									taskRuntime.conversationId,
									parts,
									running.input.id,
									result,
									taskRuntime.now(),
									scheduler.requestSelection,
								);
								return state;
							}, callContext),
					},
					context,
				);
			},
		},
	}));
}
