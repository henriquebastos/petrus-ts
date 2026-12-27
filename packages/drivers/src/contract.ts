import type { Extension, SignalToken } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";
import type { LoweredNet } from "@petrus/net-text";
import { isSourceTransition } from "@petrus/petri-net";
import type { Clock, Execution, HandlerTransition, RuntimeOptions } from "@petrus/runtime";
import type { ArtifactStore } from "./artifacts.ts";
import type { AgentPort, ShellRunner } from "./ports.ts";
import { isEnumerableDataDescriptor, isPlainDenseArray, isPlainRecord } from "./variants.ts";

/** Runtime seams and naming context provided when binding a driver to a handler transition. */
export type DriverEnv = {
	/** Unique prefix for driver task names in the Harness registry. */
	readonly namespace: string;
	/** Shared Harness clock seam. */
	readonly clock: Clock;
	/** Agent dispatch seam required by the built-in `agent` driver. */
	readonly agentPort?: AgentPort;
	/** Shell execution seam required by the built-in `shell` driver. */
	readonly shellRunner?: ShellRunner;
	/** Optional artifact store override; defaults to durable `ArtifactDoc` writes inside task transactions. */
	readonly artifacts?: ArtifactStore;
};

/** Environment accepted by `bindLoweredNet`; `namespace` defaults to `lowered.name` when omitted. */
export type BindDriverEnv = Omit<DriverEnv, "namespace"> & {
	readonly namespace?: string;
};

/** Typed driver definition passed to `defineDriver` to build a schema-validated `DriverExtension`. */
export type DriverDefinition<TConfig> = {
	readonly kind: string;
	readonly configSchema: Schema<TConfig>;
	readonly signals?: readonly SignalToken<unknown>[];
	readonly extension?: Extension;
	readonly bind: (transition: HandlerTransition, config: TConfig, env: DriverEnv) => Execution;
};

/** Extensible driver contract validated with `@earendil-works/pi-schema`. */
export type DriverExtension = {
	readonly kind: string;
	readonly configSchema: Schema;
	readonly signals?: readonly SignalToken<unknown>[];
	readonly extension?: Extension;
	readonly bind: (transition: HandlerTransition, config: unknown, env: DriverEnv) => Execution;
};

/** Immutable registry of reusable drivers keyed by `kind`. */
export type DriverRegistry = {
	/** Returns the driver registered under `kind`, or `undefined` when absent. */
	readonly get: (kind: string) => DriverExtension | undefined;
	/** Lists all registered drivers in registration order. */
	readonly list: () => readonly DriverExtension[];
	/** Returns a new registry with `driver` added; throws if `driver.kind` is empty or already registered. */
	readonly register: (driver: DriverExtension) => DriverRegistry;
	/** Collects optional Pi Durable extensions declared by registered drivers, deduplicated by name. */
	readonly extensions: () => readonly Extension[];
	/** Collects signal tokens declared by registered drivers. */
	readonly signals: () => readonly SignalToken<unknown>[];
};

/** Binding for one declarative handler transition: either a registered driver config or a custom `Execution`. */
export type HandlerBinding =
	| {
			readonly driver: string;
			readonly config: unknown;
			readonly execution?: never;
	  }
	| {
			readonly execution: Execution | ((transition: HandlerTransition) => Execution);
			readonly driver?: never;
			readonly config?: never;
	  };

/** Result of `bindLoweredNet`, ready to plug into `@petrus/runtime`'s `createRuntime`. */
export type BoundNet = {
	readonly net: RuntimeOptions["net"];
	readonly executions: readonly Execution[];
	/** Additional Pi Durable extensions declared by drivers used in this binding, deduplicated by name. */
	readonly extensions: readonly Extension[];
};

const schemaChildKeywords = [
	"items",
	"prefixItems",
	"additionalItems",
	"contains",
	"unevaluatedItems",
	"unevaluatedProperties",
	"propertyNames",
	"contentSchema",
	"anyOf",
	"oneOf",
	"allOf",
	"not",
	"if",
	"then",
	"else",
] as const;
const schemaMapKeywords = [
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$defs",
	"definitions",
] as const;
const implicitObjectKeywords = [
	"properties",
	"patternProperties",
	"required",
	"minProperties",
	"maxProperties",
	"dependentRequired",
	"dependentSchemas",
	"additionalProperties",
	"propertyNames",
	"dependencies",
	"unevaluatedProperties",
] as const;

const compiledDriverSchemas = new WeakMap<DriverExtension, ReturnType<typeof compile>>();
const selfValidatingDrivers = new WeakSet<DriverExtension>();

/**
 * Compiles `definition.configSchema` once, rejects open object schemas, and builds a `DriverExtension`
 * that validates and snapshots configs on `bind` so caller mutations cannot affect bound tasks.
 */
export function defineDriver<TConfig>(definition: DriverDefinition<TConfig>): DriverExtension {
	if (definition.kind === "") {
		throw new TypeError("driver kind must be non-empty");
	}
	validateDriverSchema(definition.kind, definition.configSchema);
	const validator = compile(definition.configSchema);
	const driver: DriverExtension = {
		kind: definition.kind,
		configSchema: definition.configSchema,
		...(definition.signals !== undefined ? { signals: definition.signals } : {}),
		...(definition.extension !== undefined ? { extension: definition.extension } : {}),
		bind: (transition, rawConfig, env) => {
			const parsed = validateConfigWith(definition.kind, transition.id, validator, rawConfig);
			return definition.bind(transition, parsed, env);
		},
	};
	compiledDriverSchemas.set(driver, validator);
	selfValidatingDrivers.add(driver);
	return driver;
}

const INVALID_CONFIG_VALUE = Symbol("invalid-config-value");
const MAX_CONFIG_DEPTH = 64;

function validateConfigWith<TConfig>(
	kind: string,
	transitionId: string,
	validator: ReturnType<typeof compile<Schema<TConfig>>>,
	rawConfig: unknown,
): TConfig {
	const snapshot = cloneValidatedConfig(rawConfig);
	if (snapshot === INVALID_CONFIG_VALUE) {
		throw new TypeError(
			`invalid ${kind} driver config for ${transitionId}: non-plain object, function, symbol, explicit undefined property, or nesting depth limit (${String(MAX_CONFIG_DEPTH)})`,
		);
	}
	const parsed = validator.validate(snapshot);
	if (!parsed.ok) {
		const details = parsed.errors.map((error) => `${error.path || "<root>"}: ${error.message}`).join("; ");
		throw new TypeError(`invalid ${kind} driver config for ${transitionId}: ${details}`);
	}
	return parsed.value;
}

/** Creates an immutable `DriverRegistry` containing `initial` drivers, rejecting empty or duplicate kinds. */
export function createDriverRegistry(initial: readonly DriverExtension[] = []): DriverRegistry {
	const map = new Map<string, DriverExtension>();
	for (const driver of initial) {
		insertDriver(map, driver);
	}
	return buildRegistry(map);
}

/**
 * Bridges `LoweredNet.{net, handlers}` from `@petrus/net-text` into `RuntimeOptions.{net, executions}`
 * for `@petrus/runtime`'s `createRuntime`, validating that every handler has a binding, no unknown bindings
 * exist, and every bound execution preserves the exact lowered `HandlerTransition` reference.
 */
export function bindLoweredNet(
	lowered: Pick<LoweredNet, "name" | "net" | "handlers">,
	bindings: Readonly<Record<string, HandlerBinding>>,
	registry: DriverRegistry,
	env: BindDriverEnv,
): BoundNet {
	const resolvedEnv = resolveDriverEnv(env, lowered.name);
	const consumingHandlers = lowered.handlers.filter((handler) => !isSourceTransition(handler));
	const sourceIds = new Set<string>(lowered.handlers.filter(isSourceTransition).map((handler) => handler.id));
	checkBindingsCoverage(consumingHandlers, sourceIds, bindings);
	const executions: Execution[] = [];
	const usedExtensions = new Map<string, Extension>();
	for (const handler of consumingHandlers) {
		const binding = bindings[handler.id];
		if (binding === undefined) {
			throw new Error(`missing binding for handler transition "${handler.id}"`);
		}
		executions.push(bindOneHandler(handler, binding, registry, resolvedEnv, usedExtensions));
	}
	return {
		net: lowered.net,
		executions,
		extensions: [...usedExtensions.values()],
	};
}

function resolveDriverEnv(env: BindDriverEnv, defaultNamespace: string): DriverEnv {
	return {
		namespace: env.namespace ?? defaultNamespace,
		clock: env.clock,
		...optionalDriverPorts(env),
		...(env.artifacts !== undefined ? { artifacts: env.artifacts } : {}),
	};
}

function optionalDriverPorts(env: BindDriverEnv): Pick<DriverEnv, "agentPort" | "shellRunner"> {
	return {
		...(env.agentPort !== undefined ? { agentPort: env.agentPort } : {}),
		...(env.shellRunner !== undefined ? { shellRunner: env.shellRunner } : {}),
	};
}

const sameInstanceSingleKeywords = ["not", "if", "then", "else"] as const;
const sameInstanceArrayKeywords = ["allOf", "anyOf", "oneOf"] as const;

type ResolvedRef = {
	readonly target: unknown;
	readonly activeBase: string;
};

type SchemaCheckState = {
	readonly kind: string;
	readonly resources: ReadonlyMap<string, Record<string, unknown>>;
	readonly baseOf: WeakMap<object, string>;
	readonly firstBaseByNode: WeakMap<object, string>;
	readonly visited: Map<string, WeakSet<object>>;
	readonly cycleDone: Map<string, WeakSet<object>>;
	readonly unconstrained: Map<string, WeakMap<object, boolean>>;
};

const DEFAULT_SCHEMA_BASE = "https://json-schema.invalid/root.json";
const piSchemaSingleKeywords = [
	"additionalProperties",
	"propertyNames",
	"contains",
	"not",
	"if",
	"then",
	"else",
	"unevaluatedProperties",
	"unevaluatedItems",
	"additionalItems",
	"contentSchema",
	"items",
] as const;
const piSchemaMapKeywords = [
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
] as const;
const piSchemaArrayKeywords = ["allOf", "anyOf", "oneOf", "prefixItems", "items"] as const;

function validateDriverSchema(kind: string, schema: unknown): void {
	if (schema === true) {
		throw new TypeError(`driver "${kind}" configSchema must use closed objects (root schema is unconstrained)`);
	}
	if (!isSchemaObject(schema)) {
		return;
	}
	const state = createSchemaCheckState(kind, schema);
	const rootBase = state.baseOf.get(schema) ?? DEFAULT_SCHEMA_BASE;
	assertClosedSchema(kind, schema, state, rootBase);
	if (isUnconstrainedSchema(schema, new Set(), rootBase, state)) {
		throw new TypeError(`driver "${kind}" configSchema must use closed objects (root schema is unconstrained)`);
	}
}

function createSchemaCheckState(kind: string, root: Record<string, unknown>): SchemaCheckState {
	const { resources, baseOf } = indexSchemaResources(kind, root);
	return {
		kind,
		resources,
		baseOf,
		firstBaseByNode: new WeakMap(),
		visited: new Map(),
		cycleDone: new Map(),
		unconstrained: new Map(),
	};
}

function indexSchemaResources(
	kind: string,
	root: Record<string, unknown>,
): {
	readonly resources: ReadonlyMap<string, Record<string, unknown>>;
	readonly baseOf: WeakMap<object, string>;
} {
	const resources = new Map<string, Record<string, unknown>>([[DEFAULT_SCHEMA_BASE, root]]);
	const baseOf = new WeakMap<object, string>();
	indexSchemaNode(kind, root, DEFAULT_SCHEMA_BASE, resources, baseOf);
	return { resources, baseOf };
}

function indexSchemaNode(
	kind: string,
	node: unknown,
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	if (!isSchemaObject(node)) {
		return;
	}
	const existingBase = baseOf.get(node);
	if (existingBase !== undefined) {
		assertConsistentIndexedBase(kind, node, base, existingBase, resources);
		return;
	}
	const nextBase = registerResourceBase(node, base, resources);
	baseOf.set(node, nextBase);
	indexSingleKeywords(kind, node, nextBase, resources, baseOf);
	indexMapKeywords(kind, node, nextBase, resources, baseOf);
	indexArrayKeywords(kind, node, nextBase, resources, baseOf);
}

function assertConsistentIndexedBase(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	base: string,
	existingBase: string,
	resources: ReadonlyMap<string, Record<string, unknown>>,
): void {
	const incomingBase = effectiveBaseForNode(node, base, resources);
	if (incomingBase !== existingBase) {
		throw new TypeError(`driver "${kind}" configSchema must not reuse a schema object across distinct $id base URIs`);
	}
}

function indexSingleKeywords(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	for (const key of piSchemaSingleKeywords) {
		indexSchemaNode(kind, node[key], base, resources, baseOf);
	}
}

function indexMapKeywords(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	for (const key of piSchemaMapKeywords) {
		const map = node[key];
		if (isSchemaObject(map)) {
			indexMapEntries(kind, map, base, resources, baseOf);
		}
	}
}

function indexMapEntries(
	kind: string,
	map: Readonly<Record<string, unknown>>,
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	for (const name of Object.keys(map)) {
		indexSchemaNode(kind, map[name], base, resources, baseOf);
	}
}

function indexArrayKeywords(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	for (const key of piSchemaArrayKeywords) {
		const list = node[key];
		if (Array.isArray(list)) {
			indexArrayEntries(kind, list, base, resources, baseOf);
		}
	}
}

function indexArrayEntries(
	kind: string,
	list: readonly unknown[],
	base: string,
	resources: Map<string, Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	for (const item of list) {
		indexSchemaNode(kind, item, base, resources, baseOf);
	}
}

function registerResourceBase(
	node: Record<string, unknown>,
	base: string,
	resources: Map<string, Record<string, unknown>>,
): string {
	if (typeof node.$id !== "string") {
		return base;
	}
	const doc = documentOfUri(resolveSchemaUri(node.$id, base));
	resources.set(doc, node);
	return doc;
}

function resolveSchemaUri(ref: string, base: string): string {
	try {
		return new URL(ref, base).href;
	} catch {
		return ref.startsWith("#") ? documentOfUri(base) + ref : ref;
	}
}

function documentOfUri(uri: string): string {
	const hash = uri.indexOf("#");
	return hash < 0 ? uri : uri.slice(0, hash);
}

function baseForNode(node: Record<string, unknown>, activeBase: string, baseOf: WeakMap<object, string>): string {
	const indexed = baseOf.get(node);
	if (indexed !== undefined) {
		return indexed;
	}
	return typeof node.$id === "string" ? documentOfUri(resolveSchemaUri(node.$id, activeBase)) : activeBase;
}

function effectiveBaseForNode(
	node: Readonly<Record<string, unknown>>,
	activeBase: string,
	resources: ReadonlyMap<string, Record<string, unknown>>,
): string {
	if (resources.get(activeBase) === node) {
		return activeBase;
	}
	return typeof node.$id === "string" ? documentOfUri(resolveSchemaUri(node.$id, activeBase)) : activeBase;
}

function recordNodeBase(node: Record<string, unknown>, activeBase: string, state: SchemaCheckState): void {
	const incomingBase = effectiveBaseForNode(node, activeBase, state.resources);
	const previousBase = state.firstBaseByNode.get(node);
	if (previousBase === undefined) {
		state.firstBaseByNode.set(node, incomingBase);
		return;
	}
	if (previousBase !== incomingBase) {
		throw new TypeError(
			`driver "${state.kind}" configSchema must not reuse a schema object across distinct $id base URIs`,
		);
	}
}

function baseSet(table: Map<string, WeakSet<object>>, activeBase: string): WeakSet<object> {
	const existing = table.get(activeBase);
	if (existing !== undefined) {
		return existing;
	}
	const created = new WeakSet<object>();
	table.set(activeBase, created);
	return created;
}

function baseBoolMap(table: Map<string, WeakMap<object, boolean>>, activeBase: string): WeakMap<object, boolean> {
	const existing = table.get(activeBase);
	if (existing !== undefined) {
		return existing;
	}
	const created = new WeakMap<object, boolean>();
	table.set(activeBase, created);
	return created;
}

function assertClosedSchema(kind: string, node: unknown, state: SchemaCheckState, activeBase: string): void {
	if (!isSchemaObject(node)) {
		return;
	}
	recordNodeBase(node, activeBase, state);
	assertEnumerableSchemaProperties(state.kind, node);
	const nextBase = baseForNode(node, activeBase, state.baseOf);
	const seen = baseSet(state.visited, nextBase);
	if (seen.has(node)) {
		return;
	}
	seen.add(node);
	assertSupportedSchemaKeywords(kind, node, state);
	assertNoUnguardedCycle(kind, node, new Set(), activeBase, state);
	checkClosedObjectNode(kind, node, nextBase, state);
	followRefInClosedCheck(kind, node, nextBase, state);
	for (const child of childSchemas(node)) {
		assertClosedSchema(kind, child, state, nextBase);
	}
}

function followRefInClosedCheck(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	activeBase: string,
	state: SchemaCheckState,
): void {
	if (typeof node.$ref === "string") {
		const resolved = requireResolvedRef(kind, activeBase, state, node.$ref);
		assertClosedSchema(kind, resolved.target, state, resolved.activeBase);
	}
}

function assertSupportedSchemaKeywords(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	state: SchemaCheckState,
): void {
	assertEnumerableSchemaProperties(kind, node);
	if (hasUnsupportedAnchorKeyword(node)) {
		throw new TypeError(`driver "${kind}" configSchema must not use $anchor, $dynamicAnchor, or $dynamicRef`);
	}
	if (typeof node.$ref === "string" && isNonPointerFragmentRef(node.$ref)) {
		throw new TypeError(`driver "${kind}" configSchema must not use non-pointer fragment $ref`);
	}
	assertValidEnumAndUnevaluated(kind, node, state.baseOf);
}

function assertEnumerableSchemaProperties(kind: string, node: Readonly<Record<string, unknown>>): void {
	if (!isPlainRecord(node)) {
		throw new TypeError(`driver "${kind}" configSchema must use plain objects`);
	}
	for (const key of Object.getOwnPropertyNames(node)) {
		if (!Object.prototype.propertyIsEnumerable.call(node, key)) {
			throw new TypeError(`driver "${kind}" configSchema must not contain non-enumerable property "${key}"`);
		}
	}
}

function assertValidEnumAndUnevaluated(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): void {
	if (Object.hasOwn(node, "enum") && (!Array.isArray(node.enum) || node.enum.length === 0)) {
		throw new TypeError(`driver "${kind}" configSchema enum must be a non-empty array`);
	}
	if (hasUnindexedIdWithUnevaluated(node, baseOf)) {
		throw new TypeError(
			`driver "${kind}" configSchema must not combine unindexed $id with unevaluatedProperties or unevaluatedItems`,
		);
	}
}

function hasUnindexedIdWithUnevaluated(
	node: Readonly<Record<string, unknown>>,
	baseOf: WeakMap<object, string>,
): boolean {
	return (
		typeof node.$id === "string" &&
		!baseOf.has(node) &&
		(node.unevaluatedProperties !== undefined || node.unevaluatedItems !== undefined)
	);
}

function hasUnsupportedAnchorKeyword(node: Readonly<Record<string, unknown>>): boolean {
	return Object.hasOwn(node, "$anchor") || Object.hasOwn(node, "$dynamicAnchor") || Object.hasOwn(node, "$dynamicRef");
}

function isNonPointerFragmentRef(ref: string): boolean {
	const hashIndex = ref.indexOf("#");
	if (hashIndex < 0) {
		return false;
	}
	const decoded = decodeUriFragment(ref.slice(hashIndex + 1));
	return decoded === undefined || (decoded !== "" && !decoded.startsWith("/"));
}

function assertNoUnguardedCycle(
	kind: string,
	node: unknown,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): void {
	if (!isSchemaObject(node)) {
		return;
	}
	if (active.has(node)) {
		throw new TypeError(`driver "${kind}" configSchema must use closed objects (unguarded cyclic $ref)`);
	}
	recordNodeBase(node, activeBase, state);
	assertEnumerableSchemaProperties(state.kind, node);
	const nextBase = baseForNode(node, activeBase, state.baseOf);
	const done = baseSet(state.cycleDone, nextBase);
	if (done.has(node)) {
		return;
	}
	walkNoUnguardedCycle(kind, node, active, nextBase, state);
	done.add(node);
}

function walkNoUnguardedCycle(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): void {
	active.add(node);
	try {
		visitSameInstanceChildren(kind, node, active, activeBase, state);
	} finally {
		active.delete(node);
	}
}

function visitSameInstanceChildren(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): void {
	if (typeof node.$ref === "string") {
		const resolved = requireResolvedRef(kind, activeBase, state, node.$ref);
		assertNoUnguardedCycle(kind, resolved.target, active, resolved.activeBase, state);
	}
	for (const child of sameInstanceChildren(node)) {
		assertNoUnguardedCycle(kind, child, active, activeBase, state);
	}
}

function sameInstanceChildren(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	return [...collectSameInstanceDirect(node), ...collectSameInstanceArrays(node), ...collectDependentSchemas(node)];
}

function collectSameInstanceDirect(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	const found: unknown[] = [];
	for (const key of sameInstanceSingleKeywords) {
		if (node[key] !== undefined) {
			found.push(node[key]);
		}
	}
	return found;
}

function collectSameInstanceArrays(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	const found: unknown[] = [];
	for (const key of sameInstanceArrayKeywords) {
		const list = node[key];
		if (isUnknownArray(list)) {
			found.push(...list);
		}
	}
	return found;
}

function collectDependentSchemas(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	return [...collectSchemaMapValues(node.dependentSchemas), ...collectSchemaMapValues(node.dependencies)];
}

function collectSchemaMapValues(map: unknown): readonly unknown[] {
	if (!isSchemaObject(map)) {
		return [];
	}
	const found: unknown[] = [];
	for (const name of Object.getOwnPropertyNames(map)) {
		const entry = map[name];
		if (isSchemaObject(entry)) {
			found.push(entry);
		}
	}
	return found;
}

function checkClosedObjectNode(
	kind: string,
	node: Readonly<Record<string, unknown>>,
	activeBase: string,
	state: SchemaCheckState,
): void {
	if (!isObjectSchema(node)) {
		return;
	}
	if (
		isOpenAdditionalProperties(node.additionalProperties, activeBase, state) ||
		hasOpenPatternProperty(node.patternProperties, activeBase, state)
	) {
		throw new TypeError(`driver "${kind}" configSchema must use closed objects (additionalProperties: false)`);
	}
}

function hasOpenPatternProperty(value: unknown, activeBase: string, state: SchemaCheckState): boolean {
	if (!isSchemaObject(value)) {
		return false;
	}
	return Object.getOwnPropertyNames(value).some((pattern) =>
		isUnconstrainedSchema(value[pattern], new Set(), activeBase, state),
	);
}

function isObjectSchema(node: Readonly<Record<string, unknown>>): boolean {
	return hasExplicitObjectType(node) || hasImplicitObjectKeyword(node);
}

function hasExplicitObjectType(node: Readonly<Record<string, unknown>>): boolean {
	return node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));
}

function hasImplicitObjectKeyword(node: Readonly<Record<string, unknown>>): boolean {
	return node.type === undefined && implicitObjectKeywords.some((key) => key in node);
}

function isOpenAdditionalProperties(value: unknown, activeBase: string, state: SchemaCheckState): boolean {
	return value === undefined || isUnconstrainedSchema(value, new Set(), activeBase, state);
}

function isUnconstrainedSchema(
	node: unknown,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): boolean {
	if (!isSchemaObject(node)) {
		return node === true;
	}
	if (active.has(node)) {
		return true;
	}
	recordNodeBase(node, activeBase, state);
	assertEnumerableSchemaProperties(state.kind, node);
	const nextBase = baseForNode(node, activeBase, state.baseOf);
	const cache = baseBoolMap(state.unconstrained, nextBase);
	return cache.get(node) ?? computeUnconstrained(node, active, nextBase, state, cache);
}

function computeUnconstrained(
	node: Readonly<Record<string, unknown>>,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
	cache: WeakMap<object, boolean>,
): boolean {
	active.add(node);
	try {
		const result = !isConstrainedSchemaNode(node, active, activeBase, state);
		cache.set(node, result);
		return result;
	} finally {
		active.delete(node);
	}
}

function isConstrainedSchemaNode(
	node: Readonly<Record<string, unknown>>,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): boolean {
	if (typeof node.$ref === "string") {
		const refStatus = checkRefConstraint(node.$ref, active, activeBase, state);
		if (refStatus !== "unconstrained") {
			return refStatus === "constrained";
		}
	}
	return hasTypeUniversalConstraint(node) || hasConstrainedCombinator(node, active, activeBase, state);
}

function hasTypeUniversalConstraint(node: Readonly<Record<string, unknown>>): boolean {
	return (
		hasValidTypeConstraint(node.type) ||
		Object.hasOwn(node, "const") ||
		(Array.isArray(node.enum) && node.enum.length > 0)
	);
}

function hasValidTypeConstraint(type: unknown): boolean {
	return typeof type === "string" || (Array.isArray(type) && type.length > 0);
}

function checkRefConstraint(
	ref: string,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): "constrained" | "invalid" | "unconstrained" {
	const resolved = resolveRef(activeBase, state, ref);
	if (resolved === undefined || (isSchemaObject(resolved.target) && active.has(resolved.target))) {
		return "invalid";
	}
	return isUnconstrainedSchema(resolved.target, active, resolved.activeBase, state) ? "unconstrained" : "constrained";
}

function requireResolvedRef(kind: string, activeBase: string, state: SchemaCheckState, ref: string): ResolvedRef {
	const resolved = resolveRef(activeBase, state, ref);
	if (resolved === undefined) {
		throw new TypeError(`driver "${kind}" configSchema contains unresolved $ref "${ref}"`);
	}
	return resolved;
}

function resolveRef(activeBase: string, state: SchemaCheckState, ref: string): ResolvedRef | undefined {
	const uri = resolveSchemaUri(ref, activeBase);
	const doc = documentOfUri(uri);
	const targetRoot = state.resources.get(doc);
	if (targetRoot === undefined) {
		return undefined;
	}
	const rawFragment = uri.length > doc.length ? uri.slice(doc.length + 1) : "";
	return resolveFragmentOnDoc(targetRoot, doc, rawFragment, state);
}

function resolveFragmentOnDoc(
	targetRoot: Record<string, unknown>,
	doc: string,
	fragment: string,
	state: SchemaCheckState,
): ResolvedRef | undefined {
	const decoded = decodeUriFragment(fragment);
	if (decoded === undefined) {
		return undefined;
	}
	if (decoded === "") {
		return { target: targetRoot, activeBase: doc };
	}
	return decoded.startsWith("/") ? walkPointer(targetRoot, doc, splitPointer(decoded), state) : undefined;
}

function decodeUriFragment(fragment: string): string | undefined {
	try {
		return decodeURIComponent(fragment);
	} catch {
		return undefined;
	}
}

function splitPointer(decodedPointer: string): readonly string[] {
	return decodedPointer
		.slice(1)
		.split("/")
		.map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function walkPointer(
	root: Record<string, unknown>,
	doc: string,
	segments: readonly string[],
	state: SchemaCheckState,
): ResolvedRef | undefined {
	let current: unknown = root;
	let currentBase = doc;
	for (const key of segments) {
		current = stepPointer(current, key);
		if (current === undefined) {
			return undefined;
		}
		if (isSchemaObject(current)) {
			currentBase = advancePointerBase(current, currentBase, state);
		}
	}
	return { target: current, activeBase: currentBase };
}

function advancePointerBase(
	current: Readonly<Record<string, unknown>>,
	currentBase: string,
	state: SchemaCheckState,
): string {
	const indexedBase = state.baseOf.get(current);
	if (indexedBase === undefined) {
		return currentBase;
	}
	const expectedBase = effectiveBaseForNode(current, currentBase, state.resources);
	if (indexedBase !== expectedBase) {
		throw new TypeError(
			`driver "${state.kind}" configSchema must not reuse a schema object across distinct $id base URIs`,
		);
	}
	return indexedBase;
}

function stepPointer(current: unknown, key: string): unknown {
	if (Array.isArray(current)) {
		return isCanonicalArrayIndex(key) ? current[Number(key)] : undefined;
	}
	return isSchemaObject(current) && Object.hasOwn(current, key) ? current[key] : undefined;
}

function isCanonicalArrayIndex(key: string): boolean {
	return key === "0" || /^[1-9][0-9]*$/.test(key);
}

function hasConstrainedCombinator(
	node: Readonly<Record<string, unknown>>,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): boolean {
	if (
		isClosedDisjunction(node.anyOf, active, activeBase, state) ||
		isClosedDisjunction(node.oneOf, active, activeBase, state)
	) {
		return true;
	}
	return (
		isUnknownArray(node.allOf) &&
		node.allOf.some((branch) => !isUnconstrainedSchema(branch, active, activeBase, state))
	);
}

function isClosedDisjunction(
	branches: unknown,
	active: Set<object>,
	activeBase: string,
	state: SchemaCheckState,
): boolean {
	return (
		isUnknownArray(branches) &&
		branches.length > 0 &&
		branches.every((branch) => !isUnconstrainedSchema(branch, active, activeBase, state))
	);
}

function childSchemas(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	const children: unknown[] = [...collectKeywordChildren(node), ...collectMapChildren(node)];
	if (isSchemaObject(node.additionalProperties)) {
		children.push(node.additionalProperties);
	}
	return children;
}

function collectKeywordChildren(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	const found: unknown[] = [];
	for (const key of schemaChildKeywords) {
		const entry = node[key];
		if (isUnknownArray(entry)) {
			found.push(...entry);
		} else if (entry !== undefined) {
			found.push(entry);
		}
	}
	return found;
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

function collectMapChildren(node: Readonly<Record<string, unknown>>): readonly unknown[] {
	const found: unknown[] = [];
	for (const key of schemaMapKeywords) {
		const entry = node[key];
		if (isSchemaObject(entry)) {
			for (const name of Object.getOwnPropertyNames(entry)) {
				found.push(entry[name]);
			}
		}
	}
	return found;
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ConfigMemoEntry = {
	readonly value: unknown;
	readonly height: number;
};

type ConfigCloneFrame =
	| {
			readonly kind: "array";
			readonly source: readonly unknown[];
			readonly target: unknown[];
			readonly depth: number;
			index: number;
			maxChildHeight: number;
	  }
	| {
			readonly kind: "object";
			readonly source: Record<string, unknown>;
			readonly target: Record<string, unknown>;
			readonly keys: readonly string[];
			readonly depth: number;
			index: number;
			maxChildHeight: number;
	  };

function cloneValidatedConfig(root: unknown): unknown {
	if (isForbiddenConfigValue(root)) {
		return INVALID_CONFIG_VALUE;
	}
	if (root === null || typeof root !== "object") {
		return root;
	}
	if (root instanceof Uint8Array) {
		return new Uint8Array(root);
	}
	return runIterativeConfigClone(root);
}

function isForbiddenConfigValue(value: unknown): boolean {
	return typeof value === "function" || typeof value === "symbol";
}

function runIterativeConfigClone(root: object): unknown {
	const rootFrame = createConfigCloneFrame(root, 0);
	if (rootFrame === undefined) {
		return INVALID_CONFIG_VALUE;
	}
	const active = new Set<object>([root]);
	const memo = new Map<object, ConfigMemoEntry>();
	const stack: ConfigCloneFrame[] = [rootFrame];
	while (stack.length > 0) {
		const frame = stack[stack.length - 1];
		if (frame === undefined || !stepConfigCloneFrame(frame, stack, active, memo)) {
			return INVALID_CONFIG_VALUE;
		}
	}
	return rootFrame.target;
}

function createConfigCloneFrame(value: object, depth: number): ConfigCloneFrame | undefined {
	if (Array.isArray(value)) {
		return isPlainDenseArray(value)
			? { kind: "array", source: value, target: [], depth, index: 0, maxChildHeight: 0 }
			: undefined;
	}
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const keys = extractStringOwnKeys(value);
	return keys === undefined
		? undefined
		: { kind: "object", source: value, target: {}, keys, depth, index: 0, maxChildHeight: 0 };
}

function extractStringOwnKeys(owner: Record<string, unknown>): readonly string[] | undefined {
	const raw = Reflect.ownKeys(owner);
	const keys: string[] = [];
	for (const key of raw) {
		if (typeof key === "symbol") {
			return undefined;
		}
		keys.push(key);
	}
	return keys;
}

function stepConfigCloneFrame(
	frame: ConfigCloneFrame,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
): boolean {
	return frame.kind === "array"
		? stepConfigArrayFrame(frame, stack, active, memo)
		: stepConfigObjectFrame(frame, stack, active, memo);
}

function finishConfigFrame(
	frame: ConfigCloneFrame,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
): boolean {
	stack.pop();
	active.delete(frame.source);
	memo.set(frame.source, { value: frame.target, height: frame.maxChildHeight });
	const parent = stack[stack.length - 1];
	if (parent !== undefined) {
		parent.maxChildHeight = Math.max(parent.maxChildHeight, 1 + frame.maxChildHeight);
	}
	return true;
}

function stepConfigArrayFrame(
	frame: Extract<ConfigCloneFrame, { readonly kind: "array" }>,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
): boolean {
	if (frame.index >= frame.source.length) {
		return finishConfigFrame(frame, stack, active, memo);
	}
	const index = frame.index;
	frame.index += 1;
	return cloneConfigChild(frame, String(index), stack, active, memo, (cloned) => {
		frame.target[index] = cloned;
	});
}

function stepConfigObjectFrame(
	frame: Extract<ConfigCloneFrame, { readonly kind: "object" }>,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
): boolean {
	if (frame.index >= frame.keys.length) {
		return finishConfigFrame(frame, stack, active, memo);
	}
	const key = frame.keys[frame.index];
	frame.index += 1;
	if (key === undefined) {
		return false;
	}
	return cloneConfigChild(frame, key, stack, active, memo, (cloned) => {
		defineCopyProperty(frame.target, key, cloned);
	});
}

function cloneConfigChild(
	frame: ConfigCloneFrame,
	key: string,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
	assign: (cloned: unknown) => void,
): boolean {
	const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
	if (!isEnumerableDataDescriptor(descriptor) || descriptor.value === undefined) {
		return false;
	}
	return resolveConfigChildValue(descriptor.value, frame, stack, active, memo, assign);
}

function resolveConfigChildValue(
	value: unknown,
	frame: ConfigCloneFrame,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
	assign: (cloned: unknown) => void,
): boolean {
	if (isForbiddenConfigValue(value)) {
		return false;
	}
	if (value === null || typeof value !== "object") {
		assign(value);
		return true;
	}
	return resolveConfigChildObject(value, frame, stack, active, memo, assign);
}

function resolveConfigChildObject(
	value: object,
	frame: ConfigCloneFrame,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	memo: Map<object, ConfigMemoEntry>,
	assign: (cloned: unknown) => void,
): boolean {
	const cached = memo.get(value);
	if (cached !== undefined) {
		return reuseMemoizedConfig(cached, frame, assign);
	}
	if (active.has(value) || frame.depth >= MAX_CONFIG_DEPTH) {
		return false;
	}
	if (value instanceof Uint8Array) {
		const copy = new Uint8Array(value);
		memo.set(value, { value: copy, height: 0 });
		frame.maxChildHeight = Math.max(frame.maxChildHeight, 1);
		assign(copy);
		return true;
	}
	return pushChildConfigFrame(value, frame, stack, active, assign);
}

function reuseMemoizedConfig(
	cached: ConfigMemoEntry,
	frame: ConfigCloneFrame,
	assign: (cloned: unknown) => void,
): boolean {
	if (frame.depth + 1 + cached.height > MAX_CONFIG_DEPTH) {
		return false;
	}
	frame.maxChildHeight = Math.max(frame.maxChildHeight, 1 + cached.height);
	assign(cached.value);
	return true;
}

function pushChildConfigFrame(
	value: object,
	frame: ConfigCloneFrame,
	stack: ConfigCloneFrame[],
	active: Set<object>,
	assign: (cloned: unknown) => void,
): boolean {
	const child = createConfigCloneFrame(value, frame.depth + 1);
	if (child === undefined) {
		return false;
	}
	active.add(value);
	assign(child.target);
	stack.push(child);
	return true;
}

function defineCopyProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function insertDriver(map: Map<string, DriverExtension>, driver: DriverExtension): void {
	if (driver.kind === "") {
		throw new TypeError("driver kind must be non-empty");
	}
	if (map.has(driver.kind)) {
		throw new Error(`duplicate driver kind "${driver.kind}"`);
	}
	map.set(driver.kind, wrapDriverExtension(driver));
}

function wrapDriverExtension(driver: DriverExtension): DriverExtension {
	const validator = ensureDriverValidator(driver);
	if (selfValidatingDrivers.has(driver)) {
		return driver;
	}
	const wrapped: DriverExtension = {
		kind: driver.kind,
		configSchema: driver.configSchema,
		...(driver.signals !== undefined ? { signals: driver.signals } : {}),
		...(driver.extension !== undefined ? { extension: driver.extension } : {}),
		bind: (transition, rawConfig, env) => {
			const parsed = validateConfigWith(driver.kind, transition.id, validator, rawConfig);
			return driver.bind(transition, parsed, env);
		},
	};
	compiledDriverSchemas.set(wrapped, validator);
	selfValidatingDrivers.add(wrapped);
	return wrapped;
}

function ensureDriverValidator(driver: DriverExtension): ReturnType<typeof compile> {
	const existing = compiledDriverSchemas.get(driver);
	if (existing !== undefined) {
		return existing;
	}
	validateDriverSchema(driver.kind, driver.configSchema);
	const compiled = compile(driver.configSchema);
	compiledDriverSchemas.set(driver, compiled);
	return compiled;
}

function buildRegistry(entries: ReadonlyMap<string, DriverExtension>): DriverRegistry {
	return {
		get: (kind) => entries.get(kind),
		list: () => [...entries.values()],
		register: (driver) => {
			const next = new Map(entries);
			insertDriver(next, driver);
			return buildRegistry(next);
		},
		extensions: () => collectUniqueExtensions([...entries.values()]),
		signals: () => [...entries.values()].flatMap((driver) => driver.signals ?? []),
	};
}

function collectUniqueExtensions(drivers: readonly DriverExtension[]): readonly Extension[] {
	const seen = new Map<string, Extension>();
	for (const driver of drivers) {
		addUniqueExtension(driver.extension, seen);
	}
	return [...seen.values()];
}

function checkBindingsCoverage(
	handlers: readonly HandlerTransition[],
	sourceIds: ReadonlySet<string>,
	bindings: Readonly<Record<string, HandlerBinding>>,
): void {
	const boundSources = Object.keys(bindings).filter((id) => sourceIds.has(id));
	if (boundSources.length > 0) {
		throw new Error(`source transition(s) cannot have driver bindings: ${boundSources.join(", ")}`);
	}
	const handlerIds = new Set<string>(handlers.map((handler) => handler.id));
	const missing = handlers.filter((handler) => !Object.hasOwn(bindings, handler.id)).map((handler) => handler.id);
	if (missing.length > 0) {
		throw new Error(`unbound handler transition(s): ${missing.join(", ")}`);
	}
	const unknown = Object.keys(bindings).filter((id) => !handlerIds.has(id));
	if (unknown.length > 0) {
		throw new Error(`binding(s) for unknown handler transition(s): ${unknown.join(", ")}`);
	}
}

function bindOneHandler(
	handler: HandlerTransition,
	binding: HandlerBinding,
	registry: DriverRegistry,
	env: DriverEnv,
	usedExtensions: Map<string, Extension>,
): Execution {
	if (binding.execution !== undefined) {
		const resolved = typeof binding.execution === "function" ? binding.execution(handler) : binding.execution;
		return verifyBoundTransition(handler, resolved, "custom execution");
	}
	return bindDriverHandler(handler, binding.driver, binding.config, registry, env, usedExtensions);
}

function bindDriverHandler(
	handler: HandlerTransition,
	driverKind: string,
	config: unknown,
	registry: DriverRegistry,
	env: DriverEnv,
	usedExtensions: Map<string, Extension>,
): Execution {
	const driver = registry.get(driverKind);
	if (driver === undefined) {
		throw new Error(`unknown driver "${driverKind}" for handler transition "${handler.id}"`);
	}
	addUniqueExtension(driver.extension, usedExtensions);
	const validator = ensureDriverValidator(driver);
	const validatedConfig = validateConfigWith(driver.kind, handler.id, validator, config);
	return verifyBoundTransition(handler, driver.bind(handler, validatedConfig, env), `driver "${driverKind}"`);
}

function addUniqueExtension(ext: Extension | undefined, seen: Map<string, Extension>): void {
	if (ext === undefined) {
		return;
	}
	const existing = seen.get(ext.name);
	if (existing !== undefined && existing !== ext) {
		throw new Error(`conflicting driver extensions share name "${ext.name}"`);
	}
	seen.set(ext.name, ext);
}

function verifyBoundTransition(handler: HandlerTransition, resolved: Execution, source: string): Execution {
	if (resolved.transition !== handler) {
		throw new Error(`${source} for "${handler.id}" substituted a different HandlerTransition instance`);
	}
	return resolved;
}
