import type { Binding, Result, Token } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import type { CelExpression } from "./cel.ts";
import { compileCel } from "./cel.ts";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type { Expression } from "./document.ts";
import { tokenText } from "./token-text.ts";

/**
 * The values each variable of a transition can take: the values of its colour set. An unknown colour set has an
 * error of its own and no values, so the expressions that read it have no binding to check.
 */
export type VariableValues = ReadonlyMap<string, readonly Token[]>;

/** Why a result is wrong where the expression is, or `undefined` when it is right. */
export type ResultCheck = (token: Token) => string | undefined;

/** An expression as a function of the binding, which throws only for a binding outside the colour sets. */
export type LoweredExpression = (binding: Binding) => Token;

/** A lowered expression and the variables it reads. */
export type Lowered = { readonly evaluate: LoweredExpression; readonly variables: readonly string[] };

/** The bindings for which an output or inhibitor arc runs: those of a true guard. */
export type Condition = { readonly variables: readonly string[]; readonly holds: (binding: Binding) => boolean };

/** The condition of a transition without a guard. */
export const always: Condition = { variables: [], holds: () => true };

/**
 * Lowering evaluates an expression for each binding of the variables it reads, so a net that lowers never fails at
 * run time. More bindings than this are an error, not a check that is left out.
 */
export const maxBindings = 10_000;

/**
 * Compiles an expression of a transition and evaluates it for each binding of the variables it reads, where the
 * condition holds. Every result must pass `check`. The first problem is one error at the expression: PT210 for an
 * expression that is not valid, PT211 for a binding that fails or gives a wrong result, PT212 for too many bindings.
 */
export function lowerExpression(
	expression: Expression,
	variables: VariableValues,
	check: ResultCheck,
	condition: Condition = always,
): Result<Lowered, Diagnostic> {
	const compiled = compileCel(expression.source, [...variables.keys()]);
	if (!compiled.ok) {
		const { message, start, end } = compiled.error;
		return err(error("PT210", `the expression is not valid: ${message}`, inside(expression.span, start, end)));
	}
	const names = [...new Set([...compiled.value.variables, ...condition.variables])];
	const problem = firstProblem(compiled.value, bindingsOf(names, variables), check, condition);
	return problem === undefined
		? ok({ evaluate: evaluator(expression, compiled.value), variables: compiled.value.variables })
		: err(error(problem.code, problem.message, expression.span));
}

/** The span of the text from `start` to `end` of the expression, after its opening backtick. */
function inside(span: Span, start: number, end: number): Span {
	return {
		start: span.start + 1 + start,
		end: span.start + 1 + end,
		line: span.line,
		column: span.column + 1 + start,
	};
}

type Problem = { readonly code: string; readonly message: string };

/** Each binding of the variables, or the count of them when it is above `maxBindings`. */
function bindingsOf(names: readonly string[], variables: VariableValues): readonly Binding[] | number {
	const domains = names.map((name) => [name, variables.get(name) ?? []] as const);
	if (domains.some(([, values]) => values.length === 0)) {
		return [];
	}
	const count = domains.reduce((product, [, values]) => product * values.length, 1);
	return count > maxBindings ? count : product(domains);
}

function product(domains: readonly (readonly [string, readonly Token[]])[]): readonly Binding[] {
	return domains.reduce<readonly Binding[]>(
		(bindings, [name, values]) =>
			bindings.flatMap((binding) => values.map((value) => ({ ...binding, [name]: value }))),
		[{}],
	);
}

function firstProblem(
	expression: CelExpression,
	bindings: readonly Binding[] | number,
	check: ResultCheck,
	condition: Condition,
): Problem | undefined {
	if (typeof bindings === "number") {
		return {
			code: "PT212",
			message: `the expression reads ${String(bindings)} bindings, more than the ${String(maxBindings)} that lowering checks`,
		};
	}
	return bindings
		.filter(condition.holds)
		.map((binding) => problemFor(expression, binding, check))
		.find((found) => found !== undefined);
}

function problemFor(expression: CelExpression, binding: Binding, check: ResultCheck): Problem | undefined {
	const value = expression.evaluate(binding);
	if (!value.ok) {
		return { code: "PT211", message: `the expression fails${bindingText(binding)}: ${value.error}` };
	}
	const wrong = check(value.value);
	return wrong === undefined
		? undefined
		: { code: "PT211", message: `the expression gives ${tokenText(value.value)}${bindingText(binding)}; ${wrong}` };
}

/** ` for x = "a", y = 1`, or nothing for an expression that reads no variable. */
function bindingText(binding: Binding): string {
	const values = Object.entries(binding).map(([name, token]) => `${name} = ${tokenText(token)}`);
	return values.length === 0 ? "" : ` for ${values.join(", ")}`;
}

function evaluator(expression: Expression, compiled: CelExpression): LoweredExpression {
	return (binding) => {
		const value = compiled.evaluate(binding);
		if (!value.ok) {
			throw new Error(`the expression \`${expression.source}\` fails${bindingText(binding)}: ${value.error}`);
		}
		return value.value;
	};
}
