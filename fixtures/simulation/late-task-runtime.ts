// Planted defect: reservation and coordinator creation land in separate commits; a crash between them strands work.
import type { ExecutionInput, Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { raiseStartLimitInTx } from "../../packages/runtime/src/net-instance-commit.ts";
import { netInstanceRecord } from "../../packages/runtime/src/net-instance-record.ts";
import { createScheduler } from "../../packages/runtime/src/scheduling.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";

export function createLateTaskRuntime(options: RuntimeOptions): Runtime {
	const { runtime, parts, coordination, scheduler } = nativeFixture(options);
	const broken: typeof scheduler.task = {
		definition: {
			...scheduler.task.definition,
			phases: {
				select: async (running, taskRuntime, context) => {
					const deferred: ExecutionInput[] = [];
					const reserving = createScheduler(parts, (_tx, _cid, input) => {
						deferred.push(input);
						// The scheduler ID stands in until the next commit creates the coordinator.
						return Promise.resolve(running.id);
					});
					await reserving.task.definition.phases.select(running, taskRuntime, context);
					if (deferred.length === 0) return;
					await taskRuntime.commit(async (tx) => {
						const draft = await tx.doc(netInstanceRecord, taskRuntime.conversationId);
						// Give this commit its own change instead of replaying the reservation.
						if (draft.budget === null || draft.budget.ceiling === Number.MAX_SAFE_INTEGER) {
							throw new Error("the late coordinator fixture needs one spare start credit");
						}
						await raiseStartLimitInTx(
							tx,
							taskRuntime.conversationId,
							parts,
							draft.budget.ceiling + 1,
							taskRuntime.now(),
							scheduler.requestSelection,
							scheduler.assertConsistentInTx,
						);
						for (const input of deferred) {
							const firing = draft.activeFirings[input.id];
							if (firing === undefined) throw new Error(`missing reservation ${input.id}`);
							firing.coordinatorTaskId = await coordination.startCoordinator(tx, taskRuntime.conversationId, input);
						}
						return undefined;
					}, context);
				},
			},
		},
	};
	return replaceTask(runtime, scheduler.task.definition.name, broken);
}
