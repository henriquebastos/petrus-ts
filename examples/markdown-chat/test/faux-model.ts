import type { AssistantMessage, Message, Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

/**
 * What the model answers to a request, given the texts of the request's messages. `signal` aborts when the Harness
 * gives the request up, as at its close; a request that waits must end then, as a request to a real provider does.
 */
type Respond = (
	messages: readonly string[],
	signal: AbortSignal | undefined,
) => AssistantMessage | Promise<AssistantMessage>;

/** A model service in memory. It outlives a process, and records each request it got. */
export type FauxModel = {
	readonly models: Models;
	/** The model of the conversation's agent. */
	readonly ref: { readonly provider: string; readonly modelId: string };
	/** The texts of the messages of each request, in the order the requests came. */
	readonly requests: () => readonly (readonly string[])[];
	/** Sets what the model answers from now on. */
	readonly respond: (respond: Respond) => void;
};

/** The text of a message of a request or of the transcript. */
export function textOf(message: Message): string {
	if (typeof message.content === "string") {
		return message.content;
	}
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** The answer to a message, so a test can tell which message an answer is for. */
export function answerTo(message: string): string {
	return `Answer to: ${message}`;
}

/** A model that answers each request with `answerTo` its last message, until a test sets another answer. */
export function fauxModel(): FauxModel {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: (readonly string[])[] = [];
	let respond: Respond = (messages) => fauxAssistantMessage(answerTo(messages.at(-1) ?? ""));
	// The faux provider takes one scripted step for each request, so each request scripts the next one.
	const step = (
		context: { readonly messages: readonly Message[] },
		options: { readonly signal?: AbortSignal } | undefined,
	): AssistantMessage | Promise<AssistantMessage> => {
		faux.appendResponses([step]);
		const texts = context.messages.map(textOf);
		requests.push(texts);
		return respond(texts, options?.signal);
	};
	faux.setResponses([step]);
	return {
		models,
		ref: { provider: faux.getModel().provider, modelId: faux.getModel().id },
		requests: () => requests,
		respond: (next) => {
			respond = next;
		},
	};
}
