import type { BoundaryStep } from "@petrus/net-analysis";
import { playStepText } from "@petrus/net-play";

/**
 * One line for each boundary step, in firing order: `label: fire [t] ...`, `label: reserve [h] ...`, or
 * `label: complete [h] v ...`. An empty path is one line that names the initial marking.
 */
export function pathLines(label: string, path: readonly BoundaryStep[]): readonly string[] {
	if (path.length === 0) {
		return [`${label}: nothing; the initial marking`];
	}
	return path.map((step) => `${label}: ${playStepText(step)}`);
}
