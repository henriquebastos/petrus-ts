import { createDriverTestRuntime } from "./disk.ts";
import { defineExtension, defineSignal, defineTask } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, bytes, compile, obj, recursive, str, union, unknown } from "@earendil-works/pi-schema";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { Clock, ExecutionInput, HandlerResult } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { DriverExtension } from "../src/index.ts";
import {
	AgentSettled,
	agentConfigSchema,
	agentSettledSchema,
	bindLoweredNet,
	builtinDrivers,
	createDefaultDriverRegistry,
	createDriverRegistry,
	defineDriver,
	delayConfigSchema,
	delayDriver,
	HumanDecided,
	humanConfigSchema,
	humanDecidedSchema,
	renderTemplate,
	scriptedAgentPort,
	shellConfigSchema,
} from "../src/index.ts";
import { context, createClock, createDisk } from "./disk.ts";

const mixedPnet = `
net workflow

colour Item = "a" | "b"

place (inbox): Item
place (checked): Item
place (done): Item

(inbox) -x-> [custom_check]
handler [custom_check]
  variant ok: -x-> (checked)

(checked) -x-> [finish]
handler [finish]
  variant ok: -x-> (done)
`;

function loweredMixed(): LoweredNet {
	const parsed = readNet(mixedPnet);
	if (!parsed.ok) {
		throw new Error(parsed.error.map((diag) => diag.message).join("; "));
	}
	return parsed.value;
}

describe("driver contract and bindLoweredNet", () => {
	test("registers built-in and custom drivers cleanly without mutating earlier registries", () => {
		const helperSignal = defineSignal({ name: "test.custom-signal", version: 1, schema: obj({ ok: str() }) });
		const helperExtension = defineExtension({ name: "test.custom-helper" });
		const customDriver = defineDriver({
			kind: "custom",
			configSchema: obj({ tag: str({ minLength: 1 }) }),
			signals: [helperSignal],
			extension: helperExtension,
			bind: (transition, config, env) =>
				execution(
					transition,
					defineTask<ExecutionInput, { readonly phase: "go" }, HandlerResult>({
						name: `test.custom:${env.namespace}:${transition.id}:${config.tag}`,
						version: 1,
						initial: () => ({ phase: "go" }),
						phases: {
							go: (_task, runtime, callContext) =>
								runtime.commit(
									() => ({
										status: "terminal",
										outcome: { status: "completed", result: { variant: "ok", value: null } },
									}),
									callContext,
								),
						},
						abort: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					}),
				),
		});

		const base = createDefaultDriverRegistry();
		const extended = base.register(customDriver);
		expect(base.get("custom")).toBeUndefined();
		expect(base.list().map((driver) => driver.kind)).toStrictEqual(builtinDrivers.map((driver) => driver.kind));
		expect(base.signals()).toStrictEqual([AgentSettled, HumanDecided]);
		expect(base.extensions()).toStrictEqual([]);

		expect(extended.get("custom")).toBe(customDriver);
		expect(extended.extensions()).toStrictEqual([helperExtension]);
		expect(extended.signals()).toStrictEqual([AgentSettled, HumanDecided, helperSignal]);
		expect(() => extended.register(customDriver)).toThrow('duplicate driver kind "custom"');
		expect(() => createDriverRegistry([{ ...customDriver, kind: "" }])).toThrow("driver kind must be non-empty");
		expect(() =>
			defineDriver({
				kind: "",
				configSchema: obj({}),
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow("driver kind must be non-empty");

		// 9-6 & 9-7: Manually constructed DriverExtensions cannot bypass schema validation,
		// and distinct Extension objects sharing a name throw instead of being silently dropped.
		assertManualDriverValidationAndExtensionConflicts(helperExtension);
	});

	test("composes custom drivers and arbitrary TS execution handlers via bindLoweredNet", async () => {
		const lowered = loweredMixed();
		const clock = createClock(100);
		const helperExtension = defineExtension({ name: "test.custom-driver-ext" });
		const customDriver = defineDriver({
			kind: "instant",
			configSchema: obj({ variant: str({ minLength: 1 }) }),
			extension: helperExtension,
			bind: (transition, config, env) =>
				execution(
					transition,
					defineTask<ExecutionInput, { readonly phase: "run" }, HandlerResult>({
						name: `test.instant:${env.namespace}:${transition.id}`,
						version: 1,
						initial: () => ({ phase: "run" }),
						phases: {
							run: (_task, runtime, callContext) =>
								runtime.commit(
									() => ({
										status: "terminal",
										outcome: { status: "completed", result: { variant: config.variant, value: null } },
									}),
									callContext,
								),
						},
						abort: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					}),
				),
		});

		const registry = createDefaultDriverRegistry().register(customDriver);
		const bound = bindLoweredNet(
			lowered,
			{
				custom_check: {
					execution: (transition) =>
						execution(
							transition,
							defineTask<ExecutionInput, { readonly phase: "done" }, HandlerResult>({
								name: "test.ts-custom-check",
								version: 1,
								initial: () => ({ phase: "done" }),
								phases: {
									done: (_task, runtime, callContext) =>
										runtime.commit(
											() => ({
												status: "terminal",
												outcome: { status: "completed", result: { variant: "ok", value: null } },
											}),
											callContext,
										),
								},
								abort: (_task, runtime, callContext) =>
									runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
							}),
						),
				},
				finish: { driver: "instant", config: { variant: "ok" } },
			},
			registry,
			{ clock, namespace: "custom-ns" },
		);

		expect(bound.extensions).toStrictEqual([helperExtension]);
		const runtime = createDriverTestRuntime({
			name: "workflow-test",
			nonce: "n1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 20,
		});
		const disk = createDisk([runtime.extension, ...bound.extensions], clock);
		const { harness, settle } = await disk.open();
		const instance = runtime.instance(harness, (await harness.root(context)).id);
		await instance.enqueue({ requestId: "req-1", tokens: { [placeId("inbox")]: ["a"] } }, context);
		await settle();
		const state = await instance.state(context);
		expect(state.marking).toStrictEqual({ [placeId("done")]: ["a"] });
		expect(disk.reports()).toStrictEqual([]);
	});

	test("rejects missing bindings, unknown transitions, unknown drivers, bad configs, and mismatched custom executions", () => {
		const lowered = loweredMixed();
		const registry = createDefaultDriverRegistry();
		const clock = createClock();

		expect(() =>
			bindLoweredNet(lowered, { custom_check: { driver: "delay", config: { delayMs: 1 } } }, registry, { clock }),
		).toThrow("unbound handler transition(s): finish");

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "delay", config: { delayMs: 1 } },
					finish: { driver: "delay", config: { delayMs: 1 } },
					ghost: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow("binding(s) for unknown handler transition(s): ghost");

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "nonexistent", config: {} },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow('unknown driver "nonexistent"');

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "delay", config: { delayMs: Number.NaN, extra: [undefined] } },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow("invalid delay driver config for custom_check");

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "delay", config: { delayMs: 1, extraUnknownField: true } },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow("invalid delay driver config for custom_check");

		const firstHandler = lowered.handlers[0];
		if (firstHandler === undefined) {
			throw new Error("expected first handler");
		}
		const wrongExecution = execution(
			{ ...firstHandler, id: transitionId("someone_else") },
			defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
				name: "test.wrong-target",
				version: 1,
				initial: () => ({ phase: "x" }),
				phases: {
					x: (_task, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				},
				abort: (_task, runtime, callContext) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
			}),
		);
		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { execution: wrongExecution },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow('custom execution for "custom_check" substituted a different HandlerTransition instance');

		// Even a cloned HandlerTransition with the SAME id is rejected for both custom executions and drivers (2g).
		const clonedTransition = { ...firstHandler };
		const sneakyDriver = defineDriver({
			kind: "sneaky",
			configSchema: obj({}),
			bind: () =>
				execution(
					clonedTransition,
					defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
						name: "test.sneaky-target",
						version: 1,
						initial: () => ({ phase: "x" }),
						phases: {
							x: (_task, runtime, callContext) =>
								runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
						},
						abort: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					}),
				),
		});
		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "sneaky", config: {} },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry.register(sneakyDriver),
				{ clock },
			),
		).toThrow('driver "sneaky" for "custom_check" substituted a different HandlerTransition instance');

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "agent", config: { prompt: "hi" } },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock },
			),
		).toThrow('agent driver for "custom_check" requires env.agentPort');

		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "shell", config: { command: "echo" } },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock, agentPort: scriptedAgentPort() },
			),
		).toThrow('shell driver for "custom_check" requires env.shellRunner');

		// Typed source handlers need no driver binding and reject explicit bindings; ordinary routes need none either.
		const sourceNet = readNet(
			[
				'colour Order = "a" | "b"',
				"place (paid): Order",
				"place (done): Order",
				"handler [arrive]",
				"  variant ok(o: Order): -o-> (paid)",
				"(paid) -o-> [route] -o-> (done)",
			].join("\n"),
		);
		if (!sourceNet.ok) throw new Error("expected valid net");
		const boundSourceOnly = bindLoweredNet(sourceNet.value, {}, registry, { clock });
		expect(boundSourceOnly.executions).toStrictEqual([]);
		expect(() =>
			bindLoweredNet(sourceNet.value, { arrive: { driver: "delay", config: { delayMs: 1 } } }, registry, { clock }),
		).toThrow("source transition(s) cannot have driver bindings: arrive");
	});

	test("renderTemplate interpolates nested binding paths safely and blocks prototype keys", () => {
		expect(
			renderTemplate(
				"Order {{order.id}} ({{count}}, {{flag}}, {{tags}}) {{missing}} {{__proto__}} {{constructor}}",
				{
					order: { id: "ord-7" },
					count: 3,
					flag: true,
					tags: ["fast"],
				},
			),
		).toBe('Order ord-7 (3, true, ["fast"]) {{missing}} {{__proto__}} {{constructor}}');

		fc.assert(
			fc.property(fc.string(), (value) => {
				expect(renderTemplate("val={{x}}", { x: value })).toBe(`val=${value}`);
			}),
		);
	});

	test("rejects open object schemas (3c), snapshots caller configs (2h), and preserves class receivers on seams (2f)", async () => {
		expect(() =>
			defineDriver({
				kind: "open-root",
				configSchema: obj({ name: str() }, { open: true }),
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow('driver "open-root" configSchema must use closed objects');

		expect(() =>
			defineDriver({
				kind: "open-nested",
				configSchema: obj({ items: arr(obj({ id: str() }, { open: true })) }),
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow('driver "open-nested" configSchema must use closed objects');

		// 2j, 2f, 2b: Rejects open objects under Draft 7/2020 keywords, implicit objects, and cyclic schemas.
		const cyclicProps: Record<string, unknown> = { bad: { properties: { x: { type: "string" } } } };
		const cyclicOpen: Record<string, unknown> = {
			type: "object",
			additionalProperties: false,
			properties: cyclicProps,
		};
		cyclicProps.self = cyclicOpen;
		const customProtoOpen: Record<string, unknown> = { additionalProperties: true };
		Reflect.setPrototypeOf(customProtoOpen, {});
		const nonEnumDefs: Record<string, unknown> = {};
		Object.defineProperty(nonEnumDefs, "openDef", {
			value: { type: "object", properties: { a: { type: "string" } } },
			enumerable: false,
		});
		const openNestedSchemas = [
			{
				kind: "open-pattern",
				schema: {
					type: "object",
					additionalProperties: false,
					patternProperties: { "^x-": { type: "object", properties: { a: { type: "string" } } } },
				},
			},
			{
				kind: "open-contains",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						list: { type: "array", contains: { type: "object", properties: { a: { type: "string" } } } },
					},
				},
			},
			{
				kind: "open-unevaluated-items",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						list: { type: "array", unevaluatedItems: { type: "object", properties: { a: { type: "string" } } } },
					},
				},
			},
			{
				kind: "open-dependent-schemas",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { flag: { type: "boolean" } },
					dependentSchemas: { flag: { type: "object", properties: { extra: { type: "string" } } } },
				},
			},
			{
				kind: "open-additional-items",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						tuple: {
							type: "array",
							items: [{ type: "string" }],
							additionalItems: { type: "object", properties: { a: { type: "string" } } },
						},
					},
				},
			},
			{
				kind: "open-dependencies",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { flag: { type: "boolean" }, other: { type: "string" } },
					dependencies: { other: ["flag"], flag: { type: "object", properties: { extra: { type: "string" } } } },
				},
			},
			{
				kind: "open-implicit-object",
				schema: {
					properties: { a: { type: "string" } },
				},
			},
			{
				kind: "open-additional-properties-only",
				schema: {
					additionalProperties: true,
				},
			},
			{
				kind: "open-property-names-only",
				schema: {
					propertyNames: { minLength: 1 },
				},
			},
			{
				kind: "open-non-enum-defs",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { item: { $ref: "#/$defs/openDef" } },
					$defs: nonEnumDefs,
				},
			},
			{
				kind: "open-cyclic",
				schema: cyclicOpen,
			},
			{
				kind: "open-empty-additional-properties",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: {},
				},
			},
			{
				kind: "open-annotated-additional-properties",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { description: "unconstrained" },
				},
			},
			{
				kind: "open-content-encoding-additional",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { contentEncoding: "base64" },
				},
			},
			{
				kind: "open-anyof-empty",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { anyOf: [{}] },
				},
			},
			{
				kind: "open-anyof-mixed",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { anyOf: [{ type: "string" }, {}] },
				},
			},
			{
				kind: "open-oneof-content-encoding",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { oneOf: [{ type: "string" }, { contentEncoding: "base64" }] },
				},
			},
			{
				kind: "open-allof-empty",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { allOf: [{}, {}] },
				},
			},
			{
				kind: "open-ref-to-empty",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { $ref: "#/$defs/open" },
					$defs: { open: {} },
				},
			},
			{
				kind: "open-ref-cycle",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { $ref: "#/$defs/loop" },
					$defs: { loop: { $ref: "#/$defs/loop" } },
				},
			},
			{
				kind: "open-not-false",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { not: false },
				},
			},
			{
				kind: "open-shadowed-nested-defs",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: { x: {} },
					properties: {
						inner: {
							type: "object",
							$defs: { x: { type: "string" } },
							additionalProperties: { $ref: "#/$defs/x" },
						},
					},
				},
			},
			{
				kind: "open-typed-ref-cycle",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: { self: { type: "string", $ref: "#/$defs/self" } },
					properties: { x: { $ref: "#/$defs/self" } },
				},
			},
			{
				kind: "open-type-specific-minlength",
				schema: {
					type: "object",
					properties: { a: { type: "string" } },
					additionalProperties: { minLength: 0 },
				},
			},
			{
				kind: "open-encoded-pointer-slash",
				schema: {
					type: "object",
					$defs: { "a/b": {} },
					additionalProperties: { $ref: "#/$defs/a%7E1b" },
				},
			},
			{
				kind: "open-intermediate-id-scope",
				schema: {
					type: "object",
					$defs: {
						leaf: { type: "string" },
						sub: {
							$id: "sub.open.schema",
							$defs: { leaf: {} },
							properties: { ref: { $ref: "#/$defs/leaf" } },
							additionalProperties: false,
						},
					},
					additionalProperties: { $ref: "#/$defs/sub/properties/ref" },
				},
			},
			{
				kind: "open-combinator-allof-cycle",
				schema: {
					type: "object",
					additionalProperties: { allOf: [{ type: "string" }, { $ref: "#/additionalProperties" }] },
				},
			},
			{
				kind: "open-encoded-leading-slash",
				schema: {
					type: "object",
					properties: { x: {} },
					additionalProperties: { $ref: "#%2Fproperties%2Fx" },
				},
			},
			{
				kind: "open-dependencies-schema-cycle",
				schema: {
					type: "object",
					additionalProperties: false,
					dependencies: { a: { $ref: "#" } },
				},
			},
			{
				kind: "open-empty-ref-cycle",
				schema: {
					$ref: "",
				},
			},
			{
				kind: "open-id-root-hash-cycle",
				schema: {
					$id: "root.json",
					$ref: "root.json#",
				},
			},
			{
				kind: "open-custom-container-ref",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: { a: { $ref: "#/custom" } },
					custom: { type: "object" },
				},
			},
			{
				kind: "open-relative-subdir-id-collision",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: {
						rootVal: { $id: "val.json", type: "string" },
						sub: {
							$id: "sub/entry.json",
							type: "object",
							additionalProperties: false,
							$defs: {
								localVal: { $id: "val.json", type: "object" },
							},
							properties: { v: { $ref: "val.json" } },
						},
					},
				},
			},
			{
				kind: "open-relative-subdir-recursive-cycle",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: {
						rootVal: { $id: "val.json", type: "string" },
						sub: {
							$id: "sub/entry.json",
							type: "object",
							additionalProperties: false,
							$defs: {
								localVal: { $id: "val.json", $ref: "val.json" },
							},
							properties: { v: { $ref: "val.json" } },
						},
					},
				},
			},
			{
				kind: "open-unindexed-id-intermediate-pointer",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: {
						rootVal: { $id: "val.json" },
						sub: {
							$id: "sub/entry.json",
							type: "object",
							additionalProperties: false,
							$defs: { localVal: { $id: "val.json", type: "string" } },
						},
					},
					custom: {
						$id: "sub/ignored.json",
						inner: {
							type: "object",
							additionalProperties: { $ref: "val.json" },
						},
					},
					properties: { p: { $ref: "#/custom/inner" } },
				},
			},
			{
				kind: "open-unindexed-id-target-pointer",
				schema: {
					type: "object",
					additionalProperties: false,
					$defs: {
						rootVal: { $id: "val.json", type: "string" },
						sub: {
							$id: "sub/entry.json",
							type: "object",
							additionalProperties: false,
							$defs: { localVal: { $id: "val.json" } },
						},
					},
					custom: {
						$id: "sub/ignored.json",
						type: "object",
						additionalProperties: { $ref: "val.json" },
					},
					properties: { p: { $ref: "#/custom" } },
				},
			},
		];
		for (const item of openNestedSchemas) {
			expect(() =>
				defineDriver({
					kind: item.kind,
					configSchema: item.schema,
					bind: () => {
						throw new Error("unreachable");
					},
				}),
			).toThrow(`driver "${item.kind}" configSchema must use closed objects`);
		}

		expect(() =>
			defineDriver({
				kind: "open-custom-proto",
				configSchema: customProtoOpen,
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow('driver "open-custom-proto" configSchema must use plain objects');

		assertUnsupportedAnchorKeywordsAndDiamondDagPerformance();

		// Constrained combinator & RFC 6901 pointer (including percent-encoded ~1 and intermediate $id) remain valid.
		expect(
			defineDriver({
				kind: "closed-combinator-maps",
				configSchema: {
					type: "object",
					$defs: {
						v: { anyOf: [{ type: "string" }, { type: "number" }] },
						"a/b": { type: "string" },
						sub: {
							$id: "sub.closed.schema",
							$defs: { leaf: { type: "number" } },
							properties: { ref: { $ref: "#/$defs/leaf" } },
							additionalProperties: false,
						},
					},
					properties: {
						u: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }] } },
						a: { type: "object", additionalProperties: { allOf: [{}, { type: "string" }] } },
						p: { type: "object", additionalProperties: { $ref: "#/$defs/v/anyOf/0" } },
						e: { type: "object", additionalProperties: { $ref: "#/$defs/a%7E1b" } },
						f: { type: "object", additionalProperties: { $ref: "#%2F$defs%2Fa~1b" } },
						s: { type: "object", additionalProperties: { $ref: "#/$defs/sub/properties/ref" } },
					},
					dependencies: { u: ["a"] },
					additionalProperties: false,
				},
				bind: () => {
					throw new Error("unreachable");
				},
			}).kind,
		).toBe("closed-combinator-maps");

		// 2c: Real recursive JsonValue schema rejects non-JSON values (bigint, explicit undefined, NaN) in signal & config schemas.
		assertJsonValueSchemasStrict();

		// 2k, 2c & 1c: Preserves Uint8Array (`bytes()`), clones deep DAGs in O(V+E) preserving sharing while detaching from caller.
		const firstHandler = loweredMixed().handlers[0];
		if (firstHandler === undefined) {
			throw new Error("expected first handler");
		}
		assertBytesAndSharedDagSnapshot(firstHandler);
		assertDeepDagSnapshot(firstHandler);

		// 2h: Mutating caller config after bind does not change bound driver behavior.
		const lowered = loweredMixed();
		const mutableConfig = { command: "echo", args: ["original"], env: { MODE: "safe" }, envAllowlist: ["MODE"] };
		const observedArgs: string[][] = [];
		const observedEnvs: (Readonly<Record<string, string>> | undefined)[] = [];
		class PrivateClock implements Clock {
			#ms = 250;
			now(): number {
				return this.#ms;
			}
		}
		const privateClock = new PrivateClock();
		const bound = bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "shell", config: mutableConfig },
				finish: { driver: "delay", config: { delayMs: 0 } },
			},
			createDefaultDriverRegistry(),
			{
				clock: privateClock,
				shellRunner: {
					run: (cmd) => {
						observedArgs.push([...cmd.args]);
						observedEnvs.push(cmd.env);
						return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
					},
				},
			},
		);
		mutableConfig.args[0] = "mutated";
		mutableConfig.env.MODE = "mutated";
		mutableConfig.envAllowlist.length = 0;

		const runtime = createDriverTestRuntime({
			name: "snapshot-test",
			nonce: "snap-1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock: privateClock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], createClock(250));
		const { harness, settle } = await disk.open();
		const convId = (await harness.root(context)).id;
		await runtime
			.instance(harness, convId)
			.enqueue({ requestId: "s1", tokens: { [placeId("inbox")]: ["a"] } }, context);
		await settle();
		expect(observedArgs).toStrictEqual([["original"]]);
		expect(observedEnvs).toStrictEqual([{ MODE: "safe" }]);
		expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
			[placeId("done")]: ["a"],
		});
	});
});

function assertJsonValueSchemasStrict(): void {
	const checkAgentSettled = compile(agentSettledSchema);
	const checkHumanDecided = compile(humanDecidedSchema);
	const checkAgentCfg = compile(agentConfigSchema);
	const checkHumanCfg = compile(humanConfigSchema);
	const checkDelayCfg = compile(delayConfigSchema);
	const checkShellCfg = compile(shellConfigSchema);

	expect(checkAgentSettled.validate({ variant: "ok", value: { nested: [1, "x", null, true] } }).ok).toBe(true);
	expect(checkAgentSettled.validate({ variant: "ok", value: 3n }).ok).toBe(false);
	expect(checkAgentSettled.validate({ variant: "ok", value: undefined }).ok).toBe(false);
	expect(checkHumanDecided.validate({ variant: "ok", value: 3n }).ok).toBe(false);
	expect(checkHumanDecided.validate({ variant: "ok", value: undefined }).ok).toBe(false);
	expect(checkAgentCfg.validate({ prompt: "go", timeoutValue: 3n }).ok).toBe(false);
	expect(checkHumanCfg.validate({ prompt: "go", abortValue: { bad: 3n } }).ok).toBe(false);
	expect(checkDelayCfg.validate({ delayMs: 1, value: 3n }).ok).toBe(false);
	expect(checkDelayCfg.validate({ delayMs: 1, abortValue: Number.NaN }).ok).toBe(false);
	expect(checkShellCfg.validate({ command: "echo", abortValue: { nested: undefined } }).ok).toBe(false);

	// 2c: defineDriver.bind rejects explicit undefined optional properties and non-plain objects (Map/Set/Date)
	// instead of silently treating them as absent or coercing them to {}.
	const lowered = loweredMixed();
	const registry = createDefaultDriverRegistry();
	const clock = createClock();
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "delay", config: { delayMs: 1, variant: undefined } },
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock },
		),
	).toThrow("invalid delay driver config for custom_check");
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "delay", config: { delayMs: 1, value: new Map() } },
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock },
		),
	).toThrow("invalid delay driver config for custom_check");
	// Rejects function and symbol values even under `unknown()` schemas so live references cannot leak into bound tasks.
	const unknownFieldDriver = defineDriver({
		kind: "unknown-field",
		configSchema: obj({ item: unknown() }),
		bind: () => {
			throw new Error("unreachable");
		},
	});
	const firstHandler = lowered.handlers[0];
	if (firstHandler === undefined) {
		throw new Error("expected first handler");
	}
	expect(() => unknownFieldDriver.bind(firstHandler, { item: () => 1 }, { namespace: "uf", clock })).toThrow(
		"invalid unknown-field driver config",
	);
	expect(() => unknownFieldDriver.bind(firstHandler, { item: Symbol("s") }, { namespace: "uf", clock })).toThrow(
		"invalid unknown-field driver config",
	);
	// Single-pass validation+clone prevents a flipping Proxy from returning safe on read 1 and a function on read 2!
	let capturedItem: unknown;
	const captureUnknownDriver = defineDriver<{ readonly item: unknown }>({
		kind: "capture-unknown",
		configSchema: obj({ item: unknown() }),
		bind: (transition, config) => {
			capturedItem = config.item;
			return execution(
				transition,
				defineTask<ExecutionInput, { readonly phase: "done" }, HandlerResult>({
					name: "test.capture.unknown",
					version: 1,
					initial: () => ({ phase: "done" }),
					phases: {
						done: (_running, runtime, callContext) =>
							runtime.commit(
								() => ({
									status: "terminal",
									outcome: { status: "completed", result: { variant: "ok", value: null } },
								}),
								callContext,
							),
					},
					abort: (_running, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				}),
			);
		},
	});
	let reads = 0;
	const flippingProxy = new Proxy(
		{ item: "safe" },
		{
			getOwnPropertyDescriptor: (target, prop) => {
				if (prop === "item") {
					reads += 1;
					return {
						value: reads === 1 ? "safe" : () => "smuggled-fn",
						writable: true,
						enumerable: true,
						configurable: true,
					};
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		},
	);
	captureUnknownDriver.bind(firstHandler, flippingProxy, { namespace: "uf-proxy", clock });
	expect(reads).toBe(1);
	expect(capturedItem).toBe("safe");
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: {
					driver: "delay",
					config: Object.defineProperty({ delayMs: 1 }, "variant", { value: undefined }),
				},
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock },
		),
	).toThrow("invalid delay driver config for custom_check");
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: {
					driver: "agent",
					config: Object.defineProperty({ prompt: "x" }, "timeoutMs", { value: 100, enumerable: false }),
				},
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock, agentPort: scriptedAgentPort() },
		),
	).toThrow("invalid agent driver config for custom_check");
	const cyclicCfg: Record<string, unknown> = { delayMs: 1 };
	cyclicCfg.value = cyclicCfg;
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "delay", config: cyclicCfg },
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock },
		),
	).toThrow("invalid delay driver config for custom_check");
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "delay", config: { delayMs: 1, value: { nested: new Set() } } },
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			registry,
			{ clock },
		),
	).toThrow("invalid delay driver config for custom_check");

	// 1b: Rejects arrays with symbol keys, extra hidden properties, sparse holes, or index getters.
	assertBadArrayConfigsRejected(lowered, registry, clock);
}

function assertBadArrayConfigsRejected(
	lowered: LoweredNet,
	registry: ReturnType<typeof createDefaultDriverRegistry>,
	clock: ReturnType<typeof createClock>,
): void {
	const withSymbol: string[] = ["a"];
	Reflect.set(withSymbol, Symbol("extra"), 1);
	const withHidden = Object.defineProperty(["a"], "hidden", { value: undefined });
	const withGetter: string[] = [];
	Object.defineProperty(withGetter, 0, { get: () => "boom", enumerable: true });
	const sparse: string[] = [];
	sparse.length = 2;
	class SpoofedArray extends Array<string> {
		override [Symbol.iterator](): ArrayIterator<string> {
			return ["spoofed"].values();
		}
	}
	const subclassed = new SpoofedArray("a");
	for (const badArgs of [withSymbol, withHidden, withGetter, sparse, subclassed]) {
		expect(() =>
			bindLoweredNet(
				lowered,
				{
					custom_check: { driver: "shell", config: { command: "echo", args: badArgs } },
					finish: { driver: "delay", config: { delayMs: 1 } },
				},
				registry,
				{ clock, shellRunner: { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) } },
			),
		).toThrow("invalid shell driver config for custom_check");
	}
}

function assertBytesAndSharedDagSnapshot(transition: LoweredNet["handlers"][number]): void {
	let capturedBytes: Uint8Array | undefined;
	let capturedDag: { readonly left: unknown; readonly right: unknown } | undefined;
	const byteDriver = defineDriver({
		kind: "bytes-driver",
		configSchema: obj({
			data: bytes(),
			left: obj({ tag: str() }),
			right: obj({ tag: str() }),
		}),
		bind: (tr, config) => {
			capturedBytes = config.data;
			capturedDag = { left: config.left, right: config.right };
			return execution(
				tr,
				defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
					name: `test.bytes:${tr.id}`,
					version: 1,
					initial: () => ({ phase: "x" }),
					phases: {
						x: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					},
					abort: (_task, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				}),
			);
		},
	});
	const inputBytes = new Uint8Array([1, 2, 3]);
	const sharedBranch = { tag: "shared" };
	byteDriver.bind(
		transition,
		{ data: inputBytes, left: sharedBranch, right: sharedBranch },
		{ namespace: "b", clock: createClock() },
	);
	inputBytes[0] = 99;
	sharedBranch.tag = "mutated";
	expect(capturedBytes).toBeInstanceOf(Uint8Array);
	expect(Array.from(capturedBytes ?? [])).toStrictEqual([1, 2, 3]);
	expect(capturedDag?.left).toBe(capturedDag?.right);
	expect(capturedDag?.left).toStrictEqual({ tag: "shared" });
}

function assertDeepDagSnapshot(transition: LoweredNet["handlers"][number]): void {
	const leaf: { tag: string } = { tag: "orig" };
	let dag: Record<string, unknown> = leaf;
	for (let depth = 0; depth < 20; depth += 1) {
		dag = { left: dag, right: dag };
	}
	const dagSchema = recursive<unknown>("test.dag-node", (self) =>
		union([obj({ tag: str() }), obj({ left: self, right: self })]),
	);
	let captured: unknown;
	const dagDriver = defineDriver({
		kind: "dag-driver",
		configSchema: obj({ root: dagSchema }),
		bind: (tr, config) => {
			captured = config.root;
			return execution(
				tr,
				defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
					name: `test.dag:${tr.id}`,
					version: 1,
					initial: () => ({ phase: "x" }),
					phases: {
						x: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					},
					abort: (_task, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				}),
			);
		},
	});
	dagDriver.bind(transition, { root: dag }, { namespace: "dag", clock: createClock() });
	leaf.tag = "mutated";
	let cursor: unknown = captured;
	for (let depth = 0; depth < 20; depth += 1) {
		cursor = stepSharedDagNode(cursor);
	}
	expect(cursor).toStrictEqual({ tag: "orig" });
}

function stepSharedDagNode(node: unknown): unknown {
	if (typeof node !== "object" || node === null) {
		throw new Error("expected DAG node object");
	}
	if (!("left" in node) || !("right" in node)) {
		throw new Error("expected left and right DAG branches");
	}
	expect(node.left).toBe(node.right);
	return node.left;
}

function assertManualDriverValidationAndExtensionConflicts(sharedExt: ReturnType<typeof defineExtension>): void {
	const lowered = loweredMixed();
	const clock = createClock();
	// 1. Manually constructed open-schema DriverExtension rejected at register time.
	const openManual: DriverExtension = {
		kind: "manual-open",
		configSchema: obj({ x: str() }, { open: true }),
		bind: () => {
			throw new Error("unreachable");
		},
	};
	expect(() => createDefaultDriverRegistry().register(openManual)).toThrow(
		'driver "manual-open" configSchema must use closed objects',
	);

	// 2. Manually constructed closed-schema DriverExtension validates config before bindDriverHandler calls bind().
	let manualBindCalls = 0;
	const closedManual: DriverExtension = {
		kind: "manual-closed",
		configSchema: obj({ tag: str({ minLength: 1 }) }),
		bind: (transition) => {
			manualBindCalls += 1;
			return execution(
				transition,
				defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
					name: `test.manual:${transition.id}`,
					version: 1,
					initial: () => ({ phase: "x" }),
					phases: {
						x: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					},
					abort: (_task, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				}),
			);
		},
	};
	const regWithManual = createDefaultDriverRegistry().register(closedManual);
	expect(() =>
		bindLoweredNet(
			lowered,
			{
				custom_check: { driver: "manual-closed", config: { tag: 123 } },
				finish: { driver: "delay", config: { delayMs: 1 } },
			},
			regWithManual,
			{ clock },
		),
	).toThrow("invalid manual-closed driver config for custom_check");
	expect(manualBindCalls).toBe(0);
	assertDirectManualDriverBindValidation(regWithManual, lowered, clock, () => manualBindCalls);

	// 3. Same Extension identity deduplicates; distinct Extension objects sharing a name throw!
	assertExtensionIdentityVsConflict(lowered, clock, sharedExt);
}

function assertDirectManualDriverBindValidation(
	registry: ReturnType<typeof createDefaultDriverRegistry>,
	lowered: LoweredNet,
	clock: ReturnType<typeof createClock>,
	getBindCalls: () => number,
): void {
	const handler = lowered.handlers[0];
	const fromGet = registry.get("manual-closed");
	const fromList = registry.list().find((driver) => driver.kind === "manual-closed");
	if (handler === undefined || fromGet === undefined || fromList === undefined) {
		throw new Error("expected custom_check handler and registered manual-closed driver");
	}
	expect(() => fromGet.bind(handler, { tag: 123 }, { namespace: "m-get", clock })).toThrow(
		"invalid manual-closed driver config for custom_check",
	);
	expect(() => fromList.bind(handler, { tag: 123 }, { namespace: "m-list", clock })).toThrow(
		"invalid manual-closed driver config for custom_check",
	);
	expect(getBindCalls()).toBe(0);
	fromGet.bind(handler, { tag: "ok" }, { namespace: "m-ok", clock });
	expect(getBindCalls()).toBe(1);
}

function assertExtensionIdentityVsConflict(
	lowered: LoweredNet,
	clock: ReturnType<typeof createClock>,
	sharedExt: ReturnType<typeof defineExtension>,
): void {
	const makeStub = (kind: string, ext: ReturnType<typeof defineExtension>): DriverExtension =>
		defineDriver({
			kind,
			configSchema: obj({}),
			extension: ext,
			bind: (transition) =>
				execution(
					transition,
					defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
						name: `test.${kind}:${transition.id}`,
						version: 1,
						initial: () => ({ phase: "x" }),
						phases: {
							x: (_task, runtime, callContext) =>
								runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
						},
						abort: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					}),
				),
		});

	const d1 = makeStub("ext-a", sharedExt);
	const d2Same = makeStub("ext-b", sharedExt);
	const sameReg = createDefaultDriverRegistry().register(d1).register(d2Same);
	expect(sameReg.extensions()).toStrictEqual([sharedExt]);
	const sameBound = bindLoweredNet(
		lowered,
		{ custom_check: { driver: "ext-a", config: {} }, finish: { driver: "ext-b", config: {} } },
		sameReg,
		{ clock },
	);
	expect(sameBound.extensions).toStrictEqual([sharedExt]);

	const conflictingExt = defineExtension({ name: sharedExt.name });
	const d2Conflict = makeStub("ext-conflict", conflictingExt);
	const conflictReg = createDefaultDriverRegistry().register(d1).register(d2Conflict);
	expect(() => conflictReg.extensions()).toThrow(`conflicting driver extensions share name "${sharedExt.name}"`);
	expect(() =>
		bindLoweredNet(
			lowered,
			{ custom_check: { driver: "ext-a", config: {} }, finish: { driver: "ext-conflict", config: {} } },
			conflictReg,
			{ clock },
		),
	).toThrow(`conflicting driver extensions share name "${sharedExt.name}"`);
}

function assertUnsupportedAnchorKeywordsAndDiamondDagPerformance(): void {
	const unsupportedCases: readonly { readonly kind: string; readonly schema: Schema; readonly pattern: RegExp }[] = [
		{
			kind: "reject-anchor",
			schema: { type: "object", additionalProperties: false, $defs: { a: { $anchor: "a", type: "string" } } },
			pattern: /\$anchor, \$dynamicAnchor, or \$dynamicRef/,
		},
		{
			kind: "reject-dynamic-anchor",
			schema: {
				type: "object",
				additionalProperties: false,
				$defs: { a: { $dynamicAnchor: "dyn", type: "string" } },
			},
			pattern: /\$anchor, \$dynamicAnchor, or \$dynamicRef/,
		},
		{
			kind: "reject-dynamic-ref",
			schema: { type: "object", additionalProperties: false, properties: { x: { $dynamicRef: "#dyn" } } },
			pattern: /\$anchor, \$dynamicAnchor, or \$dynamicRef/,
		},
		{
			kind: "reject-non-pointer-fragment",
			schema: { type: "object", additionalProperties: false, properties: { x: { $ref: "#myAnchor" } } },
			pattern: /non-pointer fragment \$ref/,
		},
		{
			kind: "reject-malformed-percent-fragment",
			schema: { type: "object", additionalProperties: false, properties: { x: { $ref: "#%E0%A4%A" } } },
			pattern: /non-pointer fragment \$ref/,
		},
		{
			kind: "reject-unresolved-ref",
			schema: { type: "object", additionalProperties: false, properties: { x: { $ref: "#/$defs/missing" } } },
			pattern: /unresolved \$ref/,
		},
	];
	for (const item of unsupportedCases) {
		expect(() =>
			defineDriver({
				kind: item.kind,
				configSchema: item.schema,
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow(item.pattern);
	}

	// Mutually recursive guarded objects with distinct $id scopes must terminate via (activeRoot, node) without stack overflow!
	const mutualIdSchema: Schema = {
		$id: "a.json",
		type: "object",
		additionalProperties: false,
		properties: { b: { $ref: "b.json" } },
		$defs: {
			b: {
				$id: "b.json",
				type: "object",
				additionalProperties: false,
				properties: { a: { $ref: "a.json" } },
			},
		},
	};
	expect(
		defineDriver({
			kind: "mutual-distinct-id",
			configSchema: mutualIdSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}).kind,
	).toBe("mutual-distinct-id");

	// Valid relative URI resolution across sibling/parent directories (`sub/entry.json` -> `val.json` vs `../val.json`).
	const relativeUriSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: {
					localVal: { $id: "val.json", type: "number" },
				},
				properties: {
					local: { $ref: "val.json" },
					parent: { $ref: "../val.json" },
				},
			},
		},
		properties: {
			nested: { $ref: "sub/entry.json" },
		},
	};
	expect(
		defineDriver({
			kind: "relative-subdir-uris",
			configSchema: relativeUriSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}).kind,
	).toBe("relative-subdir-uris");

	// 3b: Reusing the exact same schema object reference across distinct $id base URIs MUST be rejected
	// (pi-schema caches compiled checks by object identity, so cross-base reuse can leak an open validator).
	const sharedRef: Schema = { $ref: "val.json" };
	const sharedOrderClosedSchema: Schema = {
		type: "object",
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json", type: "string" } },
				properties: { shared: sharedRef },
			},
		},
		additionalProperties: sharedRef,
		properties: { sub: { $ref: "sub/entry.json" } },
	};
	expect(() =>
		defineDriver({
			kind: "shared-ref-cross-base-indexed",
			configSchema: sharedOrderClosedSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "shared-ref-cross-base-indexed" configSchema must not reuse a schema object across distinct $id base URIs',
	);

	const sharedRefOpen: Schema = { $ref: "val.json" };
	const sharedOrderOpenSchema: Schema = {
		type: "object",
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json" } },
				properties: { firstCompiled: sharedRefOpen },
			},
		},
		properties: { sub: { $ref: "sub/entry.json" } },
		additionalProperties: sharedRefOpen,
	};
	expect(() =>
		defineDriver({
			kind: "shared-ref-cross-base-open-leak",
			configSchema: sharedOrderOpenSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "shared-ref-cross-base-open-leak" configSchema must not reuse a schema object across distinct $id base URIs',
	);

	const sharedUnindexedRef: Schema = { $ref: "val.json" };
	const sharedUnindexedCrossBaseSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json" } },
				properties: { a: { $ref: "https://json-schema.invalid/root.json#/custom/ref" } },
			},
		},
		custom: { ref: sharedUnindexedRef },
		properties: {
			sub: { $ref: "sub/entry.json" },
			b: { $ref: "#/custom/ref" },
		},
	};
	// Note: resolving "#/custom/ref" from both root and sub carries root.json base, whereas placing the exact same
	// shared object under two unindexed branches with different relative $ids visits it under two distinct bases!
	expect(
		defineDriver({
			kind: "shared-ref-same-target-base",
			configSchema: sharedUnindexedCrossBaseSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}).kind,
	).toBe("shared-ref-same-target-base");

	const sharedUnindexedChild: Schema = { $ref: "val.json" };
	const sharedUnindexedDistinctBasesSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json" } },
			},
		},
		custom: {
			fromRoot: { properties: { x: sharedUnindexedChild }, additionalProperties: false },
			fromSub: { $id: "sub/unindexed.json", properties: { y: sharedUnindexedChild }, additionalProperties: false },
		},
		properties: {
			a: { $ref: "#/custom/fromRoot" },
			b: { $ref: "#/custom/fromSub" },
		},
	};
	expect(() =>
		defineDriver({
			kind: "shared-unindexed-distinct-bases",
			configSchema: sharedUnindexedDistinctBasesSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "shared-unindexed-distinct-bases" configSchema must not reuse a schema object across distinct $id base URIs',
	);

	// 1d: Shared object indexed under sub/entry.json AND reached via unindexed #/custom/ref from root MUST be rejected!
	const mixedIndexedUnindexedRef: Schema = { $ref: "val.json" };
	const mixedIndexedUnindexedSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			rootVal: { $id: "val.json", type: "string" },
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json" } },
				properties: { indexedSide: mixedIndexedUnindexedRef },
			},
		},
		custom: { ref: mixedIndexedUnindexedRef },
		properties: {
			sub: { $ref: "sub/entry.json" },
			rootPointerSide: { $ref: "#/custom/ref" },
		},
	};
	expect(() =>
		defineDriver({
			kind: "shared-mixed-indexed-unindexed",
			configSchema: mixedIndexedUnindexedSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "shared-mixed-indexed-unindexed" configSchema must not reuse a schema object across distinct $id base URIs',
	);

	// 1c: Root-unconstrained schemas (unknown(), {}, root $ref to {}, root union with unknown()) MUST be rejected,
	// and 1d: malformed `enum` (both standalone and combined with `type: "string"`, at root or inside properties) MUST be rejected!
	const unconstrainedRoots: readonly { readonly kind: string; readonly schema: Schema; readonly message: string }[] = [
		{
			kind: "root-unknown",
			schema: unknown(),
			message: 'driver "root-unknown" configSchema must use closed objects',
		},
		{ kind: "root-empty-obj", schema: {}, message: 'driver "root-empty-obj" configSchema must use closed objects' },
		{
			kind: "root-ref-to-open",
			schema: { $defs: { open: {} }, $ref: "#/$defs/open" },
			message: 'driver "root-ref-to-open" configSchema must use closed objects',
		},
		{
			kind: "root-union-with-unknown",
			schema: union([obj({ tag: str() }), unknown()]),
			message: 'driver "root-union-with-unknown" configSchema must use closed objects',
		},
		{
			kind: "malformed-enum-string",
			schema: { type: "object", additionalProperties: { enum: "a" } },
			message: 'driver "malformed-enum-string" configSchema must use closed objects',
		},
		{
			kind: "malformed-enum-empty",
			schema: { type: "object", additionalProperties: { enum: [] } },
			message: 'driver "malformed-enum-empty" configSchema must use closed objects',
		},
		{
			kind: "root-malformed-enum",
			schema: { enum: "a" },
			message: 'driver "root-malformed-enum" configSchema enum must be a non-empty array',
		},
		{
			kind: "root-typed-malformed-enum",
			schema: { type: "string", enum: "a" },
			message: 'driver "root-typed-malformed-enum" configSchema enum must be a non-empty array',
		},
		{
			kind: "prop-typed-malformed-enum",
			schema: { type: "object", additionalProperties: false, properties: { x: { type: "string", enum: "a" } } },
			message: 'driver "prop-typed-malformed-enum" configSchema enum must be a non-empty array',
		},
		{
			kind: "root-typed-empty-enum",
			schema: { type: "string", enum: [] },
			message: 'driver "root-typed-empty-enum" configSchema enum must be a non-empty array',
		},
	];
	for (const entry of unconstrainedRoots) {
		expect(() =>
			defineDriver({
				kind: entry.kind,
				configSchema: entry.schema,
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow(entry.message);
	}

	assertNonEnumerableSchemasAndGetterEnv();

	// 2a: Unconstrained schemas inside patternProperties MUST be rejected while typed patternProperties remain allowed!
	for (const openPattern of [{ "^": {} }, { "^": true }] as const) {
		expect(() =>
			defineDriver({
				kind: "open-pattern-properties",
				configSchema: {
					type: "object",
					additionalProperties: false,
					patternProperties: openPattern,
				},
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow('driver "open-pattern-properties" configSchema must use closed objects');
	}
	expect(
		defineDriver({
			kind: "typed-pattern-properties",
			configSchema: {
				type: "object",
				additionalProperties: false,
				patternProperties: { "^x-": { type: "string" } },
			},
			bind: () => {
				throw new Error("unreachable");
			},
		}).kind,
	).toBe("typed-pattern-properties");

	// 3a: Unindexed pointer target combining relative $id with unevaluatedProperties/unevaluatedItems MUST be rejected
	// (pi-schema 1.7.0 double-applies baseFor -> sub/sub/val.json).
	const unindexedUnevaluatedPropsSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: {
					localVal: { $id: "val.json", type: "string" },
					nested: {
						$id: "sub/entry.json",
						type: "object",
						additionalProperties: false,
						$defs: { openVal: { $id: "val.json" } },
					},
				},
			},
		},
		custom: {
			$id: "sub/entry.json",
			type: "object",
			unevaluatedProperties: false,
			additionalProperties: { $ref: "val.json" },
		},
		properties: { p: { $ref: "#/custom" } },
	};
	expect(() =>
		defineDriver({
			kind: "unindexed-id-unevaluated-props",
			configSchema: unindexedUnevaluatedPropsSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "unindexed-id-unevaluated-props" configSchema must not combine unindexed $id with unevaluatedProperties or unevaluatedItems',
	);

	const unindexedUnevaluatedItemsSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json", type: "string" } },
			},
		},
		custom: {
			$id: "sub/entry.json",
			type: "array",
			unevaluatedItems: false,
			items: { $ref: "val.json" },
		},
		properties: { p: { $ref: "#/custom" } },
	};
	expect(() =>
		defineDriver({
			kind: "unindexed-id-unevaluated-items",
			configSchema: unindexedUnevaluatedItemsSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}),
	).toThrow(
		'driver "unindexed-id-unevaluated-items" configSchema must not combine unindexed $id with unevaluatedProperties or unevaluatedItems',
	);

	// 3c: Valid unindexed pointer target `{ $id: "sub/entry.json", $ref: "val.json" }` (with valid sub/val.json)
	// must NOT double-apply $id during cycle checking and must register cleanly!
	const validUnindexedRelativeIdRefSchema: Schema = {
		type: "object",
		additionalProperties: false,
		$defs: {
			sub: {
				$id: "sub/entry.json",
				type: "object",
				additionalProperties: false,
				$defs: { localVal: { $id: "val.json", type: "string" } },
			},
		},
		custom: {
			$id: "sub/entry.json",
			$ref: "val.json",
		},
		properties: { p: { $ref: "#/custom" } },
	};
	expect(
		defineDriver({
			kind: "valid-unindexed-relative-id-ref",
			configSchema: validUnindexedRelativeIdRefSchema,
			bind: () => {
				throw new Error("unreachable");
			},
		}).kind,
	).toBe("valid-unindexed-relative-id-ref");

	// 18-level shared-$defs diamond DAG must register in linear O(V+E) time (< 100ms, vs ~1.5s unmemoized).
	const defs: Record<string, Schema> = { d18: { type: "string" } };
	for (let level = 17; level >= 0; level -= 1) {
		const nextRef = `#/$defs/d${String(level + 1)}`;
		defs[`d${String(level)}`] = { anyOf: [{ $ref: nextRef }, { $ref: nextRef }] };
	}
	const diamondSchema: Schema = {
		type: "object",
		$defs: defs,
		properties: { root: { $ref: "#/$defs/d0" } },
		additionalProperties: { $ref: "#/$defs/d0" },
	};
	const startedAt = performance.now();
	const registered = defineDriver({
		kind: "diamond-18",
		configSchema: diamondSchema,
		bind: () => {
			throw new Error("unreachable");
		},
	});
	const elapsedMs = performance.now() - startedAt;
	expect(registered.kind).toBe("diamond-18");
	expect(elapsedMs).toBeLessThan(100);
}

function assertNonEnumerableSchemasAndGetterEnv(): void {
	// 2d: Non-enumerable own properties on schema objects (both at root and inside properties) MUST be rejected!
	const nonEnumRoot: Record<string, unknown> = {};
	Object.defineProperty(nonEnumRoot, "enum", { value: ["a"], enumerable: false });
	const nonEnumProp: Record<string, unknown> = {};
	Object.defineProperty(nonEnumProp, "enum", { value: ["a"], enumerable: false });
	for (const [kind, schema] of [
		["non-enum-root", nonEnumRoot],
		["non-enum-prop", { type: "object", additionalProperties: false, properties: { x: nonEnumProp } }],
	] as const) {
		expect(() =>
			defineDriver({
				kind,
				configSchema: schema,
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow(`driver "${kind}" configSchema must not contain non-enumerable property "enum"`);
	}

	// 2f: Non-plain prototype on schema object (e.g. inherited getter) MUST be rejected!
	class CustomProtoSchema {
		readonly [key: string]: unknown;
		readonly #type = "string";
		get type(): string {
			return this.#type;
		}
	}
	const customProtoSchema: Schema = new CustomProtoSchema();
	for (const [kind, schema] of [
		["custom-proto-root", customProtoSchema],
		["custom-proto-addl", { type: "object", additionalProperties: customProtoSchema }],
	] as const) {
		expect(() =>
			defineDriver({
				kind,
				configSchema: schema,
				bind: () => {
					throw new Error("unreachable");
				},
			}),
		).toThrow(`driver "${kind}" configSchema must use plain objects`);
	}

	// 2c: bindLoweredNet preserves prototype getters on BindDriverEnv instances!
	class GetterDriverEnv {
		readonly #namespace = "getter-env-ns";
		readonly #clock = createClock(0);
		readonly #port = scriptedAgentPort();
		readonly #runner = { run: () => Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" }) };
		get namespace(): string {
			return this.#namespace;
		}
		get clock(): Clock {
			return this.#clock;
		}
		get agentPort(): ReturnType<typeof scriptedAgentPort> {
			return this.#port;
		}
		get shellRunner(): {
			readonly run: () => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
		} {
			return this.#runner;
		}
	}
	const getterEnv = new GetterDriverEnv();
	const getterBound = bindLoweredNet(
		loweredMixed(),
		{
			custom_check: { driver: "agent", config: { prompt: "Go {{x}}" } },
			finish: { driver: "shell", config: { command: "echo", args: ["{{x}}"] } },
		},
		createDefaultDriverRegistry(),
		getterEnv,
	);
	expect(getterBound.executions).toHaveLength(2);
	assertDeepNestedDelayConfigThrowsTypeError(loweredMixed().handlers[0]);
}

function assertDeepNestedDelayConfigThrowsTypeError(transition: LoweredNet["handlers"][number] | undefined): void {
	if (transition === undefined) {
		throw new Error("expected transition for deep delay config test");
	}
	// 2c: 10,000-level nested array in delay driver config throws clean TypeError (not RangeError stack overflow).
	let deepValue: unknown = "leaf";
	for (let depth = 0; depth < 10_000; depth += 1) {
		deepValue = [deepValue];
	}
	expect(() =>
		delayDriver.bind(transition, { delayMs: 10, value: deepValue }, { namespace: "deep", clock: createClock() }),
	).toThrow(TypeError);
	expect(() =>
		delayDriver.bind(transition, { delayMs: 10, value: deepValue }, { namespace: "deep", clock: createClock() }),
	).toThrow("invalid delay driver config");
	assertDeepDagDelayConfigThrowsTypeError(transition);
}

function assertDeepDagDelayConfigThrowsTypeError(transition: LoweredNet["handlers"][number]): void {
	let sharedSubtree: unknown = "leaf";
	for (let depth = 0; depth < 40; depth += 1) {
		sharedSubtree = { next: sharedSubtree };
	}
	let deepBranch: unknown = sharedSubtree;
	for (let depth = 0; depth < 30; depth += 1) {
		deepBranch = { next: deepBranch };
	}
	expect(() =>
		delayDriver.bind(
			transition,
			{ delayMs: 10, value: { shallow: sharedSubtree, deep: deepBranch } },
			{ namespace: "deep-dag", clock: createClock() },
		),
	).toThrow(TypeError);
	assertSharedUint8ArrayDepthBoundary(transition);
}

function wrapNestedNext(levels: number, inner: unknown): unknown {
	let current = inner;
	for (let depth = 0; depth < levels; depth += 1) {
		current = { next: current };
	}
	return current;
}

function assertSharedUint8ArrayDepthBoundary(transition: LoweredNet["handlers"][number]): void {
	// 2b: Shared { leaf: Uint8Array } branch must accept at depth 64 and reject at depth 65 in BOTH property orders!
	const nodeSchema = recursive<unknown>("test.uint8-depth-node", (self) =>
		union([obj({ leaf: bytes() }), obj({ next: self })]),
	);
	const bytesDepthDriver = defineDriver({
		kind: "bytes-depth-driver",
		configSchema: obj({ shallow: nodeSchema, deep: nodeSchema }),
		bind: (tr) =>
			execution(
				tr,
				defineTask<ExecutionInput, { readonly phase: "x" }, HandlerResult>({
					name: `test.bytes-depth:${tr.id}`,
					version: 1,
					initial: () => ({ phase: "x" }),
					phases: {
						x: (_task, runtime, callContext) =>
							runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
					},
					abort: (_task, runtime, callContext) =>
						runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), callContext),
				}),
			),
	});
	const sharedBranch = { leaf: new Uint8Array([1, 2, 3]) };
	const env = { namespace: "bytes-depth", clock: createClock() };
	const depth64 = wrapNestedNext(62, sharedBranch);
	const depth65 = wrapNestedNext(63, sharedBranch);
	expect(() => bytesDepthDriver.bind(transition, { shallow: sharedBranch, deep: depth64 }, env)).not.toThrow();
	expect(() => bytesDepthDriver.bind(transition, { deep: depth64, shallow: sharedBranch }, env)).not.toThrow();
	expect(() => bytesDepthDriver.bind(transition, { shallow: sharedBranch, deep: depth65 }, env)).toThrow(TypeError);
	expect(() => bytesDepthDriver.bind(transition, { deep: depth65, shallow: sharedBranch }, env)).toThrow(TypeError);
}
