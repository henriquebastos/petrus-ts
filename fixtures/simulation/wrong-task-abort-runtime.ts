// Planted defect: abort targets the first live coordinator instead of the named firing's coordinator.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { createRuntime } from "../../packages/runtime/src/index.ts";

export function createWrongTaskAbortRuntime(options: RuntimeOptions): Runtime {
	const runtime = createRuntime(options);
	const coordinatorKind = `petrus.coordinator.scheduled-v1:${options.name}`;
	return {
		net: runtime.net,
		extension: runtime.extension,
		instance: (host, conversationId) => {
			const instance = runtime.instance(host, conversationId);
			return {
				...instance,
				abort: async (firingId, context) => {
					if (!(await instance.inFlight(context)).some((operation) => operation.id === firingId)) {
						return instance.abort(firingId, context);
					}
					const first = await host.commit(async (tx) => {
						const page = await tx.scanTasks({ conversationId, kind: coordinatorKind }, 10);
						return page.items.find((task) => task.state.status !== "terminal");
					}, context);
					return first === undefined ? instance.abort(firingId, context) : host.abortTask(first.id, context);
				},
			};
		},
	};
}
