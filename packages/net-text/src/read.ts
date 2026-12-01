import type { Result } from "@petrus/petri-net";
import { err } from "@petrus/petri-net";
import type { Diagnostic } from "./diagnostic.ts";
import type { LoweredNet } from "./lower.ts";
import { lowerNet } from "./lower.ts";
import { parseNet } from "./parse.ts";

/**
 * Parses a net file and builds its net. When a line does not parse, it returns only the syntax errors: the net
 * without that line would give errors that are not in the text, such as a place that the line declared.
 */
export function readNet(source: string): Result<LoweredNet, readonly Diagnostic[]> {
	const { document, diagnostics } = parseNet(source);
	return diagnostics.length > 0 ? err(diagnostics) : lowerNet(document);
}
