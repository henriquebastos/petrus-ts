import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, Task, TaskId } from "@earendil-works/pi-durable";
import { defineTask } from "@earendil-works/pi-durable";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import type { DriverExtension } from "./contract.ts";
import { defineDriver } from "./contract.ts";
import type { DecisionOption, PendingOp } from "./pending-ops.ts";
import { operationId, recordPendingOp } from "./pending-ops.ts";
import type { HumanDecidedPayload } from "./signals.ts";
import { HumanDecided, parseHumanDecidedPayload } from "./signals.ts";
import { renderTemplate } from "./template.ts";
import {
	createSignalLifecycle,
	declaredVariants,
	driverTaskName,
	persistedAbortFrom,
	persistedTimeoutFrom,
	prepareSignalDriverBinding,
	registerExecutionValidator,
	signalRoutingDefaults,
	timeoutAndAbortSchemaFields,
} from "./variants.ts";

/** Configuration for the built-in `human` decision driver. */
export type HumanDriverConfig = {
	readonly prompt: string;
	readonly options?: readonly DecisionOption[];
	readonly timeoutMs?: number;
	readonly timeoutVariant?: string;
	readonly timeoutValue?: JsonValue;
	readonly abortVariant?: string;
	readonly abortValue?: JsonValue;
};

const decisionOptionSchema: Schema<DecisionOption> = obj({
	variant: str({ minLength: 1 }),
	label: str({ minLength: 1 }),
	description: opt(str()),
});

/** Closed pi-schema validating `HumanDriverConfig`. */
export const humanConfigSchema: Schema<HumanDriverConfig> = obj({
	prompt: str({ minLength: 1 }),
	options: opt(arr(decisionOptionSchema, { minItems: 1 })),
	...timeoutAndAbortSchemaFields,
});

type HumanCheckpoint =
	| { readonly phase: "request" }
	| {
			readonly phase: "awaitDecision";
			readonly createdAt: number;
			readonly deadlineAt?: number;
			readonly allowedVariants: readonly string[];
			readonly timeoutVariant?: string;
			readonly timeoutValue: JsonValue;
			readonly abortVariant?: string;
			readonly abortValue: JsonValue;
			readonly retryCount?: number;
	  };

/** Built-in Pi Durable `human` driver recording decision options in `PendingOpsDoc` and sleeping on `HumanDecided`. */
export const humanDriver: DriverExtension = defineDriver<HumanDriverConfig>({
	kind: "human",
	configSchema: humanConfigSchema,
	signals: [HumanDecided],
	bind: (transition, config, env) => {
		const allowed = resolveHumanVariants(transition, config.options);
		const taskName = driverTaskName(env.namespace, "human", transition.id);
		const { nullAccepted, variantColourNames, timeoutVariant } = prepareSignalDriverBinding(
			transition,
			allowed,
			config,
		);
		const task = buildHumanTask({
			name: taskName,
			transition,
			config,
			allowed,
			nullAccepted,
			variantColourNames,
			timeoutVariant,
			now: () => env.clock.now(),
		});
		return registerExecutionValidator(execution(transition, task), taskName, transition);
	},
});

type HumanTaskParams = {
	readonly name: string;
	readonly transition: HandlerTransition;
	readonly config: HumanDriverConfig;
	readonly allowed: readonly string[];
	readonly nullAccepted: readonly string[];
	readonly variantColourNames: Readonly<Record<string, string>>;
	readonly timeoutVariant: string | undefined;
	readonly now: () => number;
};

function buildHumanTask(params: HumanTaskParams): Task<ExecutionInput, HumanCheckpoint, HandlerResult, object> {
	const { name, transition, config, allowed, nullAccepted, variantColourNames, timeoutVariant, now } = params;
	const { defaultTimeout, defaultAbort } = signalRoutingDefaults(timeoutVariant, config);
	const lifecycle = createSignalLifecycle<HumanCheckpoint, HumanDecidedPayload>({
		token: HumanDecided,
		transition,
		allowedVariantsFor: (checkpoint) => (checkpoint.phase === "awaitDecision" ? checkpoint.allowedVariants : allowed),
		timeoutFor: (checkpoint) =>
			checkpoint.phase === "awaitDecision" ? persistedTimeoutFrom(checkpoint) : defaultTimeout,
		abortFor: (checkpoint) => (checkpoint.phase === "awaitDecision" ? persistedAbortFrom(checkpoint) : defaultAbort),
		labelPrefix: "human decision",
		parse: parseHumanDecidedPayload,
		extractMeta: (payload) => ({
			variant: payload.variant,
			...(payload.note !== undefined ? { note: payload.note } : {}),
			...(payload.actor !== undefined ? { actor: payload.actor } : {}),
		}),
		now,
	});
	return defineTask<ExecutionInput, HumanCheckpoint, HandlerResult>({
		name,
		version: 1,
		initial: () => ({ phase: "request" }),
		phases: {
			request: (running, runtime, context) => {
				const prompt = renderTemplate(config.prompt, running.input.binding);
				const createdAt = now();
				const deadlineAt = config.timeoutMs !== undefined ? createdAt + config.timeoutMs : undefined;
				return runtime.commit(async (tx) => {
					await recordPendingOp(
						tx,
						runtime.conversationId,
						buildHumanPendingOp({
							taskId: runtime.taskId,
							instanceId: runtime.conversationId,
							input: running.input,
							prompt,
							config,
							allowed,
							nullAccepted,
							variantColourNames,
							createdAt,
							deadlineAt,
						}),
						name,
					);
					return {
						status: "sleeping",
						signals: [HumanDecided.key(running.input.id)],
						...(deadlineAt !== undefined ? { until: deadlineAt } : {}),
						checkpoint: {
							phase: "awaitDecision",
							createdAt,
							...(deadlineAt !== undefined ? { deadlineAt } : {}),
							allowedVariants: [...allowed],
							...defaultTimeout,
							...defaultAbort,
						},
					};
				}, context);
			},
			awaitDecision: lifecycle.settle,
		},
		abort: lifecycle.abort,
	});
}

function resolveHumanVariants(
	transition: HandlerTransition,
	options: readonly DecisionOption[] | undefined,
): readonly string[] {
	if (options !== undefined) {
		return uniqueOptionVariants(transition, options);
	}
	const declared = declaredVariants(transition);
	if (declared.length === 0) {
		throw new TypeError(`${transition.id}: human driver requires at least one declared variant`);
	}
	return declared;
}

function uniqueOptionVariants(transition: HandlerTransition, options: readonly DecisionOption[]): readonly string[] {
	const variants: string[] = [];
	for (const option of options) {
		if (!Object.hasOwn(transition.variants, option.variant)) {
			throw new TypeError(`${transition.id}: human option variant "${option.variant}" is not declared`);
		}
		if (!variants.includes(option.variant)) {
			variants.push(option.variant);
		}
	}
	return variants;
}

type HumanPendingOpArgs = {
	readonly taskId: TaskId;
	readonly instanceId: ConversationId;
	readonly input: ExecutionInput;
	readonly prompt: string;
	readonly config: HumanDriverConfig;
	readonly allowed: readonly string[];
	readonly nullAccepted: readonly string[];
	readonly variantColourNames: Readonly<Record<string, string>>;
	readonly createdAt: number;
	readonly deadlineAt: number | undefined;
};

function buildHumanPendingOp(args: HumanPendingOpArgs): PendingOp {
	return {
		operationId: operationId(args.input.id),
		taskId: args.taskId,
		instanceId: args.instanceId,
		transition: args.input.transition,
		kind: "human",
		prompt: args.prompt,
		...(args.config.options !== undefined ? { options: args.config.options.map(copyOption) } : {}),
		allowedVariants: [...args.allowed],
		nullAcceptedVariants: [...args.nullAccepted],
		variantColourNames: Object.fromEntries(Object.entries(args.variantColourNames)),
		createdAt: args.createdAt,
		...(args.deadlineAt !== undefined ? { deadlineAt: args.deadlineAt } : {}),
	};
}

function copyOption(option: Readonly<DecisionOption>): DecisionOption {
	return {
		variant: option.variant,
		label: option.label,
		...(option.description !== undefined ? { description: option.description } : {}),
	};
}
