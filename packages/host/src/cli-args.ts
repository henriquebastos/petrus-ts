/** Parsed flag and positional arguments for a single CLI invocation. */
export type ParsedCliArgs = {
	readonly command: string | undefined;
	readonly positionals: readonly string[];
	readonly flags: ReadonlyMap<string, string | true>;
};

const BOOLEAN_FLAGS = new Set(["once", "all", "help", "h", "json", "start"]);

/** Parses `argv` (excluding node and script path) into subcommand, positionals, and flags. */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	const [command, ...rest] = argv;
	const positionals: string[] = [];
	const flags = new Map<string, string | true>();
	let index = 0;
	while (index < rest.length) {
		const token = rest[index] ?? "";
		index = consumeArgToken(token, rest, index, positionals, flags);
	}
	return { command, positionals, flags };
}

function consumeArgToken(
	token: string,
	rest: readonly string[],
	index: number,
	positionals: string[],
	flags: Map<string, string | true>,
): number {
	if (!token.startsWith("-") || token === "-") {
		positionals.push(token);
		return index + 1;
	}
	const stripped = token.startsWith("--") ? token.slice(2) : token.slice(1);
	const eqIndex = stripped.indexOf("=");
	if (eqIndex !== -1) {
		flags.set(stripped.slice(0, eqIndex), stripped.slice(eqIndex + 1));
		return index + 1;
	}
	return consumeBareFlag(stripped, rest, index, flags);
}

function consumeBareFlag(
	name: string,
	rest: readonly string[],
	index: number,
	flags: Map<string, string | true>,
): number {
	const next = rest[index + 1];
	if (BOOLEAN_FLAGS.has(name) || isMissingOrFlagToken(next)) {
		flags.set(name, true);
		return index + 1;
	}
	flags.set(name, next ?? "");
	return index + 2;
}

function isMissingOrFlagToken(token: string | undefined): boolean {
	if (token === undefined) {
		return true;
	}
	// Preserve negative numeric arguments (e.g. `--port -1`) as flag values so validation rejects them cleanly.
	return token.startsWith("-") && !/^-\d/.test(token);
}

/** Reads an optional string flag value from `flags`, throwing when passed without a value. */
export function stringFlag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
	const value = flags.get(name);
	if (value === true) {
		throw new Error(`flag --${name} requires a value`);
	}
	return value;
}

/** Reads an optional integer flag value from `flags`, throwing when the flag is not a valid integer. */
export function intFlag(flags: ReadonlyMap<string, string | true>, name: string): number | undefined {
	const value = flags.get(name);
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "string" || !/^\d+$/.test(value)) {
		throw new Error(`flag --${name} must be a nonnegative integer, got "${String(value)}"`);
	}
	return Number(value);
}

/** Reads an optional TCP port flag (`0..65535`), throwing when invalid or out of range. */
export function portFlag(flags: ReadonlyMap<string, string | true>, name: string): number | undefined {
	const value = intFlag(flags, name);
	if (value !== undefined && value > 65_535) {
		throw new Error(`flag --${name} must be between 0 and 65535, got ${String(value)}`);
	}
	return value;
}

/** Returns whether a boolean flag is set to `true`. */
export function boolFlag(flags: ReadonlyMap<string, string | true>, name: string): boolean {
	return flags.get(name) === true;
}
