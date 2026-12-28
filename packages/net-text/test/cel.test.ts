import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { Binding, Result, Token } from "@petrus/petri-net";
import { tokenKey } from "@petrus/petri-net";
import type { CelProblem } from "../src/cel.ts";
import { compileCel, fromCel, toCel } from "../src/cel.ts";
import { lowerExpression } from "../src/expressions.ts";

/** The value of `source` for the binding, as a token key, or the message of its failure. */
function run(source: string, binding: Binding): Result<string, string> {
	const compiled = compileCel(source, Object.keys(binding));
	if (!compiled.ok) {
		return { ok: false, error: compiled.error.message };
	}
	const value = compiled.value.evaluate(binding);
	return value.ok ? { ok: true, value: tokenKey(value.value) } : value;
}

function problem(source: string, variables: readonly string[]): CelProblem | undefined {
	const compiled = compileCel(source, variables);
	return compiled.ok ? undefined : compiled.error;
}

/** The same token with the keys of each object in another order. */
function reordered(token: Token, shift: number): Token {
	if (typeof token !== "object" || token === null) {
		return token;
	}
	if (isList(token)) {
		return token.map((item) => reordered(item, shift));
	}
	const keys = Object.keys(token);
	const turned = keys.map((_key, index) => keys[(index + shift) % keys.length] ?? "");
	return Object.fromEntries(turned.map((key) => [key, reordered(token[key] ?? null, shift + 1)]));
}

function isList(token: readonly Token[] | Readonly<Record<string, Token>>): token is readonly Token[] {
	return Array.isArray(token);
}

/** Any JSON value whose integers are safe. */
const tokenArbitrary: fc.Arbitrary<Token> = fc.letrec<{ token: Token }>((tie) => ({
	token: fc.oneof(
		{ depthSize: "small" },
		fc.constant(null),
		fc.boolean(),
		fc.maxSafeInteger(),
		fc.double({ noNaN: true, noDefaultInfinity: true }),
		fc.string(),
		fc.array(tie("token"), { maxLength: 3 }),
		fc.dictionary(fc.string(), tie("token"), { maxKeys: 3, noNullPrototype: true }),
	),
})).token;

describe("examples", () => {
	test("an empty domain prevents enumeration of the preceding domains", () => {
		let reads = 0;
		const numbers = Object.defineProperty([1], 0, {
			get: () => {
				reads += 1;
				return 1;
			},
		});
		const expression = { source: "x + y", span: { start: 0, end: 7, line: 1, column: 1 } };
		const variables = new Map([
			["x", numbers],
			["y", []],
		]);
		expect(lowerExpression(expression, variables, () => undefined).ok).toBe(true);
		expect(reads).toBe(0);
		variables.set("y", [2]);
		expect(lowerExpression(expression, variables, () => undefined).ok).toBe(true);
		expect(reads).toBeGreaterThan(0);
	});

	test("a safe integer is a CEL int and any other number a double, so int arithmetic needs an integer", () => {
		expect(run("a + 1", { a: 41 })).toStrictEqual({ ok: true, value: "42" });
		expect(run("a / 2", { a: 7 })).toStrictEqual({ ok: true, value: "3" });
		expect(run("a + 1.0", { a: 1.5 })).toStrictEqual({ ok: true, value: "2.5" });
		expect(run("a == 1", { a: 1.0 })).toStrictEqual({ ok: true, value: "true" });
		expect(run("a + 1", { a: 1.5 })).toStrictEqual({ ok: false, error: "no such overload: dyn<double> + int" });
		expect(run("a + 1", { a: 2 ** 60 })).toStrictEqual({ ok: false, error: "no such overload: dyn<double> + int" });
	});

	test("a result that JSON cannot hold is a failure: a large integer, infinity, bytes, a timestamp", () => {
		expect(run("a * a", { a: 2 ** 26 })).toStrictEqual({ ok: true, value: String(2 ** 52) });
		expect(run("a * a", { a: 2 ** 27 })).toStrictEqual({
			ok: false,
			error: "the integer 18014398509481984 is too large for a JSON number",
		});
		expect(run("-a * a", { a: 2 ** 27 })).toStrictEqual({
			ok: false,
			error: "the integer -18014398509481984 is too large for a JSON number",
		});
		expect(run("1.0 / double(a)", { a: 0 })).toStrictEqual({
			ok: false,
			error: "the number Infinity is not a JSON number",
		});
		expect(fromCel(new Uint8Array([1]))).toStrictEqual({
			ok: false,
			error: "the result is not JSON: CEL bytes, uint, timestamp and duration values have no JSON form",
		});
		expect(run("a / 0", { a: 1 })).toStrictEqual({ ok: false, error: "division by zero" });
		expect(run("[1.0 / double(a)]", { a: 0 })).toStrictEqual({
			ok: false,
			error: "the number Infinity is not a JSON number",
		});
		expect(run("{'k': [1.0, 1.0 / double(a)]}", { a: 0 })).toStrictEqual({
			ok: false,
			error: "the number Infinity is not a JSON number",
		});
	});

	test("an integer result is a token from -(2^53 - 1) to 2^53 - 1", () => {
		const safe = Number.MAX_SAFE_INTEGER;
		expect(run("a + 1", { a: safe - 1 })).toStrictEqual({ ok: true, value: String(safe) });
		expect(run("a - 1", { a: 1 - safe })).toStrictEqual({ ok: true, value: String(-safe) });
		expect(run("a + 1", { a: safe })).toStrictEqual({
			ok: false,
			error: "the integer 9007199254740992 is too large for a JSON number",
		});
		expect(run("a - 1", { a: -safe })).toStrictEqual({
			ok: false,
			error: "the integer -9007199254740992 is too large for a JSON number",
		});
	});

	test("an object goes into CEL with its keys sorted", () => {
		expect(run("a.map(k, k)", { a: { b: 1, a: 2 } })).toStrictEqual({ ok: true, value: '["a","b"]' });
	});

	test("refuses a syntax error, an unknown variable, a function outside the list and a deep comprehension", () => {
		expect(problem("a + ", ["a"])).toStrictEqual({ message: "Unexpected token: EOF", start: 4, end: 4 });
		expect(problem("b + 1", ["a"])).toStrictEqual({ message: "Unknown variable: b", start: 0, end: 1 });
		expect(problem('a.matches("x+")', ["a"])).toStrictEqual({
			message:
				"matches is not allowed in a net; use all, exists, exists_one, map, filter, has, size, contains, startsWith, endsWith, int, double, string, bool",
			start: 0,
			end: 15,
		});
		expect(problem('timestamp("2020-01-01T00:00:00Z")', [])?.message).toMatch(/^timestamp is not allowed/);
		expect(problem("[1].all(i, [2].all(j, [3].all(k, i < k)))", [])).toStrictEqual({
			message: "a comprehension holds at most one more comprehension",
			start: 22,
			end: 39,
		});
		expect(problem("[1].all(i, [2].exists(j, i < j))", [])).toBeUndefined();
		expect(problem('!a.matches("x")', ["a"])?.message).toMatch(/^matches is not allowed/);
		const list = Array.from({ length: 101 }, (_value, index) => String(index)).join(", ");
		expect(problem(`[${list}].size() > 0`, [])?.message).toBe("Exceeded maxListElements (100)");
		expect(problem("[1, 2].filter(x, x > 0).map(x, x).all(x, x > 0)", [])).toBeUndefined();
		expect(problem("[1].map(i, [2].filter(j, [3].exists(k, k > j)).size())", [])?.message).toBe(
			"a comprehension holds at most one more comprehension",
		);
	});

	test("a variable with a name that CEL keeps for itself is a problem of the expression, not a throw", () => {
		for (const name of ["type", "map", "for", "__proto__"]) {
			expect(problem("true", ["n", name])).toStrictEqual({
				message: `the transition has a variable ${name}, a name that CEL keeps for itself; rename the variable`,
				start: 0,
				end: 4,
			});
		}
	});

	test("a comprehension binds its local name only in its predicate and transform", () => {
		const reads = (source: string): readonly string[] => {
			const compiled = compileCel(source, ["x", "y", "z", "limit"]);
			if (!compiled.ok) throw new Error(compiled.error.message);
			return compiled.value.variables;
		};
		expect(reads("[y].map(x, x > limit, x + z)")).toStrictEqual(["y", "z", "limit"]);
		expect(reads("[x].all(x, x > y)")).toStrictEqual(["x", "y"]);
		expect(reads("[1].exists_one(x, x == y) && x > z")).toStrictEqual(["x", "y", "z"]);
		expect(reads("[z].exists(x, [x].all(y, y == x))")).toStrictEqual(["z"]);
		expect(reads("[z].map(x, [x].filter(x, x > limit))")).toStrictEqual(["z", "limit"]);
		expect(reads("x.contains(y)")).toStrictEqual(["x", "y"]);
	});

	test("lists the transition's variables that the expression reads", () => {
		const compiled = compileCel("[1, 2].exists(k, k == a)", ["a", "b"]);
		expect(compiled.ok && compiled.value.variables).toStrictEqual(["a"]);
	});
});

describe("properties", () => {
	test.prop([
		fc.string({
			unit: fc.oneof(
				fc.constantFrom(...Array.from("abn01.()[]{},:+-*/%<>=!&|?\"' ")),
				fc.constantFrom("map", "all", "exists", "size", "matches", "type", "true", "null", "1u", "b'x'"),
			),
			maxLength: 30,
		}),
	])(
		"any source gives an expression or a problem, never a throw, and the expression a result or a failure",
		(source) => {
			const compiled = compileCel(source, ["a", "b"]);
			if (compiled.ok) {
				expect(typeof compiled.value.evaluate({ a: 1, b: "x" }).ok).toBe("boolean");
			}
		},
	);

	test.prop([tokenArbitrary])("a token goes into CEL and comes back equal", (token) => {
		const back = fromCel(toCel(token));
		expect(back.ok && tokenKey(back.value)).toBe(tokenKey(token));
		expect(run("a", { a: token })).toStrictEqual({ ok: true, value: tokenKey(token) });
	});

	test.prop([tokenArbitrary, tokenArbitrary])("CEL equality is token equality", (one, other) => {
		expect(run("a == b", { a: one, b: other })).toStrictEqual({
			ok: true,
			value: String(tokenKey(one) === tokenKey(other)),
		});
	});

	test.prop([
		fc.dictionary(fc.string({ maxLength: 2 }), fc.integer(), { minKeys: 2 }),
		fc.nat(),
		fc.constantFrom("a", "a.map(k, k)", "a.filter(k, true)", "[a, a]", "a == b"),
	])("equal tokens give equal results, whatever the order of their keys", (token, shift, source) => {
		expect(run(source, { a: reordered(token, shift), b: token })).toStrictEqual(run(source, { a: token, b: token }));
	});
});
