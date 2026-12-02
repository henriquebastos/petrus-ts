import type { ColourSet, Token } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { Diagnostic } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type { Name, RecordField, Statement } from "./document.ts";
import { maxBindings } from "./expressions.ts";
import { tokenText } from "./token-text.ts";

/** Jensen's colour set UNIT, with one value, `()`. A place that no `place` line declares has this colour set. */
export const unit: ColourSet = { name: "UNIT", contains: (token) => token === null };

/**
 * The colour set of a place whose `place` line names an unknown colour set, or of a record with an error. That line
 * has an error already, so the checks that compare colour sets accept this one: an agent sees one error, at the line
 * to fix. It has no values, so no expression is checked for it.
 */
// Stryker disable next-line StringLiteral: a net with this colour set has an error, so no net or message shows the name
export const unknownColour: ColourSet = { name: "unknown", contains: () => true };

/**
 * The largest record colour set. Lowering checks each expression for each binding, at most `maxBindings` of them,
 * so a larger set could never be checked.
 */
const maxValues = maxBindings;

/** Why a token is not in a colour set, beyond "it is not in C": the field that is wrong. */
type Reason = (token: Token) => string | undefined;

/** The colour sets of a file: by name, the values of each, and the reason of each record colour set. */
export type ColourSets = {
	readonly byName: ReadonlyMap<string, ColourSet>;
	readonly values: ReadonlyMap<ColourSet, readonly Token[]>;
	readonly reasons: ReadonlyMap<ColourSet, Reason>;
};

type ColourStatement = Extract<Statement, { kind: "colour" | "record" }>;

type Declaring = {
	readonly problems: Diagnostic[];
	readonly byName: Map<string, ColourSet>;
	readonly values: Map<ColourSet, readonly Token[]>;
	readonly reasons: Map<ColourSet, Reason>;
};

/**
 * Builds a colour set object for each declaration, in source order, so a field of a record names a colour set of an
 * earlier line. A record colour set holds the objects with exactly its fields, each value in the set of its field:
 * Jensen's product of the field sets.
 */
export function declareColourSets(statements: readonly ColourStatement[], problems: Diagnostic[]): ColourSets {
	const declaring: Declaring = {
		problems,
		byName: new Map([[unit.name, unit]]),
		values: new Map([[unit, [null]]]),
		reasons: new Map(),
	};
	for (const statement of statements) {
		declare(declaring, statement);
	}
	return declaring;
}

function declare(declaring: Declaring, statement: ColourStatement): void {
	const { name } = statement;
	if (declaring.byName.has(name.text)) {
		const twice = name.text === unit.name ? "is built in" : "is declared twice";
		declaring.problems.push(error("PT201", `colour set ${name.text} ${twice}`, name.span));
	}
	const colourSet =
		statement.kind === "colour" ? enumeration(declaring, name, statement.values) : record(declaring, statement);
	declaring.byName.set(name.text, colourSet);
}

function enumeration(declaring: Declaring, name: Name, literals: readonly { readonly token: Token }[]): ColourSet {
	const values = literals.map(({ token }) => token);
	const keys = new Set(values.map(tokenKey));
	const colourSet: ColourSet = { name: name.text, contains: (token) => keys.has(tokenKey(token)) };
	declaring.values.set(colourSet, values);
	return colourSet;
}

type Field = { readonly name: string; readonly colourSet: ColourSet; readonly values: readonly Token[] };

function record(declaring: Declaring, { name, fields }: Extract<ColourStatement, { kind: "record" }>): ColourSet {
	const known = fields.map((field) => knownField(declaring, field, name));
	const resolved = known.flatMap((field) => (field === undefined ? [] : [field]));
	if (resolved.length < known.length || !isSmall(declaring, name, resolved)) {
		return unknownColour;
	}
	const reason = recordReason(name.text, resolved, declaring.reasons);
	const colourSet: ColourSet = { name: name.text, contains: (token) => reason(token) === undefined };
	declaring.values.set(colourSet, product(resolved));
	declaring.reasons.set(colourSet, reason);
	return colourSet;
}

function knownField(declaring: Declaring, field: RecordField, record: Name): Field | undefined {
	const colourSet = declaring.byName.get(field.colour.text);
	if (colourSet === undefined) {
		const message = `colour set ${field.colour.text} is not declared before record ${record.text}`;
		declaring.problems.push(error("PT202", message, field.colour.span));
	}
	const values = colourSet === undefined ? undefined : declaring.values.get(colourSet);
	return colourSet === undefined || values === undefined ? undefined : { name: field.name.text, colourSet, values };
}

/** Whether the record has at most `maxValues` values. The count is exact, so a huge one is not `Infinity`. */
function isSmall(declaring: Declaring, name: Name, fields: readonly Field[]): boolean {
	const size = fields.reduce((count, { values }) => count * BigInt(values.length), 1n);
	if (size > BigInt(maxValues)) {
		const message = `colour set ${name.text} has ${String(size)} values, more than the ${String(maxValues)} that lowering can check; use smaller field sets`;
		declaring.problems.push(error("PT215", message, name.span));
	}
	return size <= BigInt(maxValues);
}

/** Each object with one value of each field, keys in the order of the fields. */
function product(fields: readonly Field[]): readonly Token[] {
	return fields
		.reduce<readonly (readonly [string, Token])[][]>(
			(objects, { name, values }) =>
				objects.flatMap((entries) => values.map((value) => [...entries, [name, value] as const])),
			[[]],
		)
		.map((entries) => Object.fromEntries(entries));
}

function recordReason(name: string, fields: readonly Field[], reasons: ReadonlyMap<ColourSet, Reason>): Reason {
	const names = new Set(fields.map((field) => field.name));
	return (token) => {
		if (!isObject(token)) {
			return `${name} holds objects with the fields ${fields.map((field) => field.name).join(", ")}`;
		}
		const extra = Object.keys(token).find((key) => !names.has(key));
		return extra === undefined
			? fieldReason(token, fields, reasons)
			: `${name} has no field ${JSON.stringify(extra)}`;
	};
}

function fieldReason(
	token: Readonly<Record<string, Token>>,
	fields: readonly Field[],
	reasons: ReadonlyMap<ColourSet, Reason>,
): string | undefined {
	return fields.map((field) => oneFieldReason(token, field, reasons)).find((reason) => reason !== undefined);
}

function oneFieldReason(
	token: Readonly<Record<string, Token>>,
	field: Field,
	reasons: ReadonlyMap<ColourSet, Reason>,
): string | undefined {
	const value = Object.hasOwn(token, field.name) ? token[field.name] : undefined;
	return value === undefined ? `field ${field.name} is missing` : valueReason(field, value, reasons);
}

function valueReason(
	{ name, colourSet }: Field,
	value: Token,
	reasons: ReadonlyMap<ColourSet, Reason>,
): string | undefined {
	const message = `field ${name} holds ${tokenText(value)}, which is not in ${colourSet.name}`;
	return colourSet.contains(value) ? undefined : withReason(message, reasons.get(colourSet)?.(value));
}

/** The message, and after a colon the reason, when there is one. */
export function withReason(message: string, reason: string | undefined): string {
	return reason === undefined ? message : `${message}: ${reason}`;
}

function isObject(token: Token): token is Readonly<Record<string, Token>> {
	return typeof token === "object" && token !== null && !Array.isArray(token);
}
