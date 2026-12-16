import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { arr, compile, int, obj, str } from "@earendil-works/pi-schema";
import type { AgentDispatchRequest, AgentPort, ArtifactId } from "@petrus/drivers";
import { artifactId, createArtifactStore } from "@petrus/drivers";
import type { Clock } from "@petrus/runtime";

/** Durable review findings stored in `ArtifactStore` so subsequent reviews inherit findings across skipped commits. */
export type StoredReviewFindings = {
	readonly seq: number;
	readonly findings: readonly string[];
};

const storedFindingsValidator = compile(
	obj({
		seq: int({ minimum: 1 }),
		findings: arr(str({ minLength: 1 })),
	}),
);

const reviewWorkValidator = compile(
	obj({
		w: obj({ c: int({ minimum: 1 }), m: int({ minimum: 0 }) }),
	}),
);

/** Deterministic `ArtifactId` for review findings recorded at commit sequence `seq`. */
export function reviewFindingsArtifactId(seq: number): ArtifactId {
	return artifactId(`review-findings:${String(seq)}`);
}

/** Persists review findings for commit `seq` into the instance's Pi Durable `ArtifactStore`. */
export async function saveReviewFindings(
	harness: Harness,
	instanceId: ConversationId,
	seq: number,
	findings: readonly string[],
	clock: Clock,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ArtifactId> {
	const id = reviewFindingsArtifactId(seq);
	const payload: StoredReviewFindings = { seq, findings: [...findings] };
	const store = createArtifactStore(harness);
	await store.put(
		instanceId,
		{ id, kind: "review-findings", content: JSON.stringify(payload), createdAt: clock.now() },
		context,
	);
	return id;
}

/** Reads persisted review findings for commit `seq` from `ArtifactStore`, or `undefined` when absent. */
export async function readReviewFindings(
	harness: Harness,
	instanceId: ConversationId,
	seq: number,
	context: Context = BACKGROUND_CONTEXT,
): Promise<StoredReviewFindings | undefined> {
	const store = createArtifactStore(harness);
	const record = await store.get(instanceId, reviewFindingsArtifactId(seq), context);
	if (record === undefined) {
		return undefined;
	}
	return parseStoredFindings(record.content);
}

/** Parses `Work = { c, m }` from a `review.review` transition binding, if valid. */
export function parseReviewWorkBinding(binding: unknown): { readonly c: number; readonly m: number } | undefined {
	const checked = reviewWorkValidator.validate(binding);
	return checked.ok ? checked.value.w : undefined;
}

/**
 * Wraps `basePort` so every `review.review` dispatch loads prior findings for `w.m` from `ArtifactStore`
 * and appends them directly to the reviewer prompt — preserving finding continuity across skipped commits.
 */
export function createReviewMemoryAgentPort(basePort: AgentPort, getHarness: () => Harness | undefined): AgentPort {
	return {
		findByOperationId: (instanceId, opId, signal) => basePort.findByOperationId(instanceId, opId, signal),
		spawn: async (request, signal) => {
			const enriched = await enrichReviewPrompt(request, getHarness());
			return basePort.spawn(enriched, signal);
		},
		send: (request, signal) => basePort.send(request, signal),
	};
}

async function enrichReviewPrompt(
	request: AgentDispatchRequest,
	harness: Harness | undefined,
): Promise<AgentDispatchRequest> {
	const priorSeq = priorSeqOf(request, harness);
	if (priorSeq === undefined || harness === undefined) {
		return request;
	}
	const prior = await readReviewFindings(harness, request.instanceId, priorSeq, BACKGROUND_CONTEXT);
	if (prior === undefined || prior.findings.length === 0) {
		return request;
	}
	const bullets = prior.findings.map((item) => `- ${item}`).join("\n");
	return {
		...request,
		prompt: `${request.prompt}\nPrior findings from commit seq ${String(priorSeq)}:\n${bullets}`,
	};
}

function priorSeqOf(request: AgentDispatchRequest, harness: Harness | undefined): number | undefined {
	if (request.transition !== "review.review" || harness === undefined) {
		return undefined;
	}
	const work = parseReviewWorkBinding(request.binding);
	return work !== undefined && work.m > 0 ? work.m : undefined;
}

function parseStoredFindings(raw: string): StoredReviewFindings | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		const checked = storedFindingsValidator.validate(parsed);
		return checked.ok ? checked.value : undefined;
	} catch {
		return undefined;
	}
}
