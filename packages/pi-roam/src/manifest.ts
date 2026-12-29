import { arr, compile, int, lit, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import type { BindDriverEnv, BoundNet, DriverExtension, HandlerBinding } from "@petrus/drivers";
import { agentDriver, bindLoweredNet, createDriverRegistry, delayDriver, humanDriver } from "@petrus/drivers";
import type { LoweredNet } from "@petrus/net-text";

const conversation = str({ pattern: "^[1-9][0-9]{0,14}$" });
const scriptShape = obj({
	target: conversation,
	code: str({ minLength: 1, maxLength: 65536 }),
	allowedTools: arr(str({ minLength: 1, maxLength: 150 }), { maxItems: 32, uniqueItems: true }),
	timeoutMs: int({ minimum: 1, maximum: 30000 }),
	replay: opt(lit("unsafe")),
});
const parseScript = compile(scriptShape);
const target = compile(obj({ conversationId: conversation }, { open: true }));
const text = str({ minLength: 1, maxLength: 65536 });
const binding = obj({
	driver: union([lit("delay"), lit("human"), lit("agent"), lit("script"), lit("repository")]),
	config: map(unknown()),
});
const manifest = obj({
	source: text,
	modules: opt(map(text)),
	plays: opt(arr(text, { maxItems: 64 })),
	scenario: opt(text),
	bindings: opt(map(binding)),
	startLimit: opt(int({ minimum: 1, maximum: 10000 })),
});
const validate = compile(manifest);

/** Immutable inputs captured at definition time. Driver schemas validate their own configs when bound. */
type Captured<T> = T extends object ? { readonly [K in keyof T]: Captured<T[K]> } : T;
export type Bundle = Captured<Static<typeof manifest>>;
/** A stored script runs only in this conversation, on explicit invocation. */
export type AssistedScript = Static<typeof scriptShape>;

/** Accept one JSON bundle, never paths to files outside it. */
export function parseBundle(value: unknown): Bundle {
	if (new TextEncoder().encode(JSON.stringify(value)).length > 262144)
		throw new Error("Bundle exceeds the 256 KiB size limit");
	const checked = validate.validate(value);
	if (!checked.ok)
		throw new Error(`Invalid bundle: ${checked.errors.map((e) => e.path + ": " + e.message).join("; ")}`);
	return structuredClone(checked.value);
}

/** Return the pinned script only for a script binding. */
export function scriptOf(value: Captured<Static<typeof binding>> | undefined): AssistedScript | undefined {
	if (value?.driver !== "script") return undefined;
	if (!parseScript.check(value.config))
		throw new Error("Invalid script: expected target, code, allowedTools, timeoutMs and unsafe replay");
	return value.config;
}

function resolveBinding(
	value: Captured<Static<typeof binding>>,
	env: BindDriverEnv & { readonly namespace: string },
): HandlerBinding {
	if (value.driver === "agent" && !target.check(value.config))
		throw new Error("Agent needs a concrete conversationId");
	const script = scriptOf(value);
	if (!script) return value;
	// The agent driver owns the pending operation and deadline. This port never sends a message.
	return {
		execution: (transition) =>
			agentDriver.bind(
				transition,
				{
					conversationId: script.target,
					prompt: "Run the stored binding",
					timeoutMs: 900000,
				},
				{
					namespace: env.namespace,
					clock: env.clock,
					agentPort: {
						findByOperationId: () => Promise.resolve(undefined),
						spawn: () => Promise.reject(new Error("A script cannot spawn an agent")),
						send: ({ conversationId }) => Promise.resolve({ conversationId }),
					},
				},
			),
	};
}

function validateDecisions(bundle: Bundle, lowered: LoweredNet): void {
	for (const handler of lowered.handlers) {
		const value = bundle.bindings?.[handler.id];
		if (value?.driver === "human") requireDecision(handler, value.config);
	}
}
function requireDecision(handler: LoweredNet["handlers"][number], config: Readonly<Record<string, unknown>>): void {
	if (Object.keys(config).some((key) => key !== "options" && key !== "prompt"))
		throw new Error("A human decision cannot supply an automatic outcome");
	if (Object.values(handler.variants).some((v) => !v.value.contains(null)))
		throw new Error("Each human choice must accept null. Use one variant per choice.");
}
/** Bind only explicitly supported workers; never enable a generic shell. */
export function bindBundle(
	bundle: Bundle,
	lowered: LoweredNet,
	env: BindDriverEnv & { readonly namespace: string },
	native: readonly DriverExtension[],
): BoundNet {
	validateDecisions(bundle, lowered);
	const registry = createDriverRegistry([agentDriver, humanDriver, delayDriver, ...native]);
	const bindings = Object.entries(bundle.bindings ?? {}).map(
		([id, value]) => [id, resolveBinding(value, env)] as const,
	);
	return bindLoweredNet(lowered, Object.fromEntries(bindings), registry, env);
}

/** Resolve each distinct target once, before creating the run. */
export function targetsOf(bundle: Bundle): ReadonlySet<string> {
	const targets = new Set<string>();
	for (const binding of Object.values(bundle.bindings ?? {})) {
		const target = binding.driver === "script" ? binding.config.target : binding.config.conversationId;
		if (typeof target === "string") targets.add(target);
	}
	return targets;
}
