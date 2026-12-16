import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { compile, int, obj, str } from "@earendil-works/pi-schema";
import type { IngressEmit, IngressEnv, IngressExtension, IngressRegistry } from "@petrus/host";
import {
	createIngressRegistry,
	defineIngress,
	fsWatchIngress,
	gitLocalConfigSchema,
	gitLocalIngress,
	SensorCursorsDoc,
	webhookHttpIngress,
} from "@petrus/host";
import type { Marking, PlaceId, Token } from "@petrus/petri-net";
import { placeId } from "@petrus/petri-net";

/** Durable commit metadata captured by the local Git sensor alongside its finite `seq` token. */
export type CommitMetadata = {
	readonly seq: number;
	readonly sha: string;
	readonly base: string;
};

const commitMetadataValidator = compile(
	obj({
		seq: int({ minimum: 1 }),
		sha: str({ minLength: 1 }),
		base: str(),
	}),
);

/** Key used in `SensorCursorsDoc` to persist commit SHA metadata for sequence number `seq`. */
export function commitMetadataKey(seq: number): string {
	return `commit-meta:${String(seq)}`;
}

/** Reads persisted commit metadata for `seq` from `SensorCursorsDoc`, if present. */
export async function readCommitMetadata(
	harness: Harness,
	instanceId: ConversationId,
	seq: number,
	context: Context,
): Promise<CommitMetadata | undefined> {
	const doc = await harness.snapshot(SensorCursorsDoc, instanceId, context);
	const raw = doc?.cursors[commitMetadataKey(seq)];
	if (raw === undefined) {
		return undefined;
	}
	const checked = commitMetadataValidator.validate(raw);
	return checked.ok ? checked.value : undefined;
}

/**
 * Returns an `IngressRegistry` whose `git.local` sensor enforces the finite `Seq` upper bound (`maxSeq`)
 * and normalizes both `tokenMode: "seq"` and legacy `tokenMode: "commit"` payloads to finite `seq` tokens.
 */
export function createReadinessIngressRegistry(maxSeq = 3): IngressRegistry {
	const wrappedGitLocal: IngressExtension = defineIngress({
		kind: "git.local",
		configSchema: gitLocalConfigSchema,
		start: (config, emit, env) => gitLocalIngress.start(config, wrapEmitForSeq(emit, env, maxSeq), env),
	});
	return createIngressRegistry([fsWatchIngress, webhookHttpIngress, wrappedGitLocal]);
}

function wrapEmitForSeq(emit: IngressEmit, env: IngressEnv, maxSeq: number): IngressEmit {
	return async (event) => {
		const mapped = await mapMarkingTokens(event.tokens, env, maxSeq);
		return emit({ requestId: event.requestId, tokens: mapped });
	};
}

async function mapMarkingTokens(tokens: Marking, env: IngressEnv, maxSeq: number): Promise<Marking> {
	const mapped: Record<PlaceId, Token[]> = {};
	for (const [place, list] of Object.entries(tokens)) {
		mapped[placeId(place)] = await mapPlaceTokens(list, env, maxSeq);
	}
	return mapped;
}

async function mapPlaceTokens(list: readonly Token[], env: IngressEnv, maxSeq: number): Promise<Token[]> {
	const out: Token[] = [];
	for (const token of list) {
		out.push(await mapSingleToken(token, env, maxSeq));
	}
	return out;
}

async function mapSingleToken(token: Token, env: IngressEnv, maxSeq: number): Promise<Token> {
	if (typeof token === "number") {
		assertWithinSeqBound(token, maxSeq);
		return token;
	}
	const checked = commitMetadataValidator.validate(token);
	if (!checked.ok) {
		return token;
	}
	const commit = checked.value;
	assertWithinSeqBound(commit.seq, maxSeq);
	if (env.writeCursor !== undefined) {
		await env.writeCursor(commitMetadataKey(commit.seq), commit);
	}
	return commit.seq;
}

function assertWithinSeqBound(seq: number, maxSeq: number): void {
	if (seq > maxSeq) {
		throw new Error(`commit seq ${String(seq)} exceeds finite net Seq domain (${String(maxSeq)})`);
	}
}
