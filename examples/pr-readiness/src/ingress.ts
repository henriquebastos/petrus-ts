import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { arr, compile, int, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
	gitCommitMetadataKey,
	gitLocalConfigSchema,
	gitSensorScopeKey,
	scopedMetadataKey,
	sensorIntegrationScope,
	SensorCursorsDoc,
	WorkflowCatalogDoc,
} from "@petrus/host";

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

const open = { open: true } as const;
const catalog = compile(
	obj(
		{
			instances: map(obj({ versionId: str() }, open)),
			versions: map(
				obj({ ingress: opt(arr(obj({ id: str(), kind: str(), source: str(), config: unknown() }, open))) }, open),
			),
		},
		open,
	),
);
const cursors = compile(obj({ cursors: map(unknown()) }, open));
const gitConfig = compile(gitLocalConfigSchema);

/** The immutable version selects the sensor, repository and ref that supplied this instance. */
function metadataKey(raw: unknown, instanceId: string, seq: number): string | undefined {
	const parsed = catalog.validate(raw);
	if (!parsed.ok) return undefined;
	const record = parsed.value.instances[instanceId];
	if (record === undefined) return undefined;
	const sensor = parsed.value.versions[record.versionId]?.ingress?.find(
		(entry) => entry.id === "local-git" && entry.kind === "git.local" && entry.source === "review.git_commit",
	);
	return gitMetadataKey(sensor, seq);
}

function gitMetadataKey(
	sensor: { readonly id: string; readonly config: unknown } | undefined,
	seq: number,
): string | undefined {
	if (sensor === undefined) return undefined;
	const { id } = sensor;
	const config = gitConfig.validate(sensor.config);
	if (!config.ok) return undefined;
	const { repoId, repoPath, ref } = config.value;
	const scope = gitSensorScopeKey(repoId ?? basename(repoPath), ref, id);
	return scopedMetadataKey(sensorIntegrationScope("git.local", id), gitCommitMetadataKey(scope, seq));
}

export function commitMetadata(
	catalogDoc: unknown,
	cursorDoc: unknown,
	instanceId: string,
	seq: number,
): CommitMetadata | undefined {
	const key = metadataKey(catalogDoc, instanceId, seq);
	const doc = cursors.validate(cursorDoc);
	if (key === undefined || !doc.ok) return undefined;
	const checked = commitMetadataValidator.validate(doc.value.cursors[key]);
	return checked.ok && checked.value.seq === seq ? checked.value : undefined;
}

/** Reads persisted commit metadata for `seq` from `SensorCursorsDoc`, if present. */
export async function readCommitMetadata(
	harness: Harness,
	instanceId: ConversationId,
	seq: number,
	context: Context,
): Promise<CommitMetadata | undefined> {
	const versions = await harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, context);
	const doc = await harness.snapshot(SensorCursorsDoc, instanceId, context);
	return commitMetadata(versions, doc, String(instanceId), seq);
}
