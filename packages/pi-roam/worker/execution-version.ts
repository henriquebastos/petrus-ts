import { compile, str } from "@earendil-works/pi-schema";

/** Bump this version when the plugin can no longer run a stored workflow safely. */
export const EXECUTION_VERSION = 1;

const key = compile(str({ pattern: "^v[1-9][0-9]{0,15}-[0-9a-f]{64}$" }));

/** Read the version without opening the captured bundle. */
export function executionVersion(definition: string): number | undefined {
	if (!key.check(definition)) return undefined;
	const version = Number(definition.slice(1, definition.indexOf("-")));
	return Number.isSafeInteger(version) ? version : undefined;
}

/** A damaged key cannot establish which workers own the run. */
export function storedVersion(definition: string): number {
	const version = executionVersion(definition);
	if (version === undefined) throw new Error("Damaged workflow definition");
	return version;
}
