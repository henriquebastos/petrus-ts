// Planted defect: deliver snapshots the net instance outside its commit, then overwrites the draft's marking inside
// the commit, so concurrent deliveries drop earlier arrivals.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { deliverInTx } from "../../packages/runtime/src/net-instance-commit.ts";
import { netInstanceRecord } from "../../packages/runtime/src/net-instance-record.ts";
import { nativeFixture } from "./native-fixture.ts";

export function createStaleReadRuntime(options: RuntimeOptions): Runtime {
	const { runtime, parts, scheduler } = nativeFixture(options);
	return {
		...runtime,
		instance: (host, conversationId) => ({
			...runtime.instance(host, conversationId),
			deliver: async (events, context) => {
				const stale = await host.snapshot(netInstanceRecord, conversationId, context);
				return host.commit(async (tx) => {
					const draft = await tx.doc(netInstanceRecord, conversationId);
					draft.marking = stale === undefined ? {} : structuredClone(stale.marking);
					draft.stamp = "";
					return deliverInTx(tx, conversationId, parts, events, options.clock.now(), scheduler.requestSelection);
				}, context);
			},
		}),
	};
}
