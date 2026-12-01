import { elementText } from "@petrus/net-play";
import type { BindingElement } from "@petrus/petri-net";

/**
 * One line for each binding element, in firing order: `label: [transition] variable = token, ...`. An empty path
 * is one line that names the initial marking.
 */
export function pathLines(label: string, path: readonly BindingElement[]): readonly string[] {
	if (path.length === 0) {
		return [`${label}: nothing; the initial marking`];
	}
	return path.map((element) => `${label}: ${elementText(element)}`);
}
