import { defineTask } from "@earendil-works/pi-durable";
import { compile, obj, oneOf } from "@earendil-works/pi-schema";
import type { Binding, ColourSet, Marking, Net, Place, SelectionPolicy, Token, Transition } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { Execution, ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import { abortNative, completeNative } from "./native-outcome.ts";
import { parse } from "./parse.ts";

const idSchema = oneOf(["a", "b"]);
const tickSchema = oneOf([0, 1, 2]);
const jobSchema = obj({ id: idSchema, deadline: tickSchema });
const jobToken = compile(jobSchema);
const answerBinding = compile(obj({ j: jobSchema }));
const id: ColourSet = { name: "Id", contains: compile(idSchema).check };
const time: ColourSet = { name: "Tick", contains: compile(tickSchema).check };
const job: ColourSet = { name: "Job", contains: jobToken.check };
const unit: ColourSet = { name: "UNIT", contains: (token) => token === null };

const clock: Place = { id: placeId("clock"), colourSet: time };
const running: Place = { id: placeId("running"), colourSet: job };
const answered: Place = { id: placeId("answered"), colourSet: id };
const closed: Place = { id: placeId("closed"), colourSet: id };
const expired: Place = { id: placeId("expired"), colourSet: id };

function jobId({ j }: Binding<"j">): readonly Token[] {
	return [parse(jobToken, j).id];
}

const tick: HandlerTransition<"t"> = {
	id: transitionId("tick"),
	variables: { t: time },
	guard: ({ t }) => Number(t) < 2,
	inputs: [{ place: clock, variables: ["t"] }],
	variants: {
		elapsed: { value: unit, outputs: [{ place: clock, expression: ({ t }) => [Number(t) + 1] }] },
	},
};

/** Take the job for the whole call. A read arc would let it expire while the call runs. */
const answer: HandlerTransition<"j"> = {
	id: transitionId("answer"),
	variables: { j: job },
	guard: () => true,
	inputs: [{ place: running, variables: ["j"] }],
	inhibitors: [{ place: answered, expression: jobId }],
	variants: {
		received: {
			value: unit,
			outputs: [
				{ place: running, expression: ({ j }) => [j] },
				{ place: answered, expression: jobId },
			],
		},
	},
};

const close: Transition<"j" | "i"> = {
	id: transitionId("close"),
	variables: { j: job, i: id },
	guard: ({ j, i }) => parse(jobToken, j).id === i,
	inputs: [
		{ place: running, variables: ["j"] },
		{ place: answered, variables: ["i"] },
	],
	outputs: [{ place: closed, expression: jobId }],
};

const expire: Transition<"j" | "t"> = {
	id: transitionId("expire"),
	variables: { j: job, t: time },
	guard: ({ j, t }) => Number(t) >= parse(jobToken, j).deadline,
	inputs: [{ place: running, variables: ["j"] }],
	reads: [{ place: clock, variables: ["t"] }],
	inhibitors: [{ place: answered, expression: jobId }],
	outputs: [{ place: expired, expression: jobId }],
};

/** The runtime adds the answer and timer handlers to this net. */
export const watchdog: Net = { places: [clock, running, answered, closed, expired], transitions: [close, expire] };

/** Both jobs start at tick zero. */
export const initialMarking: Marking = {
	[clock.id]: [0],
	[running.id]: [
		{ id: "a", deadline: 1 },
		{ id: "b", deadline: 2 },
	],
};

/** Only these jobs get an answer. Offer the clock to the tick before its readers. */
export function answerOnly(ids: readonly string[]): SelectionPolicy {
	const priority = [tick.id, answer.id, expire.id, close.id];
	return (enabled) =>
		enabled
			.filter(
				({ transition, binding }) => transition !== answer.id || ids.includes(parse(answerBinding, binding).j.id),
			)
			.toSorted((a, b) => priority.indexOf(a.transition) - priority.indexOf(b.transition));
}

type Timer = { readonly phase: "wait" } | { readonly phase: "elapsed" };

/** Each call gets the operation id so the service can recognize a retry after a crash. */
export function watchdogHandlers(
	receive: (jobId: string, operationId: string) => Promise<void>,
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
	return [execution(tick, timer), execution(answer, reply)];
}
