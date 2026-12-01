import type { Task } from "@earendil-works/pi-durable";
import { defineTask } from "@earendil-works/pi-durable";
import type { ColourSet, Marking, Net, Place } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import type { Execution, ExecutionInput, HandlerResult, HandlerTransition, Signal } from "@petrus/runtime";
import { execution } from "@petrus/runtime";
import type { Schema } from "@earendil-works/pi-schema";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import { parse } from "./parse.ts";
import type { Reply as DocumentReply } from "./document.ts";
import { nextReplyNumber, tail, withReply } from "./document.ts";

/**
 * The cycle of a chat in one Markdown file. A save of the file starts a cycle: `read` takes the message at the end
 * of the file, `answer` gives it to the assistant, and `publish` writes the reply into the file. One token starts
 * on `idle`. `read` takes it, and while the cycle runs a busy binding, a message or a reply stands in its place;
 * the end of `publish`, or of a `read` that found no message, puts a token on `idle` again. So one cycle runs at
 * a time and the reads and writes of the file never overlap:
 * `idle + read:busy + messages + answer:busy + replies + publish:busy = 1` at every commit. The `:busy` places
 * are not written in this file: the runtime adds one for each of the three transitions (see
 * `markdownChatPlaces`).
 *
 * The words of this file are those of the runtime (`packages/runtime/docs/handlers.md`). A handler transition is
 * a transition whose outputs depend on a result from outside the net. An execution pairs one with the Durable
 * task that gets that result. An operation is one start of a handler transition; its id names it for the task.
 * The work, a word of this file only, is the function that the task calls for one operation, once or more.
 */

/**
 * The number of a block of the document: at most 15 digits, as a marker can carry. See `reader` for a file that has the
 * last one.
 */
const BlockNumber = int({ minimum: 1, maximum: 999_999_999_999_999 });

/** A message read from the file, and the number of the block for its reply. */
const Message = obj({ n: BlockNumber, text: str() });

/**
 * A reply to publish, as a token. It is `Reply` of the document with the numbers of a block: `publisher` gives
 * a parsed token to `publishReply` as a `Reply` of the document, so the compiler checks that the two agree.
 */
const Reply = obj({ n: BlockNumber, question: str(), answer: str() });
const messageOf = compile(Message);
const replyOf = compile(Reply);

/** A pi-schema schema becomes a colour set through `compile(schema).check`, so petri-net needs no schema library. */
function colourSet(name: string, schema: Schema): ColourSet {
	return { name, contains: compile(schema).check };
}

const save: ColourSet = { name: "Save", contains: (token) => token === "save" };
const turn: ColourSet = { name: "Turn", contains: (token) => token === "turn" };
/** The value of a result that says nothing more than its variant. */
const unit: ColourSet = { name: "Unit", contains: (token) => token === null };
const message = colourSet("Message", Message);
const reply = colourSet("Reply", Reply);

/** One token for each "the file was saved". A save says only that the file may hold a message. */
const saves: Place = { id: placeId("saves"), colourSet: save };
/** The one token of the cycle, here while no cycle runs. */
export const idle: Place = { id: placeId("idle"), colourSet: turn };
/** Holds the message that `read` found, with the number of the block for its reply, until `answer` takes it. */
export const messages: Place = { id: placeId("messages"), colourSet: message };
/** Holds the reply that `answer` gave, an answer or a note, until `publish` takes it. */
export const replies: Place = { id: placeId("replies"), colourSet: reply };

/** Reads the file after a save. It holds the cycle's token, so no other handler reads or writes the file meanwhile. */
export const read: HandlerTransition<"save" | "turn"> = {
	id: transitionId("read"),
	variables: { save, turn },
	guard: () => true,
	inputs: [
		{ place: saves, variables: ["save"] },
		{ place: idle, variables: ["turn"] },
	],
	variants: {
		message: { value: message, outputs: [{ place: messages, expression: (_binding, value) => [value] }] },
		nothing: { value: unit, outputs: [{ place: idle, expression: ({ turn: token }) => [token] }] },
	},
};

/** Gives a message to the assistant and waits for the end. Both variants give a reply to publish. */
export const answer: HandlerTransition<"message"> = {
	id: transitionId("answer"),
	variables: { message },
	guard: () => true,
	inputs: [{ place: messages, variables: ["message"] }],
	variants: {
		answered: { value: reply, outputs: [{ place: replies, expression: (_binding, value) => [value] }] },
		unanswered: { value: reply, outputs: [{ place: replies, expression: (_binding, value) => [value] }] },
	},
};

/**
 * Writes a reply into the file. Its end gives the cycle's token back, and one save: the write is a save of the
 * file, so the next cycle reads what the user wrote while this one ran.
 */
export const publish: HandlerTransition<"reply"> = {
	id: transitionId("publish"),
	variables: { reply },
	guard: () => true,
	inputs: [{ place: replies, variables: ["reply"] }],
	variants: {
		published: {
			value: unit,
			outputs: [
				{ place: idle, expression: () => ["turn"] },
				{ place: saves, expression: () => ["save"] },
			],
		},
	},
};

/**
 * The places of the chat net, as the `Net` that `createRuntime` takes. It has no transition: `read`, `answer`
 * and `publish` above are handler transitions, which the runtime takes from `markdownChatExecutions` and
 * expands. For each such `t` the net that runs, `runtime.net`, has a start transition `t`, a place `t:busy` that
 * holds the binding while the task works, a place `t:result` for what the task gives, and an end transition
 * `t:v` for each variant `v`, such as `read:message`. Those are the names that the log and a view show.
 */
export const markdownChatPlaces: Net = { places: [saves, idle, messages, replies], transitions: [] };

/** The token of the cycle on `idle`. The host enqueues it once for a net instance. */
export const initialMarking: Marking = { [idle.id]: ["turn"] };

/** The marking of one "the file was saved": one token on `saves`, for the host to enqueue. */
export const oneSave: Marking = { [saves.id]: ["save"] };

/**
 * The chat file outside the net. The user can change it at any time, also between a read and a write. A `Version`
 * names one state of the file's content: the net only hands it from a read back to a write.
 */
export type ChatFile<Version> = {
	/** The text of the file and the version of that text. A missing file reads as the empty text. */
	readonly read: () => Promise<{ readonly text: string; readonly version: Version }>;
	/**
	 * Writes `text`, which was computed from the text at `version`. When it finds that the file changed since that
	 * read, it writes nothing and answers `changed`, so the write does not remove what the user saved before the
	 * check. A save between the check and the write can still be lost: `diskFile` says how small that window is.
	 */
	readonly write: (text: string, version: Version) => Promise<"written" | "changed">;
};

/**
 * How a message to the assistant ended. `unanswered` is final: the same request can get no answer later. Its
 * `reason` is a short name, such as `model_error`; `detail` is what more is known, such as the text of the error.
 */
type AssistantEnd =
	| { readonly status: "answered"; readonly text: string }
	| { readonly status: "unanswered"; readonly reason: string; readonly detail: string | undefined };

/**
 * The assistant outside the net. The request id names the message, so a second call with the same id, as after a
 * crash, waits for the end of the first and asks nothing again. The call stops waiting when `signal` aborts.
 */
export type Assistant = {
	readonly ask: (message: string, requestId: string, signal: Signal) => Promise<AssistantEnd>;
};

/**
 * A message that got no answer, for the host to show. The file gets only a note with the reason, and the token of
 * the reply holds only that note: the detail can be long, and nothing in the net reads it.
 */
export type Unanswered = {
	/** The number of the block that holds the note. */
	readonly n: number;
	readonly reason: string;
	readonly detail: string | undefined;
};

/** The answer written for a message that got none, so the file shows the failure and the user can ask again. */
function unansweredNote(reason: string): string {
	return `The assistant did not answer this message (${reason}). Write the message again to ask again.`;
}

/**
 * The user can save while `publish` works. Past this many changed files in a row the work throws, and its task runs it
 * again later.
 */
const publishAttempts = 3;

/**
 * Puts the reply into the file, and says whether this call wrote it. A file that has the reply stays as it is:
 * that is a second run after a crash. When the file changed between the read and the write, it reads again, so the
 * reply goes into the newest text.
 */
async function publishReply<Version>(file: ChatFile<Version>, toPublish: DocumentReply): Promise<"written" | "there"> {
	for (let attempt = 0; attempt < publishAttempts; attempt += 1) {
		const { text, version } = await file.read();
		const next = withReply(text, toPublish);
		if (next === text) {
			return "there";
		}
		if ((await file.write(next, version)) === "written") {
			return "written";
		}
	}
	throw new Error(
		`The file changed during each of ${String(publishAttempts)} attempts to write reply ${String(toPublish.n)}.`,
	);
}

/** What the handlers tell the host, for its log. The net does not depend on it. */
export type Notices = {
	/** A run of `publish` wrote block `n` into the file. A run that found the block there says nothing. */
	readonly published: (n: number) => void;
	/** The assistant did not answer a message. Each run of `answer` says it: a run again after a crash says it again. */
	readonly unanswered: (unanswered: Unanswered) => void;
};

/** The work of one operation outside the net: it gives the result, or throws for a bug or an outage. */
type Work = (input: ExecutionInput, signal: Signal) => Promise<HandlerResult>;

/** The result, when its value is in the colour set of its variant. The net would refuse another one for ever. */
function fitting(transition: HandlerTransition, result: HandlerResult): HandlerResult {
	if (transition.variants[result.variant]?.value.contains(result.value) !== true) {
		throw new Error(`the result ${JSON.stringify(result)} of ${transition.id} does not fit the net`);
	}
	return result;
}

/**
 * The checkpoint of a task of `retrying`. `resumed` counts the runs after a crash since the task last committed
 * another state; a checkpoint stored before it existed has none.
 */
type RetryingState = { readonly phase: "run"; readonly resumed?: number };

/**
 * The native task of a handler transition. The Petrus runtime retries nothing, and work that ends with no result
 * holds its tokens for ever. So the task ends only with a result that fits the net: after a throw, or a result
 * that does not fit, it reports the error, sleeps `retryDelayMs` and runs the work again. After a crash Durable
 * runs it again too, so the work runs at least once for one operation. A second run is harmless: `publish`
 * finds its block in the file, and `answer` finds what it asked under the id of the operation.
 *
 * Durable faults a task that crashes cut off five times in a row (its `restartLimit`) with no new state in
 * between, and a faulted task holds its tokens for ever. Such crashes are the host's, not the work's: kills while
 * `answer` waits through the model's retries would fault it, and Durable's own tasks already bound the model's
 * attempts. So a run after a crash first commits a new checkpoint, and Durable's count starts over.
 */
function retrying(
	transition: HandlerTransition,
	retryDelayMs: number,
	work: Work,
): Task<ExecutionInput, RetryingState, HandlerResult, object> {
	return defineTask<ExecutionInput, RetryingState, HandlerResult>({
		name: `markdown-chat:${transition.id}`,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			// `durable` is Durable's runtime of this task, not the Petrus runtime of the net.
			run: async ({ input, restarts, state }, durable, context) => {
				if (restarts !== undefined) {
					const resumed = (state.checkpoint.resumed ?? 0) + 1;
					await durable.commit(() => ({ status: "running", checkpoint: { phase: "run", resumed } }), context);
				}
				let result: HandlerResult;
				try {
					result = fitting(transition, await work(input, durable.signal));
				} catch (error) {
					// The signal is aborted when the Harness closes, and when the task is aborted. Either stops the
					// work: Durable ends this run of the task, and that is no failure.
					if (durable.signal.aborted) {
						throw error;
					}
					durable.report(error);
					await durable.sleepUntil(durable.now() + retryDelayMs, { phase: "run" }, context);
					return;
				}
				await durable.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
			},
		},
		// Durable's abort of the task itself, which no part of this host asks for. It gives no result, so the token
		// of the cycle would stay held.
		abort: (_task, durable, context) =>
			durable.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

/**
 * The executions of the three transitions, over the chat file and the assistant. Each is a native Durable task
 * that runs its work again `retryDelayMs` after a failure.
 */
export function markdownChatExecutions<Version>(
	file: ChatFile<Version>,
	assistant: Assistant,
	notices: Notices,
	retryDelayMs: number,
): readonly Execution[] {
	// A file whose highest block has the last number of `BlockNumber` leaves none for a reply. The result does not
	// fit the colour set of `message` then, `fitting` refuses it, and the task of `read` runs this again every
	// `retryDelayMs`, for ever, holding the token of the cycle: the host answers nothing until the highest number
	// in the file is a lower one.
	const reader: Work = async () => {
		const { text } = await file.read();
		const next = tail(text);
		return next === ""
			? { variant: "nothing", value: null }
			: { variant: "message", value: { n: nextReplyNumber(text), text: next } };
	};
	const answerer: Work = async (input, signal) => {
		const { n, text } = parse(messageOf, input.binding.message);
		// The id of the operation names the message: a second run of this work finds what the first one asked.
		const end = await assistant.ask(text, input.id, signal);
		if (end.status === "unanswered") {
			notices.unanswered({ n, reason: end.reason, detail: end.detail });
			return { variant: "unanswered", value: { n, question: text, answer: unansweredNote(end.reason) } };
		}
		return { variant: "answered", value: { n, question: text, answer: end.text } };
	};
	const publisher: Work = async (input) => {
		const toPublish = parse(replyOf, input.binding.reply);
		if ((await publishReply(file, toPublish)) === "written") {
			notices.published(toPublish.n);
		}
		return { variant: "published", value: null };
	};
	return [
		execution(read, retrying(read, retryDelayMs, reader)),
		execution(answer, retrying(answer, retryDelayMs, answerer)),
		execution(publish, retrying(publish, retryDelayMs, publisher)),
	];
}
