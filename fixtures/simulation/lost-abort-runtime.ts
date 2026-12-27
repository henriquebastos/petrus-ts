// Planted defect: coordinator abort drops the worker's authored abort result.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";

export function createLostAbortRuntime(options: RuntimeOptions): Runtime {
	const { runtime, coordination } = nativeFixture(options);
	const broken: typeof coordination.task = {
		definition: {
			...coordination.task.definition,
			abort: (_running, taskRuntime, context) =>
				taskRuntime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		},
	};
	return replaceTask(runtime, coordination.task.definition.name, broken);
}
