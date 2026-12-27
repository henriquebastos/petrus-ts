// Planted defect: admission writes source effects without requesting durable scheduling in the same commit.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { deliverInTx } from "../../packages/runtime/src/net-instance-commit.ts";
import { nativeFixture } from "./native-fixture.ts";

import type { RequestSelection } from "../../packages/runtime/src/net-instance-commit.ts";
import { schedulerDoc } from "../../packages/runtime/src/scheduling.ts";

// Keep a valid idle record but never create the scheduler task.
const noopSchedule: RequestSelection = async (tx, conversationId) => {
	const scheduler = await tx.doc(schedulerDoc, conversationId);
	scheduler.generation += 1;
	scheduler.retiredGeneration = scheduler.generation;
};

export function createSplitCommitRuntime(options: RuntimeOptions): Runtime {
	const { runtime, parts } = nativeFixture(options);
	return {
		...runtime,
		instance: (host, conversationId) => ({
			...runtime.instance(host, conversationId),
			deliver: (events, context) =>
				host.commit((tx) => deliverInTx(tx, conversationId, parts, events, options.clock.now(), noopSchedule), context),
			deliverInTx: (tx, events, at) =>
				deliverInTx(tx, conversationId, parts, events, at ?? options.clock.now(), noopSchedule),
		}),
	};
}
