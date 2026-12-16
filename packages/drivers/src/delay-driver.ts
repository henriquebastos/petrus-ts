import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import type { DriverExtension } from "./contract.ts";
import { defineDriver } from "./contract.ts";
import {
	checkedHandlerResult,
	commitDirectAbort,
	declaredVariants,
	driverTaskName,
	jsonValueSchema,
	normalizeValue,
	persistedAbortFrom,
	validateOptionalVariant,
} from "./variants.ts";

/** Configuration for the built-in `delay` driver. */
export type DelayDriverConfig = {
	readonly delayMs: number;
	readonly variant?: string;
	readonly value?: JsonValue;
	readonly abortVariant?: string;
	readonly abortValue?: JsonValue;
};

/** Closed pi-schema validating `DelayDriverConfig`. */
export const delayConfigSchema: Schema<DelayDriverConfig> = obj({
	delayMs: int({ minimum: 0 }),
	variant: opt(str({ minLength: 1 })),
	value: opt(jsonValueSchema),
	abortVariant: opt(str({ minLength: 1 })),
	abortValue: opt(jsonValueSchema),
});

type DelayCheckpoint =
	| { readonly phase: "wait" }
	| {
			readonly phase: "complete";
			readonly variant: string;
			readonly value: JsonValue;
			readonly abortVariant?: string;
			readonly abortValue: JsonValue;
	  };

/** Built-in Pi Durable `delay` driver sleeping until `clock.now() + delayMs`. */
export const delayDriver: DriverExtension = defineDriver<DelayDriverConfig>({
	kind: "delay",
	configSchema: delayConfigSchema,
	bind: (transition, config, env) => {
		const variant = resolveDelayVariant(transition, config.variant);
		const value = normalizeValue(config.value);
		checkedHandlerResult(transition, variant, value);
		validateOptionalVariant(transition, config.abortVariant, config.abortValue, "abort");
		const defaultAbort = {
			...(config.abortVariant !== undefined ? { abortVariant: config.abortVariant } : {}),
			abortValue: normalizeValue(config.abortValue),
		};
		const now = (): number => env.clock.now();
		const task = defineTask<ExecutionInput, DelayCheckpoint, HandlerResult>({
			name: driverTaskName(env.namespace, "delay", transition.id),
			version: 1,
			initial: () => ({ phase: "wait" }),
			phases: {
				wait: (_running, runtime, context) =>
					runtime.commit(
						() => ({
							status: "sleeping",
							until: now() + config.delayMs,
							checkpoint: {
								phase: "complete",
								variant,
								value,
								...defaultAbort,
							},
						}),
						context,
					),
				complete: (running, runtime, context) => {
					const cp = running.state.checkpoint;
					const result = checkedHandlerResult(transition, cp.variant, cp.value);
					return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				},
			},
			abort: (running, runtime, context) => {
				const cp = running.state.checkpoint;
				const abort = cp.phase === "complete" ? persistedAbortFrom(cp) : defaultAbort;
				return commitDirectAbort(runtime, transition, abort, context);
			},
		});
		return execution(transition, task);
	},
});

function resolveDelayVariant(transition: HandlerTransition, explicit: string | undefined): string {
	if (explicit !== undefined) {
		return explicit;
	}
	if (Object.hasOwn(transition.variants, "done")) {
		return "done";
	}
	const variants = declaredVariants(transition);
	if (variants.length === 1 && variants[0] !== undefined) {
		return variants[0];
	}
	throw new TypeError(`${transition.id}: delay driver requires config.variant when transition has multiple variants`);
}
