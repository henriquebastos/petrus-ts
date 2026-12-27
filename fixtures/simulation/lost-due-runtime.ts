// Planted defect: the coordinator discards the terminal worker result after its native sleep.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";

export function createLostDueRuntime(options: RuntimeOptions): Runtime {
	const { runtime, coordination } = nativeFixture(options);
	const broken: typeof coordination.task = {
		definition: {
			...coordination.task.definition,
			phases: {
				...coordination.task.definition.phases,
				settle: (_running, taskRuntime, context) =>
					taskRuntime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
			},
		},
	};
	return replaceTask(runtime, coordination.task.definition.name, broken);
}
