// Planted defect: invoke the native worker during reservation before the reservation commit can land.
import type { Runtime, RuntimeOptions } from "../../packages/runtime/src/index.ts";
import { createScheduler } from "../../packages/runtime/src/scheduling.ts";
import { nativeFixture, replaceTask } from "./native-fixture.ts";
import type { Worker } from "./native-fixture.ts";

export function createEarlyStartRuntime(options: RuntimeOptions): Runtime {
	const { runtime, parts, coordination, scheduler } = nativeFixture(options);
	const broken: typeof scheduler.task = {
		definition: {
			...scheduler.task.definition,
			phases: {
				select: (running, taskRuntime, context) => {
					const early = createScheduler(parts, async (tx, cid, input) => {
						const registered = options.executions?.find(({ transition }) => transition.id === input.transition);
						const worker = registered?.extension.tasks?.[0] as Worker | undefined;
						const run = worker?.definition.phases.run;
						if (run !== undefined) {
							const fakeRunning = { input } as Parameters<typeof run>[0];
							const earlyRuntime = {
								now: options.clock.now,
								signal: new AbortController().signal,
								commit: () => Promise.resolve(),
								sleepUntil: () => Promise.resolve(),
							} as unknown as Parameters<typeof run>[1];
							await run(fakeRunning, earlyRuntime, context);
						}
						return coordination.startCoordinator(tx, cid, input);
					});
					return early.task.definition.phases.select(running, taskRuntime, context);
				},
			},
		},
	};
	return replaceTask(runtime, scheduler.task.definition.name, broken);
}
