/**
 * A token's value: plain JSON, so a marking is a document that a store keeps without conversion.
 * Two tokens are equal when their JSON values are equal. The order of object keys does not count.
 */
export type Token = null | boolean | number | string | readonly Token[] | { readonly [key: string]: Token };

const visiting: unique symbol = Symbol();
type Copies = Map<unknown, Token | typeof visiting>;

/**
 * Single-pass validation and materialization of a strict plain-JSON token list.
 * Reads every property at most once and produces plain data free of getters, sparse holes, Dates, functions, or symbols.
 */
export function materializeTokenList(tokens: unknown, label: string): readonly Token[] {
	return copyList(tokens, label, new Map([[tokens, visiting]]));
}

function copyList(tokens: unknown, label: string, copies: Copies): readonly Token[] {
	if (!Array.isArray(tokens)) {
		throw new TypeError(`${label}: expected an array of tokens`);
	}
	const out: Token[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		if (!Object.hasOwn(tokens, i)) {
			throw new TypeError(`${label}: sparse array is not a valid token`);
		}
		out.push(materializeToken(tokens[i], label, copies));
	}
	return out;
}

function materializeNumber(value: number, label: string): number {
	if (!Number.isFinite(value)) {
		throw new TypeError(`${label}: non-finite number ${String(value)} is not a valid token`);
	}
	return Object.is(value, -0) ? 0 : value;
}

function materializePrimitive(value: unknown, label: string): null | boolean | number | string | undefined {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return value;
	}
	return typeof value === "number" ? materializeNumber(value, label) : undefined;
}

function materializeToken(value: unknown, label: string, copies: Copies): Token {
	const primitive = materializePrimitive(value, label);
	if (primitive !== undefined) {
		return primitive;
	}

	const known = copies.get(value);
	if (known === visiting) throw new TypeError(label + ": cyclic token");
	if (known !== undefined) return known;
	copies.set(value, visiting);
	const copy = Array.isArray(value) ? copyList(value, label, copies) : materializePlainObject(value, label, copies);
	copies.set(value, copy);
	return copy;
}

function assertPlainRecord(value: unknown, label: string): asserts value is object {
	if (typeof value !== "object" || value === null) {
		throw new TypeError(`${label}: ${typeof value} is not a valid token`);
	}
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		throw new TypeError(`${label}: token must be a plain JSON object`);
	}
}

/** Copy each shared representative once per binding, rejecting cycles and normalizing signed zero. */
export function materializeBinding(binding: unknown, label: string): Readonly<Record<string, Token>> {
	return materializePlainObject(binding, label, new Map([[binding, visiting]]));
}

function materializePlainObject(value: unknown, label: string, copies: Copies): Readonly<Record<string, Token>> {
	assertPlainRecord(value, label);
	const out: Record<string, Token> = {};
	for (const key of Object.keys(value)) {
		Object.defineProperty(out, key, {
			value: materializeToken(Reflect.get(value, key), label, copies),
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return out;
}

/** The same text for equal tokens: object keys are sorted first. Rejects non-JSON values without invoking toJSON. */
export function tokenKey(token: Token): string {
	return valueKey(token);
}

function valueKey(value: unknown): string {
	return encodeToken(value, {});
}

/** Checks stored variable-read evidence without calling an arc expression. */
export function matchesReadBinding(
	variables: readonly string[],
	binding: Readonly<Record<string, unknown>>,
	tokens: readonly unknown[],
): boolean {
	try {
		const expected = Array.from(variables.values(), (name) =>
			Object.hasOwn(binding, name) ? binding[name] : undefined,
		);
		return valueKey(expected) === valueKey(tokens);
	} catch {
		return false;
	}
}

type Encoding = { needsCopy?: true };

function encodeNumberToken(value: number, encoding: Encoding): string {
	if (!Number.isFinite(value)) {
		throw new TypeError(`non-finite number ${String(value)} is not a valid token`);
	}
	if (Object.is(value, -0)) encoding.needsCopy = true;
	return String(value);
}

function encodePrimitiveToken(value: unknown, encoding: Encoding): string | undefined {
	if (value === null) return "null";
	if (typeof value === "boolean") return String(value);
	if (typeof value === "string") return JSON.stringify(value);
	return typeof value === "number" ? encodeNumberToken(value, encoding) : undefined;
}

function encodeArrayToken(items: readonly unknown[], encoding: Encoding): string {
	const parts: string[] = [];
	for (let i = 0; i < items.length; i += 1) {
		if (!Object.hasOwn(items, i)) {
			throw new TypeError("sparse array is not a valid token");
		}
		parts.push(encodeToken(items[i], encoding));
	}
	return `[${parts.join(",")}]`;
}

function encodePlainObjectToken(value: object, encoding: Encoding): string {
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		throw new TypeError("token must be a plain JSON object");
	}
	if (proto === null) encoding.needsCopy = true;
	const keys = Object.keys(value).sort();
	const parts = keys.map((key) => `${JSON.stringify(key)}:${encodeToken(Reflect.get(value, key), encoding)}`);
	return `{${parts.join(",")}}`;
}

function encodeToken(value: unknown, encoding: Encoding): string {
	const primitive = encodePrimitiveToken(value, encoding);
	if (primitive !== undefined) {
		return primitive;
	}
	if (Array.isArray(value)) {
		return encodeArrayToken(value, encoding);
	}
	if (typeof value === "object" && value !== null) {
		return encodePlainObjectToken(value, encoding);
	}
	throw new TypeError(`${typeof value} is not a valid token`);
}

/** A token with its `tokenKey`, so that each multiset operation computes the key once. */
export type KeyedToken = { readonly token: Token; readonly key: string; readonly bindingValue: Token };

/** Normalize signed zeros and null-prototype records for binding. Evidence keeps the original token. */
export function keyedToken(token: Token): KeyedToken {
	const encoding: Encoding = {};
	const key = encodeToken(token, encoding);
	return { token, key, bindingValue: encoding.needsCopy ? materializeToken(token, "binding", new Map()) : token };
}

/** How many tokens of each key a multiset holds. A key it does not hold is not listed. */
export type TokenCounts = ReadonlyMap<string, number>;

/** Each token with its key, in the same order. */
export function keyedTokens(tokens: readonly Token[]): readonly KeyedToken[] {
	return tokens.map(keyedToken);
}

/** How many of the tokens have each key. */
export function countKeys(tokens: readonly KeyedToken[]): TokenCounts {
	const counts = new Map<string, number>();
	for (const { key } of tokens) {
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/**
 * The multiset difference `tokens - counts`, in the order of `tokens`: of each key, the first `counts.get(key)`
 * tokens go and the later ones stay.
 */
export function difference(tokens: readonly KeyedToken[], counts: TokenCounts): readonly Token[] {
	const seen = new Map<string, number>();
	return tokens
		.filter(({ key }) => {
			const occurrence = (seen.get(key) ?? 0) + 1;
			seen.set(key, occurrence);
			return occurrence > (counts.get(key) ?? 0);
		})
		.map(({ token }) => token);
}

/** Each token once, in the order it first occurs. */
export function distinctTokens(tokens: readonly KeyedToken[]): readonly Token[] {
	const seen = new Set<string>();
	return tokens
		.filter(({ key }) => {
			const fresh = !seen.has(key);
			seen.add(key);
			return fresh;
		})
		.map(({ bindingValue }) => bindingValue);
}

/**
 * Takes one equal token from `available` for each token in `wanted`, counting repeats (multiset difference).
 * `left` is what stays, in its order. `missing` lists each wanted token that `available` could not give.
 */
export function takeTokens(
	available: readonly Token[],
	wanted: readonly Token[],
): { readonly left: readonly Token[]; readonly missing: readonly Token[] } {
	const keyedAvailable = keyedTokens(available);
	const keyedWanted = keyedTokens(wanted);
	return {
		left: difference(keyedAvailable, countKeys(keyedWanted)),
		missing: difference(keyedWanted, countKeys(keyedAvailable)),
	};
}
