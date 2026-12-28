import { expect, test } from "vitest";
import { tokenKey } from "../src/index.ts";
import { keyedToken, materializeBinding, materializeTokenList } from "../src/token.ts";

test("token keys sort null-prototype records and encode both signs of zero as JSON zero", () => {
	const record = { z: -0, a: [0, true] };
	Object.setPrototypeOf(record, null);
	expect(tokenKey(record)).toBe('{"a":[0,true],"z":0}');
	expect(tokenKey(record)).toBe(tokenKey({ a: [-0, true], z: 0 }));
});

test("token keys reject non-finite numbers instead of encoding them as null", () => {
	for (const value of [Number.NaN, Infinity, -Infinity]) {
		expect(() => tokenKey([value])).toThrow(new TypeError(`non-finite number ${String(value)} is not a valid token`));
	}
});

test("materialization reads a null-prototype binding once and keeps __proto__ as a data property", () => {
	let reads = 0;
	const input = {
		get ["__proto__"]() {
			reads++;
			return { value: -0 };
		},
	};
	Object.setPrototypeOf(input, null);
	const binding = materializeBinding(input, "policy");
	expect(reads).toBe(1);
	expect(Object.getPrototypeOf(binding)).toBe(Object.prototype);
	expect(Object.getOwnPropertyDescriptor(binding, "__proto__")).toStrictEqual({
		value: { value: 0 },
		writable: true,
		enumerable: true,
		configurable: true,
	});
});

test("binding materialization reads shared records and arrays once and rejects cycles", () => {
	let reads = 0;
	const item = {
		get n() {
			reads++;
			return -0;
		},
	};
	const shared = [item];
	const binding = materializeBinding({ a: shared, b: shared, c: item }, "policy");
	expect(reads).toBe(1);
	expect(binding.a).toBe(binding.b);
	expect(binding).toStrictEqual({ a: [{ n: 0 }], b: [{ n: 0 }], c: { n: 0 } });
	const cyclic: unknown[] = [];
	cyclic.push(cyclic);
	expect(() => materializeTokenList(cyclic, "arc")).toThrow(new TypeError("arc: cyclic token"));
	let accesses = 0;
	const loop = {
		get self() {
			accesses++;
			return loop;
		},
	};
	expect(() => materializeBinding(loop, "policy")).toThrow(new TypeError("policy: cyclic token"));
	expect(accesses).toBe(1);
	expect(() => materializeBinding({ list: cyclic }, "policy")).toThrow(new TypeError("policy: cyclic token"));
});

test("a list cannot hide a cycle by changing its first token on a second read", () => {
	let reads = 0;
	const tokens: unknown[] = [];
	Object.defineProperty(tokens, 0, { get: () => (++reads === 1 ? tokens : null) });
	expect(() => materializeTokenList(tokens, "output")).toThrow(new TypeError("output: cyclic token"));
	expect(reads).toBe(1);
});

test("binding normalization identifies an invalid value when a token changes during copying", () => {
	let reads = 0;
	const record = {
		get amount() {
			return ++reads === 1 ? -0 : Infinity;
		},
	};
	expect(() => keyedToken(record)).toThrow(new TypeError("binding: non-finite number Infinity is not a valid token"));
});

test("materialization distinguishes a null token from a missing binding or token list", () => {
	expect(materializeTokenList([null, false, ""], "arc")).toStrictEqual([null, false, ""]);
	expect(() => materializeTokenList(null, "arc")).toThrow(new TypeError("arc: expected an array of tokens"));
	expect(() => materializeBinding(null, "policy")).toThrow(new TypeError("policy: object is not a valid token"));
	expect(() => materializeBinding({ x: undefined }, "policy")).toThrow(
		new TypeError("policy: undefined is not a valid token"),
	);
	expect(() => materializeBinding({ x: new Map() }, "policy")).toThrow(
		new TypeError("policy: token must be a plain JSON object"),
	);
});
