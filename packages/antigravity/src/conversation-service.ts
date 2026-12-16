import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { messageOf, redactSecrets } from "./secrets.ts";

/** The part of `fetch` that the language server client uses, so tests pass a typed fake. */
export type HttpFetch = (
	url: string,
	init: {
		readonly method: "POST";
		readonly headers: Readonly<Record<string, string>>;
		readonly body: string;
		readonly signal: AbortSignal;
	},
) => Promise<{ readonly status: number; readonly text: () => Promise<string> }>;

/** A request to `ConversationService/CreateConversation`. */
export type CreateConversationRequest = {
	readonly title: string;
	readonly prompt: string;
	readonly tags: readonly string[];
	readonly projectId: string | undefined;
	readonly model: string | undefined;
};

/** A request to `ConversationService/ListConversations`. All filters must match. */
export type ListConversationsRequest = {
	readonly tags?: readonly string[];
	readonly projectId: string | undefined;
	readonly pageSize: number;
};

/** One conversation of a list: its id and the title the user sees, when it has one. */
export type ConversationListing = { readonly id: string; readonly title: string | undefined };

/** A client of the language server's `product.v1.ConversationService` over Connect HTTP+JSON. */
export type ConversationService = {
	/** Creates a conversation that starts on the prompt and returns its id. */
	readonly create: (request: CreateConversationRequest, signal: AbortSignal) => Promise<string>;
	/** Lists conversations, archived ones included, most recently modified first. */
	readonly list: (request: ListConversationsRequest, signal: AbortSignal) => Promise<readonly ConversationListing[]>;
};

const createAnswer = compile(obj({ conversation: obj({ id: str({ minLength: 1 }) }, { open: true }) }, { open: true }));
const listAnswer = compile(
	obj(
		{
			conversations: opt(
				arr(
					obj(
						{ id: str({ minLength: 1 }), annotations: opt(obj({ title: opt(str()) }, { open: true })) },
						{ open: true },
					),
				),
			),
		},
		{ open: true },
	),
);

/**
 * Creates a `ConversationService` client. Every request carries the CSRF token, and no error message ever
 * repeats it: a failed answer names the method and the HTTP status, with the redacted start of the body.
 */
export function createConversationService(options: {
	readonly address: string;
	readonly csrfToken: string;
	readonly fetch: HttpFetch;
}): ConversationService {
	const call = async (method: string, body: object, signal: AbortSignal): Promise<unknown> => {
		const url = `http://${options.address}/product.v1.ConversationService/${method}`;
		const headers = {
			"content-type": "application/json",
			"connect-protocol-version": "1",
			"x-antigravity-csrf-token": options.csrfToken,
		};
		const answer = await send(options, url, { method: "POST", headers, body: JSON.stringify(body), signal }, method);
		const text = await answer.text();
		if (answer.status !== 200) {
			const detail = redactSecrets(text, [options.csrfToken]);
			throw new Error(`ConversationService/${method} answered HTTP ${String(answer.status)}: ${detail}`);
		}
		return parseAnswer(text, method);
	};
	return {
		create: async (request, signal) => {
			const value = await call("CreateConversation", createBody(request), signal);
			const parsed = createAnswer.validate(value);
			if (!parsed.ok) {
				throw new Error("ConversationService/CreateConversation answered without conversation.id");
			}
			return parsed.value.conversation.id;
		},
		list: async (request, signal) => {
			const value = await call("ListConversations", listBody(request), signal);
			return listingsOf(value);
		},
	};
}

async function send(
	options: { readonly fetch: HttpFetch; readonly csrfToken: string },
	url: string,
	init: Parameters<HttpFetch>[1],
	method: string,
): ReturnType<HttpFetch> {
	try {
		return await options.fetch(url, init);
	} catch (error) {
		const detail = redactSecrets(messageOf(error), [options.csrfToken]);
		throw new Error(`ConversationService/${method} is unreachable: ${detail}`, { cause: error });
	}
}

function parseAnswer(text: string, method: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`ConversationService/${method} answered with no JSON`, { cause: error });
	}
}

function createBody(request: CreateConversationRequest): object {
	return {
		title: request.title,
		tags: request.tags,
		prompt: [{ text: request.prompt }],
		...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
		...(request.model !== undefined ? { model: request.model } : {}),
	};
}

function listBody(request: ListConversationsRequest): object {
	return {
		pageSize: request.pageSize,
		includeArchived: true,
		...(request.tags !== undefined ? { tags: request.tags } : {}),
		...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
	};
}

function listingsOf(value: unknown): readonly ConversationListing[] {
	const parsed = listAnswer.validate(value);
	if (!parsed.ok) {
		throw new Error("ConversationService/ListConversations answered an unexpected shape");
	}
	return (parsed.value.conversations ?? []).map((conversation) => ({
		id: conversation.id,
		title: conversation.annotations?.title,
	}));
}
