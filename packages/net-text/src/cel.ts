import type { ASTNode, ParseResult } from "@marcbachmann/cel-js";
import { Environment, ParseError } from "@marcbachmann/cel-js";
import type { Binding, Result, Token } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";

/** A problem in the text of a CEL expression, at offsets within that text. */
export type CelProblem = { readonly message: string; readonly start: number; readonly end: number };

/**
 * A CEL expression of one transition. `variables` are the transition's variables that it reads. For a binding,
 * `evaluate` gives the token that the expression computes, or the message of its failure.
 */
export type CelExpression = {
	readonly variables: readonly string[];
	readonly evaluate: (binding: Binding) => Result<Token, string>;
};

/** The comprehension macros. A comprehension may hold one more, not two, so an expression stays cheap. */
const comprehensions = new Set(["all", "exists", "exists_one", "map", "filter"]);

/**
 * The functions an expression may call. The others are refused: `matches` can backtrack for a very long time,
 * the time zone functions read data of the host, and timestamps, durations and bytes are not JSON values.
 */
const allowed = new Set([
	...comprehensions,
	"has",
	"size",
	"contains",
	"startsWith",
	"endsWith",
	"int",
	"double",
	"string",
	"bool",
]);

const maxComprehensionDepth = 2;

/** Small limits: an expression of a net is one line. */
const limits = { maxAstNodes: 500, maxDepth: 32, maxListElements: 100, maxMapEntries: 100, maxCallArguments: 8 };

/**
 * Compiles a CEL expression that may read `variables`, which each hold a token. It refuses a syntax or type error,
 * an unknown variable, a function that is not allowed, and a comprehension inside a comprehension inside a third.
 */
export function compileCel(source: string, variables: readonly string[]): Result<CelExpression, CelProblem> {
	const environment = environmentOf(source, variables);
	if (!environment.ok) {
		return environment;
	}
	const parsed = parse(environment.value, source);
	if (!parsed.ok) {
		return parsed;
	}
	// A check that fails has an error, and one that passes has none.
	const { error } = parsed.value.check();
	if (error !== undefined) {
		return err(problemOf(error));
	}
	const refused = refusal(parsed.value.ast, 0);
	if (refused !== undefined) {
		return err(refused);
	}
	const used = new Set(identifiers(parsed.value.ast));
	return ok({
		variables: variables.filter((name) => used.has(name)),
		evaluate: (binding) => evaluate(parsed.value, binding),
	});
}

/**
 * An environment with each variable. CEL keeps some names for itself, such as `type`, `map` and `for`; a variable
 * with such a name is a problem of the whole expression, as the expression cannot read the transition's variables.
 */
function environmentOf(source: string, variables: readonly string[]): Result<Environment, CelProblem> {
	// A record token mixes types, as `{"id": o.id, "amount": 500}` does; with homogeneous literals, CEL refuses it.
	const environment = new Environment({ limits, homogeneousAggregateLiterals: false });
	for (const name of variables) {
		try {
			environment.registerVariable(name, "dyn");
		} catch {
			return err({
				message: `the transition has a variable ${name}, a name that CEL keeps for itself; rename the variable`,
				start: 0,
				end: source.length,
			});
		}
	}
	return ok(environment);
}

function parse(environment: Environment, source: string): Result<ParseResult, CelProblem> {
	try {
		return ok(environment.parse(source));
	} catch (thrown) {
		if (thrown instanceof ParseError) {
			return err(problemOf(thrown));
		}
		throw thrown;
	}
}

type CelError = { readonly message: string; readonly node?: { readonly start: number; readonly end: number } };

/** The first line of the message is the problem; cel-js adds the source and a caret below it. */
function problemOf({ message, node }: CelError): CelProblem {
	const range = node ?? { start: 0, end: 0 };
	return { message: firstLine(message), start: range.start, end: range.end };
}

function firstLine(text: string): string {
	return String(text.split("\n", 1));
}

/** A call is `call` with its arguments, or `rcall` with its receiver and arguments. */
type Call = { readonly node: ASTNode; readonly name: string; readonly receiver: ASTNode[]; readonly args: ASTNode[] };

function refusal(node: ASTNode, depth: number): CelProblem | undefined {
	if (node.op === "rcall") {
		return callRefusal({ node, name: node.args[0], receiver: [node.args[1]], args: node.args[2] }, depth);
	}
	return node.op === "call"
		? callRefusal({ node, name: node.args[0], receiver: [], args: node.args[1] }, depth)
		: firstRefusal(children(node), depth);
}

/** The receiver of a comprehension is at the depth of the call, so a chain of comprehensions is not nested. */
function callRefusal({ node, name, receiver, args }: Call, depth: number): CelProblem | undefined {
	if (!allowed.has(name)) {
		return { message: `${name} is not allowed in a net; use ${[...allowed].join(", ")}`, ...rangeOf(node) };
	}
	const inner = depth + (comprehensions.has(name) ? 1 : 0);
	return inner > maxComprehensionDepth
		? { message: "a comprehension holds at most one more comprehension", ...rangeOf(node) }
		: (firstRefusal(receiver, depth) ?? firstRefusal(args, inner));
}

function firstRefusal(nodes: readonly ASTNode[], depth: number): CelProblem | undefined {
	return nodes.map((child) => refusal(child, depth)).find((problem) => problem !== undefined);
}

function rangeOf(node: ASTNode): { readonly start: number; readonly end: number } {
	return { start: node.start, end: node.end };
}

function identifiers(node: ASTNode): readonly string[] {
	if (node.op === "id") return [node.args];
	if (node.op === "rcall" && comprehensions.has(node.args[0])) {
		// The iteration variable hides an outer name in the body, never in the receiver.
		const [, receiver, [local, ...body]] = node.args;
		const outer = body.flatMap(identifiers).filter((name) => name !== local?.args);
		return [...identifiers(receiver), ...outer];
	}
	return children(node).flatMap(identifiers);
}

function children(node: ASTNode): readonly ASTNode[] {
	const args: unknown = node.args;
	return (Array.isArray(args) ? args.flat(2) : [args]).filter(isNode);
}

function isNode(value: unknown): value is ASTNode {
	return typeof value === "object" && value !== null && "op" in value && "args" in value;
}

function evaluate(expression: ParseResult, binding: Binding): Result<Token, string> {
	const context = Object.fromEntries(Object.entries(binding).map(([name, token]) => [name, toCel(token)]));
	try {
		const value: unknown = expression(context);
		return fromCel(value);
	} catch (thrown) {
		return err(thrown instanceof Error ? firstLine(thrown.message) : String(thrown));
	}
}

/**
 * A token as a CEL value. JSON has one kind of number and CEL has two: a safe integer is a CEL `int`, any other
 * number a `double`. Object keys are sorted, so that equal tokens give equal results, as `tokenKey` sees them.
 */
export function toCel(token: Token): unknown {
	if (typeof token === "number") {
		return Number.isSafeInteger(token) ? BigInt(token) : token;
	}
	return typeof token === "object" && token !== null ? aggregateToCel(token) : token;
}

function aggregateToCel(token: readonly Token[] | Readonly<Record<string, Token>>): unknown {
	return isList(token) ? token.map(toCel) : objectToCel(token);
}

function isList(token: readonly Token[] | Readonly<Record<string, Token>>): token is readonly Token[] {
	return Array.isArray(token);
}

function objectToCel(token: Readonly<Record<string, Token>>): unknown {
	// Stryker disable next-line EqualityOperator: the keys of an object differ, so `<` and `<=` sort them alike
	const entries = Object.entries(token).toSorted(([one], [other]) => (one < other ? -1 : 1));
	return Object.fromEntries(entries.map(([key, value]) => [key, toCel(value)]));
}

/** A CEL value as a token, or why JSON cannot hold it: an integer outside the safe range, infinity, bytes, a time. */
export function fromCel(value: unknown): Result<Token, string> {
	if (typeof value === "bigint") {
		return isSafe(value) ? ok(Number(value)) : err(`the integer ${String(value)} is too large for a JSON number`);
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? ok(value) : err(`the number ${String(value)} is not a JSON number`);
	}
	return fromCelValue(value);
}

function fromCelValue(value: unknown): Result<Token, string> {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return ok(value);
	}
	if (Array.isArray(value)) {
		return allOf(value.map(fromCel), (tokens) => tokens);
	}
	return fromCelObject(value);
}

function fromCelObject(value: unknown): Result<Token, string> {
	if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
		const entries = Object.entries(value);
		return allOf(
			entries.map(([, entry]) => fromCel(entry)),
			(tokens) => Object.fromEntries(entries.map(([key], index) => [key, tokens[index] ?? null])),
		);
	}
	return err("the result is not JSON: CEL bytes, uint, timestamp and duration values have no JSON form");
}

function allOf(
	results: readonly Result<Token, string>[],
	make: (tokens: readonly Token[]) => Token,
): Result<Token, string> {
	const tokens: Token[] = [];
	for (const result of results) {
		if (!result.ok) {
			return result;
		}
		tokens.push(result.value);
	}
	return ok(make(tokens));
}

function isSafe(value: bigint): boolean {
	return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= -BigInt(Number.MAX_SAFE_INTEGER);
}
