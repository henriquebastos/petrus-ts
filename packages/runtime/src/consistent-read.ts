import type { CommitChange, ConversationId, Harness } from "@earendil-works/pi-durable";

function affectsInstance(change: CommitChange, conversationId: ConversationId): boolean {
	if (change.type === "task") return change.value.conversationId === conversationId;
	return "conversationId" in change && change.conversationId === conversationId;
}

/**
 * Retry a read-only inspection if a document or task in this conversation changed during the read.
 * A scheduler can keep the same ID across several commits, including a budget change.
 */
export async function readStableInstance<T>(
	host: Pick<Harness, "observeCommits">,
	conversationId: ConversationId,
	read: () => Promise<T>,
): Promise<T> {
	let revision: symbol | undefined;
	const observation = host.observeCommits({
		advance: ({ changes }) => {
			if (changes.some((change) => affectsInstance(change, conversationId))) revision = Symbol();
		},
		end: () => undefined,
	});
	try {
		for (;;) {
			const before = revision;
			const value = await read();
			if (revision === before) return value;
		}
	} finally {
		observation.detach();
	}
}
