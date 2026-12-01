import { readFileSync } from "node:fs";

/** The text of a file, or `undefined` when it cannot be read: the reader that the net commands get. */
export function readText(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}
