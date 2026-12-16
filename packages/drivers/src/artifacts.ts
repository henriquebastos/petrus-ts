import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson, isJsonValue } from "@earendil-works/chord/json";
import type { ConversationDocFamilyToken, ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import { defineDocFamily } from "@earendil-works/pi-durable";

/** An artifact identifier within a net instance conversation. The brand stops an operation id or plain string from being used as an artifact id. */
export type ArtifactId = string & { readonly __brand: "ArtifactId" };

/** Brands an artifact id. Every `ArtifactId` comes from here. */
export function artifactId(id: string): ArtifactId {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- brand constructor: the only place that creates an ArtifactId
	return id as ArtifactId;
}

/** Durable large payload stored outside Petri net markings so tokens remain small and finite. */
export type ArtifactRecord = {
	readonly id: ArtifactId;
	readonly kind: string;
	readonly content: string;
	readonly metadata?: Readonly<Record<string, JsonValue>>;
	readonly createdAt: number;
};

/** Input for writing an artifact record keyed by `id`. */
export type ArtifactInput = {
	readonly id: ArtifactId;
	readonly kind: string;
	readonly content: string;
	readonly metadata?: Readonly<Record<string, JsonValue>>;
	readonly createdAt: number;
};

/** Minimal Harness surface needed by `createArtifactStore`. */
export type ArtifactHost = Pick<Harness, "commit" | "snapshot">;

/** Store for durable artifacts keyed by `artifactId` within a net instance conversation. */
export type ArtifactStore = {
	/** Stores an artifact in its own commit and returns its `artifactId`. */
	readonly put: (conversationId: ConversationId, artifact: ArtifactInput, context: Context) => Promise<ArtifactId>;
	/** Reads a stored artifact by `artifactId`, or `undefined` when absent. */
	readonly get: (
		conversationId: ConversationId,
		artifactId: ArtifactId,
		context: Context,
	) => Promise<Readonly<ArtifactRecord> | undefined>;
	/** Stores an artifact inside an existing Pi Durable transaction and returns its `artifactId`. */
	readonly putInTx: (tx: Tx, conversationId: ConversationId, artifact: ArtifactInput) => Promise<ArtifactId>;
};

/** Durable Pi Durable document family holding artifacts keyed by `artifactId`. */
export const ArtifactDoc: ConversationDocFamilyToken<ArtifactRecord, null> = defineDocFamily<ArtifactRecord, null>({
	kind: "petrus.artifact",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: () => ({ id: artifactId(""), kind: "", content: "", createdAt: 0 }),
	checkpointWhen: () => false,
});

/** Writes an artifact inside `tx` under `artifact.id` and returns `artifact.id`. */
export async function putArtifactInTx(
	tx: Tx,
	conversationId: ConversationId,
	artifact: ArtifactInput,
): Promise<ArtifactId> {
	if (artifact.id === "") {
		throw new TypeError("artifact id must be non-empty");
	}
	const draft = await tx.doc(ArtifactDoc, conversationId, artifact.id, null);
	draft.id = artifact.id;
	draft.kind = artifact.kind;
	draft.content = artifact.content;
	draft.createdAt = artifact.createdAt;
	applyMetadata(draft, artifact.metadata);
	return artifact.id;
}

/** Reads an artifact by `artifactId` from `host`, or returns `undefined` when absent. */
export function getArtifact(
	host: Pick<Harness, "snapshot">,
	conversationId: ConversationId,
	artifactId: ArtifactId,
	context: Context,
): Promise<Readonly<ArtifactRecord> | undefined> {
	return host.snapshot(ArtifactDoc, conversationId, artifactId, context);
}

/** Creates a durable `ArtifactStore` backed by `ArtifactDoc` on `host`. */
export function createArtifactStore(host: ArtifactHost): ArtifactStore {
	return {
		put: (conversationId, artifact, context) =>
			host.commit((tx) => putArtifactInTx(tx, conversationId, artifact), context),
		get: (conversationId, artifactId, context) => getArtifact(host, conversationId, artifactId, context),
		putInTx: (tx, conversationId, artifact) => putArtifactInTx(tx, conversationId, artifact),
	};
}

function applyMetadata(
	draft: { metadata?: Record<string, JsonValue> },
	metadata: Readonly<Record<string, JsonValue>> | undefined,
): void {
	if (metadata === undefined) {
		Reflect.deleteProperty(draft, "metadata");
		return;
	}
	const copied = copyJson(metadata);
	if (!isJsonObject(copied)) {
		throw new TypeError("artifact metadata must be a JSON object");
	}
	draft.metadata = copied;
}

function isJsonObject(value: JsonValue): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value) && isJsonValue(value);
}
