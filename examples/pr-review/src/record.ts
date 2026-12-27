import type { Recording } from "@petrus/net-view-model";
import { openDemo } from "./run.ts";
import type { Reviewer } from "./run.ts";
import { scriptedReview, snapshots } from "./snapshots.ts";

export const scenarios = {
	"skip-b": "PR review · skip B while A runs",
	"arrival-first": "PR review · C arrives before A settles",
	"selection-first": "PR review · B selected before C arrives",
};

/** Records actual native tasks under both committed orders of the selection race. */
export async function recordReview(
	scenario: keyof typeof scenarios,
	reviewer: { readonly run: Reviewer; readonly source: string } = {
		run: scriptedReview,
		source: "Deterministic scripted reviewer; real Petrus runtime and Durable tasks; no LLM calls",
	},
): Promise<Recording> {
	const [a, b, c] = snapshots;
	const demo = await openDemo(reviewer.run);
	try {
		await demo.admit(a);
		await demo.runReady();
		await demo.admit(b);
		await demo.runReady();
		if (scenario === "selection-first") {
			demo.moveTo(10);
			await demo.runReady();
		}
		if (scenario === "arrival-first") demo.moveTo(10);
		await demo.admit(c);
		await demo.runReady();
		for (const time of [10, 20, 30]) {
			demo.moveTo(time);
			await demo.runReady();
		}
		return await demo.recording(scenarios[scenario], reviewer.source);
	} finally {
		await demo.close();
	}
}
