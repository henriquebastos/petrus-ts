import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openDemoStorage } from "@petrus/example-pr-review/demo-storage";
import { definitionOrder } from "@petrus/petri-net";
import type { Marking, Net } from "@petrus/petri-net";
import type { Clock, Execution } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import type { Recording } from "@petrus/net-view-model";

/** Runs a classical net on Durable and checks replay against the committed state. */
export async function recordRun(
	title: string,
	base: Net,
	executions: readonly Execution[],
	marking: Marking,
	clock: Clock,
): Promise<Recording> {
	const runtime = createRuntime({
		name: "viewer-demo",
		nonce: randomUUID(),
		net: base,
		executions,
		policy: definitionOrder,
		clock,
		startLimit: 10_000,
	});
	const session = await openDemoStorage(runtime, { now: clock.now });
	try {
		await session.instance.initialize(marking, BACKGROUND_CONTEXT);
		session.harness.resume();
		await session.harness.waitForIdle(BACKGROUND_CONTEXT);
		return await session.recording(title, "Generated from the local Petrus TS source");
	} finally {
		await session.close();
	}
}
