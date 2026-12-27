import type { Clock } from "@petrus/runtime";
import type { Recording } from "@petrus/net-view-model";
import { diningPhilosophers, initialMarking } from "./dining-philosophers.ts";
import { recordRun } from "./record-run.ts";

/** Records five philosophers, with one meal for each philosopher. */
export function recordDiningPhilosophers(clock: Clock): Promise<Recording> {
	const { net, executions } = diningPhilosophers(5, { eat: () => Promise.resolve() });
	return recordRun("Dining philosophers", net, executions, initialMarking(5, ["p0", "p1", "p2", "p3", "p4"]), clock);
}
