// Planted defect: coordinator settlement retries a broken stored instance forever.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";

export function createRetryEveryThrowRuntime(options: RuntimeOptions): Runtime {
	const { runtime, coordination } = nativeFixture(options);
	const broken: typeof coordination.task = {
		definition: {
			...coordination.task.definition,
			phases: {
				...coordination.task.definition.phases,
				settle: async (running, taskRuntime, context) => {
					try {
						await coordination.task.definition.phases.settle(running, taskRuntime, context);
					} catch (error) {
						taskRuntime.report(error);
						await taskRuntime.sleepUntil(taskRuntime.now() + 10, running.state.checkpoint, context);
					}
				},
			},
		},
	};
	return replaceTask(runtime, coordination.task.definition.name, broken);
}
