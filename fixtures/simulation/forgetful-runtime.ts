// Planted defect: deliver/deliverInTx acknowledges events without writing the net instance or scheduling selection.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { createRuntime } from "../../packages/runtime/src/index.ts";

export function createForgetfulRuntime(options: RuntimeOptions): Runtime {
	const runtime = createRuntime(options);
	return {
		...runtime,
		instance: (host, conversationId) => ({
			...runtime.instance(host, conversationId),
			deliver: () => Promise.resolve({ at: options.clock.now(), firings: [] }),
			deliverInTx: () => Promise.resolve({ at: options.clock.now(), firings: [] }),
		}),
	};
}
