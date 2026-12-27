import fc from "fast-check";
import { assert, expect, test } from "vitest";
import { fireOffByOne } from "../../fixtures/property/fire-off-by-one.ts";
import { fireWithoutExpressionArcs } from "../../fixtures/property/fire-without-expression-arcs.ts";
import {
	addTokens,
	fire,
	inputMovements,
	placeId,
	tokensAt,
	transitionId,
} from "../../packages/petri-net/src/index.ts";
import type { Fire } from "../../packages/petri-net/test/model-property.ts";
import { modelProperty } from "../../packages/petri-net/test/model-property.ts";

function shrunkFiring(fixture: Fire, mismatch: string): Parameters<Fire> {
	const calls: Parameters<Fire>[] = [];
	const property = modelProperty((...args) => {
		calls.push(args);
		return fixture(...args);
	});
	const first = fc.check(property, { seed: 1 });
	expect(first.failed).toBe(true);
	expect(first.errorInstance).toStrictEqual(new Error(mismatch));
	expect(first.numShrinks).toBeGreaterThan(0);
	assert.isNotNull(first.counterexample);
	const replayed = fc.check(modelProperty(fixture), { seed: first.seed });
	expect(replayed.failed).toBe(true);
	expect(replayed.errorInstance).toStrictEqual(first.errorInstance);
	expect(fc.stringify(replayed.counterexample)).toBe(fc.stringify(first.counterexample));

	// The commands keep the fire function they were generated with. Replay only the shrunk case to inspect its inputs.
	calls.length = 0;
	expect(property.run(first.counterexample)).toStrictEqual({ error: new Error(mismatch) });
	expect(calls).toHaveLength(1);
	const [call] = calls;
	assert.isDefined(call);
	return call;
}

test("the model property finds the off-by-one that rejects an exact token count", () => {
	const args = shrunkFiring(fireOffByOne, "fire said ok=false, the model said enabled=true");
	const [transition, binding, marking] = args;
	const demand = inputMovements(transition, binding);
	expect(demand).toHaveLength(1);
	const [input] = demand;
	assert.isDefined(input);
	expect(tokensAt(marking, input.place)).toStrictEqual(input.tokens);
	const enabled = fire(...args);
	expect(enabled).toStrictEqual({ ok: true, value: {} });
	expect(fireWithoutExpressionArcs(...args)).toStrictEqual(enabled);
	const surplus = addTokens(marking, input.place, input.tokens);
	expect(fireOffByOne(transition, binding, surplus)).toStrictEqual({ ok: true, value: marking });
	expect(fireOffByOne(...args)).toStrictEqual({
		ok: false,
		error: {
			kind: "not-enabled",
			transition: transition.id,
			shortfalls: [{ place: input.place, missing: input.tokens }],
		},
	});
});

test("the model property finds the firing that ignores a nonempty expression input", () => {
	const args = shrunkFiring(fireWithoutExpressionArcs, "fire said ok=true, the model said enabled=false");
	const [transition, binding, marking] = args;
	expect(marking).toStrictEqual({});
	expect(transition.inputs).toHaveLength(1);
	const [arc] = transition.inputs;
	assert.isDefined(arc?.expression);
	const missing = arc.expression(binding);
	expect(missing.length).toBeGreaterThan(0);
	const disabled = fire(...args);
	expect(disabled).toStrictEqual({
		ok: false,
		error: { kind: "not-enabled", transition: transition.id, shortfalls: [{ place: arc.place.id, missing }] },
	});
	expect(fireOffByOne(...args)).toStrictEqual(disabled);
	expect(fireWithoutExpressionArcs(...args)).toStrictEqual({ ok: true, value: {} });
	const supplied = addTokens(marking, arc.place.id, missing);
	expect(fire(transition, binding, supplied)).toStrictEqual({ ok: true, value: {} });
	expect(fireWithoutExpressionArcs(transition, binding, supplied)).toStrictEqual({ ok: true, value: supplied });
});

const ready = { id: placeId("ready"), colourSet: { name: "Value", contains: () => true } };
const take = {
	id: transitionId("take"),
	variables: { x: ready.colourSet },
	guard: () => true,
	inputs: [{ place: ready, variables: ["x"] }],
	outputs: [],
};

test("the off-by-one fixture counts surplus tokens with reordered Unicode keys", () => {
	const token = { "\u00e9": 1, "e\u0301": 2 };
	const reordered = { "e\u0301": 2, "\u00e9": 1 };
	const marking = { [ready.id]: [token, reordered] };
	const result = fire(take, { x: token }, marking);
	expect(result).toStrictEqual({ ok: true, value: { ready: [reordered] } });
	expect(fireOffByOne(take, { x: token }, marking)).toStrictEqual(result);
});

test("the fixture without expression arcs orders shortfalls by the first nonempty demand", () => {
	const waiting = { id: placeId("waiting"), colourSet: ready.colourSet };
	const transition = {
		...take,
		inputs: [{ place: waiting, variables: [] }, ...take.inputs, { place: waiting, variables: ["x"] }],
	};
	const result = fire(transition, { x: 1 }, {});
	expect(result).toStrictEqual({
		ok: false,
		error: {
			kind: "not-enabled",
			transition: transition.id,
			shortfalls: [
				{ place: ready.id, missing: [1] },
				{ place: waiting.id, missing: [1] },
			],
		},
	});
	expect(fireWithoutExpressionArcs(transition, { x: 1 }, {})).toStrictEqual(result);
});

test("both fixtures reject zero demand on automatic transitions but allow sources", () => {
	const source = {
		id: transitionId("arrive"),
		variables: {},
		guard: () => true,
		inputs: [],
		outputs: [{ place: ready, expression: () => [null] }],
	};
	const automatic = { ...source, inputs: [{ place: ready, expression: () => [] }] };
	const rejected = fire(automatic, {}, {});
	expect(rejected).toMatchObject({ ok: false, error: { kind: "not-a-binding" } });
	const accepted = fire(source, {}, {});
	expect(accepted).toStrictEqual({ ok: true, value: { ready: [null] } });
	for (const fixture of [fireOffByOne, fireWithoutExpressionArcs]) {
		expect(fixture(automatic, {}, {})).toStrictEqual(rejected);
		expect(fixture(source, {}, {})).toStrictEqual(accepted);
	}
});
