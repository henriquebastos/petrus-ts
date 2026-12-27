// Planted defect: wipes the host's delivery receipt inside the transaction, so a crash after acceptance causes the
// retried single batch to be delivered a second time.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { createRuntime } from "../../packages/runtime/src/index.ts";
import { testReceiptsDoc } from "../../packages/runtime/test/disk.ts";

export function createIdBlindRuntime(options: RuntimeOptions): Runtime {
	const runtime = createRuntime(options);
	return {
		...runtime,
		instance: (host, conversationId) => {
			const real = runtime.instance(host, conversationId);
			return {
				...real,
				deliverInTx: async (tx, events, at) => {
					const receipts = await tx.doc(testReceiptsDoc, conversationId);
					receipts.receipts = {};
					return real.deliverInTx(tx, events, at);
				},
			};
		},
	};
}
