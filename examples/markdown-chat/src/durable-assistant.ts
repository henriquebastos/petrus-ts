import type { JsonValue } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { AssistantEntry } from "@earendil-works/pi-durable";
import type { Assistant } from "./net.ts";

/** What the assistant needs of a Durable conversation: to submit an input and to read the entry of its answer. */
type AssistantConversation = Pick<Conversation, "submit" | "entries">;

/** The text of the assistant's message in the entry `id`. A submission that is done names such an entry. */
async function answerText(conversation: AssistantConversation, id: EntryId, context: Context): Promise<string> {
	const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
	const entry = page.items[0];
	const message = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
	if (message?.role !== "assistant") {
		throw new Error(`Entry ${String(id)} holds no message of the assistant.`);
	}
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** Durable's detail of an unanswered submission as text. For a model error it is the text of the error. */
function detailText(detail: JsonValue | undefined): string | undefined {
	return detail === undefined || typeof detail === "string" ? detail : JSON.stringify(detail);
}

/**
 * The assistant of a Durable conversation. `ask` submits the message as an input under the request id and waits
 * until Durable settles the submission; Durable's own tasks do the agent's work. A second call with the same
 * request id finds the same submission, so a message enters the transcript once.
 *
 * The conversation is a promise, because the runtime takes the executions before the Harness opens, and the
 * conversation exists only after. The host resolves it once it has the conversation; a call before that waits.
 */
export function durableAssistant(conversation: Promise<AssistantConversation>): Assistant {
	return {
		ask: async (message, requestId, signal) => {
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const bound = await conversation;
			const submission = await bound.submit({ type: "input", content: message, requestId }, context);
			const settled = await submission.wait(context);
			if (settled.status === "unanswered") {
				return { status: "unanswered", reason: settled.reason, detail: detailText(settled.detail) };
			}
			if (settled.type !== "input") {
				throw new Error(`Submission ${String(settled.id)} under the request id ${requestId} is no input.`);
			}
			return { status: "answered", text: await answerText(bound, settled.answer, context) };
		},
	};
}
