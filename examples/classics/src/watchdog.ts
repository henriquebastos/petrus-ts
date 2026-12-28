import { defineTask } from "@earendil-works/pi-durable";
import { compile, obj, oneOf } from "@earendil-works/pi-schema";
import type { SelectionPolicy } from "@petrus/petri-net";
import type { Execution, ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import { abortNative, completeNative } from "./native-outcome.ts";
import { parse } from "./parse.ts";

const job = obj({ id: oneOf(["a", "b"]), deadline: oneOf([0, 1, 2]) });
const answerBinding = compile(obj({ j: job }));

/** Only these jobs get an answer. Keep the net's order, which offers tick before its readers. */
export function answerOnly(ids: readonly string[]): SelectionPolicy {
	return (enabled) =>
		enabled.filter(
			({ transition, binding }) => transition !== "answer" || ids.includes(parse(answerBinding, binding).j.id),
		);
}

function handler(handlers: readonly HandlerTransition[], name: string): HandlerTransition {
	const transition = handlers.find(({ id }) => id === name);
	if (transition === undefined) throw new Error(`The watchdog needs the ${name} handler.`);
	return transition;
}

type Timer = { readonly phase: "wait" } | { readonly phase: "elapsed" };

/** Bind the timer and answer workers. The firing id lets the service recognize a retry after a crash. */
export function watchdogHandlers(
	handlers: readonly HandlerTransition[],
	receive: (jobId: string, firingId: string) => Promise<void>,
	tickMs: number,
): readonly Execution[] {
	if (!Number.isFinite(tickMs) || tickMs < 0) throw new RangeError("tickMs must be finite and nonnegative");
	const timer = defineTask<ExecutionInput, Timer, HandlerResult>({
		name: "classics:tick",
		version: 1,
		initial: () => ({ phase: "wait" }),
		phases: {
			wait: async ({ input }, runtime, context) => {
				await runtime.sleepUntil(input.startedAt + tickMs, { phase: "elapsed" }, context);
			},
			elapsed: async (_task, runtime, context) => {
				await completeNative(runtime, context, { variant: "elapsed", value: null });
			},
		},
		abort: abortNative,
	});
	const reply = defineTask<ExecutionInput, { readonly phase: "receive" }, HandlerResult>({
		name: "classics:answer",
		version: 1,
		initial: () => ({ phase: "receive" }),
		phases: {
			receive: async ({ input }, runtime, context) => {
				await receive(parse(answerBinding, input.binding).j.id, input.id);
				await completeNative(runtime, context, { variant: "received", value: null });
			},
		},
		abort: abortNative,
	});
	return [execution(handler(handlers, "tick"), timer), execution(handler(handlers, "answer"), reply)];
}
