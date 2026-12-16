import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { arr, compile, int, obj, str } from "@earendil-works/pi-schema";
import type { AgentDispatchHandle, AgentDispatchRequest, AgentPort } from "@petrus/drivers";
import { externalConversationId } from "@petrus/drivers";

/** One persisted spawn record written by the non-idempotent file-backed fake `AgentPort`. */
export type RecordedAgentSpawn = {
	readonly instanceId: number;
	readonly operationId: string;
	readonly conversationId: string;
};

const spawnStoreValidator = compile(
	obj({
		spawns: arr(
			obj({
				instanceId: int(),
				operationId: str({ minLength: 1 }),
				conversationId: str({ minLength: 1 }),
			}),
		),
	}),
);

/** Reads all recorded `spawn` invocations persisted in `storePath`. */
export function readSpawnLog(storePath: string): readonly RecordedAgentSpawn[] {
	if (!existsSync(storePath)) {
		return [];
	}
	const parsed: unknown = JSON.parse(readFileSync(storePath, "utf8"));
	const checked = spawnStoreValidator.validate(parsed);
	if (!checked.ok) {
		throw new Error(`corrupt fake agent store: ${checked.errors.map((e) => e.message).join("; ")}`);
	}
	return checked.value.spawns;
}

function appendSpawnRecord(storePath: string, request: AgentDispatchRequest): RecordedAgentSpawn {
	const existing = readSpawnLog(storePath);
	// Strictly NON-idempotent: every `spawn` call creates a brand-new conversation even for a duplicate (instanceId, opId).
	const next: RecordedAgentSpawn = {
		instanceId: Number(request.instanceId),
		operationId: request.operationId,
		conversationId: `ext-conv-${String(existing.length + 1)}`,
	};
	writeFileSync(storePath, JSON.stringify({ spawns: [...existing, next] }, null, 2), "utf8");
	return next;
}

/**
 * Creates a file-backed, strictly NON-idempotent fake `AgentPort` shared across real `SIGKILL` restarts.
 * If lookup-first via `findByOperationId` ever fails, `spawn` creates a duplicate conversation and fails the test.
 */
export function createFileAgentPort(
	storePath: string,
	onAfterSpawn?: (record: RecordedAgentSpawn) => Promise<void> | void,
): AgentPort {
	return {
		findByOperationId: (instanceId, opId) => {
			const hit = readSpawnLog(storePath).find(
				(entry) => entry.instanceId === Number(instanceId) && entry.operationId === opId,
			);
			const handle: AgentDispatchHandle | undefined =
				hit !== undefined ? { conversationId: externalConversationId(hit.conversationId) } : undefined;
			return Promise.resolve(handle);
		},
		spawn: async (request) => {
			const record = appendSpawnRecord(storePath, request);
			await onAfterSpawn?.(record);
			return { conversationId: externalConversationId(record.conversationId) };
		},
		send: (request) => Promise.resolve({ conversationId: request.conversationId }),
	};
}
