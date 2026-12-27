import type { ConversationId } from "@earendil-works/pi-durable";
import type { Binding, TransitionId } from "@petrus/petri-net";
import type { Signal } from "@petrus/runtime";
import type { ExternalConversationId, OperationId } from "./pending-ops.ts";

/** Request passed to `AgentPort.spawn` to start an external agent session for an operation. */
export type AgentDispatchRequest = {
	readonly instanceId: ConversationId;
	readonly operationId: OperationId;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly prompt: string;
	readonly allowedVariants: readonly string[];
	readonly profile?: string;
};

/** Request passed to `AgentPort.send` to continue an existing external agent conversation. */
export type AgentSendRequest = AgentDispatchRequest & {
	readonly conversationId: ExternalConversationId;
};

/** Handle identifying the external agent conversation linked to an operation. */
export type AgentDispatchHandle = {
	readonly conversationId: ExternalConversationId;
};

/**
 * Seam for dispatching `agent` driver work outside Pi Durable transactions.
 * `findByOperationId` keys lookups by `(instanceId, operationId)` so lookup-first deduplication
 * never collides across distinct net instances sharing one port within one Durable store.
 * An `AgentPort` instance is scoped to a single Durable store; hosts spanning independent stores
 * must use separate port instances or store-prefixed keys.
 */
export type AgentPort = {
	/** Looks up an already-dispatched agent conversation for `(instanceId, operationId)`, or `undefined`. */
	readonly findByOperationId: (
		instanceId: ConversationId,
		operationId: OperationId,
		signal: Signal,
	) => Promise<AgentDispatchHandle | undefined>;
	/** Idempotently withdraw only this operation if still queued. Ignore absent and already placed work. */
	readonly withdrawQueued?: (instanceId: ConversationId, operationId: OperationId) => Promise<void>;
	/** Starts a new external agent conversation for `request`. */
	readonly spawn: (request: AgentDispatchRequest, signal: Signal) => Promise<AgentDispatchHandle>;
	/** Sends a message to an existing external agent conversation for `request`. */
	readonly send: (request: AgentSendRequest, signal: Signal) => Promise<AgentDispatchHandle>;
};

/** Command invocation passed to an injected `ShellRunner` seam. */
export type ShellCommand = {
	readonly instanceId: ConversationId;
	readonly operationId: OperationId;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
	readonly signal: Signal;
};

/** Outcome returned by an injected `ShellRunner` seam. */
export type ShellCommandResult = {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut?: boolean;
};

/**
 * Seam executing bounded commands outside Pi Durable transactions with cancellation support.
 * Because commands run outside transactions and Pi Durable retries the phase if the process crashes before commit,
 * hosts running commands with external side effects should make execution idempotent using
 * `(command.instanceId, command.operationId)`.
 * The built-in `shellDriver` redacts configured secret-like `command.env` values and common credential/token patterns
 * from `stdout`/`stderr` before persistence (`boundOutput`, `ArtifactStore`, and markings/logs); runners that forward
 * additional external secrets should redact them before returning `ShellCommandResult`.
 */
export type ShellRunner = {
	readonly run: (command: ShellCommand) => Promise<ShellCommandResult>;
};
