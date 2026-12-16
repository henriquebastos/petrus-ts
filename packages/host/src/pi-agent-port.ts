import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
	AgentChange,
	ConversationDocToken,
	ConversationId,
	Extension,
	Harness,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable";
import {
	AssistantEntry,
	defineDoc,
	defineExtension,
	defineTask,
	ROOT_CONVERSATION_ID,
	SubmissionSettled,
} from "@earendil-works/pi-durable";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import type {
	AgentDispatchHandle,
	AgentDispatchRequest,
	AgentPort,
	AgentSendRequest,
	OperationId,
} from "@petrus/drivers";
import { AgentSettled, externalConversationId, PendingOpsDoc } from "@petrus/drivers";
import { asConversationId } from "./facet.ts";
import { jsonValueSchema } from "./rpc-schemas.ts";

/** Durable mapping entry linking one `(instanceId, operationId)` to its Pi conversation and bridge task. */
export type PiAgentBinding = {
	readonly agentConversationId: ConversationId;
	readonly bridgeTaskId: TaskId;
	/** Set true only after `Conversation.submit` succeeds so crashes before submit retry cleanly without duplicates. */
	readonly submitted: boolean;
};

/** Root-conversation document indexing Pi agent conversations by `(instanceId, operationId)` for lookup-first dedup. */
export type PiAgentBindingsState = {
	readonly bindings: Record<string, PiAgentBinding>;
};

/** Durable root-conversation document preventing duplicate Pi conversations across crashes. */
export const PiAgentBindingsDoc: ConversationDocToken<PiAgentBindingsState> = defineDoc<PiAgentBindingsState>({
	kind: "petrus.host.pi-agent-bindings",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ bindings: {} }),
	checkpointWhen: () => false,
});

/** Configuration options for `createPiAgentPort`. */
export type PiAgentPortOptions = {
	/** Harness running Pi Durable conversations (or call `port.attach(harness)` after `Harness.open`). */
	readonly harness?: Harness | (() => Harness);
	/** Optional default `AgentChange` applied to newly spawned Pi agent conversations. */
	readonly defaultAgent?: AgentChange;
	/** Optional per-profile `AgentChange` overrides (e.g. specialized model or tool set per transition). */
	readonly profiles?: Readonly<Record<string, AgentChange>>;
	/** Fallback variant used when an assistant text reply is not JSON `{ variant, value }`. */
	readonly defaultVariant?: string;
	/** Variant used when a Pi submission settles `unanswered` (defaults to `"err"` only when declared). */
	readonly errorVariant?: string;
};

/** `AgentPort` backed by Pi Durable `Conversation.submit` + `SubmissionSettled`, with its bridge extension. */
export type PiAgentPort = AgentPort & {
	/** Install this extension in the Harness `Registry` before `harness.resume()` so bridge tasks recover cleanly. */
	readonly extension: Extension;
	/** Late-binds a `Harness` created after `createPiAgentPort` was passed to `openPetrusHost`. */
	readonly attach: (harness: Harness) => void;
};

type BridgeInput = {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly submissionKey: string;
	readonly agentConversationId: ConversationId;
	readonly allowedVariants: string[];
	readonly defaultVariant?: string;
	readonly errorVariant?: string;
};

type BridgeState = { readonly phase: "wait" };

const assistantOutcomeSchema = obj({
	variant: str({ minLength: 1 }),
	value: opt(jsonValueSchema),
	summary: opt(str()),
});
const validateAssistantOutcome = compile(assistantOutcomeSchema);

const piAgentBridgeTask = defineTask<BridgeInput, BridgeState, null>({
	name: "petrus.host.pi-agent-bridge",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: async (running, runtime, context) => {
			const signal = await runtime.readSignal(SubmissionSettled, running.input.submissionKey, context);
			if (signal === undefined) {
				await runtime.commit(
					() => ({
						status: "sleeping",
						signals: [SubmissionSettled.key(running.input.submissionKey)],
						checkpoint: { phase: "wait" },
					}),
					context,
				);
				return;
			}
			await runtime.commit(async (tx) => {
				if (signal.kind === "value") {
					await bridgeSettledSubmission(tx, running.input, signal.value);
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_running, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Pi Durable extension registering the `SubmissionSettled` -> `AgentSettled` bridge task. */
export const piAgentBridgeExtension: Extension = defineExtension({
	name: "petrus.host.pi-agent-bridge",
	tasks: [piAgentBridgeTask],
});

/** Computes the instance-scoped submission request id / notification key for one operation. */
export function piSubmissionRequestId(instanceId: ConversationId, opId: string): string {
	return `${String(instanceId)}:${opId}`;
}

/**
 * Creates a built-in `AgentPort` for Pi Coding Agent conversations.
 * Dispatches work via `Conversation.submit({ type: "input", requestId, notify: { taskId, key } })`
 * with instance-scoped request ids and settles the waiting `agent` transition when `SubmissionSettled` arrives.
 */
export function createPiAgentPort(options: PiAgentPortOptions = {}): PiAgentPort {
	let attached: Harness | undefined;
	const resolveHarness = (): Harness => {
		const candidate = typeof options.harness === "function" ? options.harness() : (options.harness ?? attached);
		if (candidate === undefined) {
			throw new Error("piAgentPort is not attached to a Harness");
		}
		return candidate;
	};
	return {
		extension: piAgentBridgeExtension,
		attach: (harness) => {
			attached = harness;
		},
		findByOperationId: async (instanceId, opId, signal) => {
			const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const binding = await readBinding(resolveHarness(), instanceId, opId, ctx);
			return binding?.submitted === true
				? { conversationId: externalConversationId(String(binding.agentConversationId)) }
				: undefined;
		},
		spawn: (request, signal) => dispatchToPi(resolveHarness(), options, request, undefined, signal),
		send: (request: AgentSendRequest, signal) =>
			dispatchToPi(resolveHarness(), options, request, asConversationId(request.conversationId), signal),
	};
}

async function dispatchToPi(
	harness: Harness,
	options: PiAgentPortOptions,
	request: AgentDispatchRequest,
	existingConversationId: ConversationId | undefined,
	signal: NonNullable<Context["abortSignal"]>,
): Promise<AgentDispatchHandle> {
	const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const submissionKey = piSubmissionRequestId(request.instanceId, request.operationId);
	const binding = await ensurePiBinding(harness, options, request, submissionKey, existingConversationId, ctx);
	const conversation = await harness.conversation(binding.agentConversationId, ctx);
	if (conversation === undefined) {
		throw new Error(`Pi agent conversation ${String(binding.agentConversationId)} not found`);
	}
	await configureProfileIfNeeded(conversation, options, request.profile, existingConversationId === undefined, ctx);
	await conversation.submit(
		{
			type: "input",
			content: request.prompt,
			requestId: submissionKey,
			notify: { taskId: binding.bridgeTaskId, key: submissionKey },
		},
		ctx,
	);
	await markBindingSubmitted(harness, request.instanceId, request.operationId, ctx);
	return { conversationId: externalConversationId(String(binding.agentConversationId)) };
}

async function markBindingSubmitted(
	harness: Harness,
	instanceId: ConversationId,
	opId: string,
	ctx: Context,
): Promise<void> {
	const key = bindingKey(instanceId, opId);
	await harness.commit(async (tx) => {
		const draft = await tx.doc(PiAgentBindingsDoc, ROOT_CONVERSATION_ID);
		const current = Object.hasOwn(draft.bindings, key) ? draft.bindings[key] : undefined;
		if (current !== undefined && !current.submitted) {
			draft.bindings[key] = { ...current, submitted: true };
		}
	}, ctx);
}

async function configureProfileIfNeeded(
	conversation: NonNullable<Awaited<ReturnType<Harness["conversation"]>>>,
	options: PiAgentPortOptions,
	profile: string | undefined,
	isNewConversation: boolean,
	ctx: Context,
): Promise<void> {
	if (!isNewConversation) {
		return;
	}
	const change = resolveProfileChange(options, profile);
	if (change !== undefined) {
		await conversation.configure(change, ctx);
	}
}

function resolveProfileChange(options: PiAgentPortOptions, profile: string | undefined): AgentChange | undefined {
	const byProfile = profile !== undefined ? options.profiles?.[profile] : undefined;
	return byProfile ?? options.defaultAgent;
}

async function ensurePiBinding(
	harness: Harness,
	options: PiAgentPortOptions,
	request: AgentDispatchRequest,
	submissionKey: string,
	existingConversationId: ConversationId | undefined,
	ctx: Context,
): Promise<PiAgentBinding> {
	const key = bindingKey(request.instanceId, request.operationId);
	return harness.commit(async (tx) => {
		const draft = await tx.doc(PiAgentBindingsDoc, ROOT_CONVERSATION_ID);
		const existing = Object.hasOwn(draft.bindings, key) ? draft.bindings[key] : undefined;
		if (existing !== undefined) {
			return {
				agentConversationId: existing.agentConversationId,
				bridgeTaskId: existing.bridgeTaskId,
				submitted: existing.submitted,
			};
		}
		const agentConversationId = await resolveOrCreateConversation(tx, existingConversationId);
		const bridgeTaskId = await createBridgeTask(tx, options, request, submissionKey, agentConversationId);
		const created: PiAgentBinding = { agentConversationId, bridgeTaskId, submitted: false };
		draft.bindings[key] = created;
		return created;
	}, ctx);
}

async function resolveOrCreateConversation(
	tx: Tx,
	existingConversationId: ConversationId | undefined,
): Promise<ConversationId> {
	if (existingConversationId !== undefined) {
		return existingConversationId;
	}
	const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
	return created.id;
}

function createBridgeTask(
	tx: Tx,
	options: PiAgentPortOptions,
	request: AgentDispatchRequest,
	submissionKey: string,
	agentConversationId: ConversationId,
): Promise<TaskId<null>> {
	const input: BridgeInput = {
		instanceId: request.instanceId,
		operationId: request.operationId,
		submissionKey,
		agentConversationId,
		allowedVariants: [...request.allowedVariants],
		...(options.defaultVariant !== undefined ? { defaultVariant: options.defaultVariant } : {}),
		...(options.errorVariant !== undefined ? { errorVariant: options.errorVariant } : {}),
	};
	return tx.createTask(piAgentBridgeTask, input, {
		ownership: { kind: "conversation" },
		conversationId: ROOT_CONVERSATION_ID,
		background: true,
	});
}

async function readBinding(
	harness: Harness,
	instanceId: ConversationId,
	opId: OperationId,
	ctx: Context,
): Promise<PiAgentBinding | undefined> {
	const doc = await harness.snapshot(PiAgentBindingsDoc, ROOT_CONVERSATION_ID, ctx);
	const key = bindingKey(instanceId, opId);
	return doc !== undefined && Object.hasOwn(doc.bindings, key) ? doc.bindings[key] : undefined;
}

function bindingKey(instanceId: ConversationId, opId: string): string {
	return `${String(instanceId)}::${opId}`;
}

type SettledValue = {
	readonly status: string;
	readonly type: string;
	readonly answer?: Parameters<Tx["entry"]>[1];
	readonly reason?: string;
};

async function bridgeSettledSubmission(tx: Tx, input: BridgeInput, settled: SettledValue): Promise<void> {
	const draft = await tx.doc(PendingOpsDoc, input.instanceId);
	const op = activeUnsettledOp(draft.ops, input.operationId);
	if (op === undefined) {
		return;
	}
	const payload = await deriveOutcomePayload(tx, input, settled);
	if (payload === undefined) {
		return;
	}
	const result = await tx.signal(op.taskId, AgentSettled, input.operationId, payload);
	if (result === "delivered") {
		op.delivered = true;
	}
}

function activeUnsettledOp<T extends { readonly delivered?: boolean; readonly dispatchFailed?: boolean }>(
	ops: Readonly<Record<string, T>>,
	opId: string,
): T | undefined {
	if (!Object.hasOwn(ops, opId)) {
		return undefined;
	}
	const op = ops[opId];
	return op !== undefined && op.delivered !== true && op.dispatchFailed !== true ? op : undefined;
}

async function deriveOutcomePayload(
	tx: Tx,
	input: BridgeInput,
	settled: SettledValue,
): Promise<{ readonly variant: string; readonly value: JsonValue; readonly summary?: string } | undefined> {
	if (settled.status === "done" && settled.answer !== undefined) {
		const text = await readAssistantText(tx, settled.answer);
		return parseAssistantReply(text, input);
	}
	// Never authorize a non-error variant on an unanswered submission: require explicit errorVariant or declared "err".
	const errorTarget = pickExplicitVariant(input.errorVariant, input.allowedVariants, "err");
	if (errorTarget === undefined) {
		return undefined;
	}
	return {
		variant: errorTarget,
		value: null,
		summary: `pi submission ${settled.status}${settled.reason !== undefined ? `: ${settled.reason}` : ""}`,
	};
}

async function readAssistantText(tx: Tx, answerId: Parameters<Tx["entry"]>[1]): Promise<string> {
	const entry = await tx.entry(AssistantEntry, answerId);
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") {
		return "";
	}
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function parseAssistantReply(
	text: string,
	input: BridgeInput,
): { readonly variant: string; readonly value: JsonValue; readonly summary?: string } | undefined {
	const stripped = stripMarkdownCodeFence(text.trim());
	if (stripped.startsWith("{") || stripped.startsWith("[")) {
		return parseStructuredOrError(stripped, input);
	}
	const fallback = pickExplicitVariant(input.defaultVariant, input.allowedVariants, "ok");
	if (fallback === undefined) {
		return undefined;
	}
	return { variant: fallback, value: null, ...(text !== "" ? { summary: text } : {}) };
}

function stripMarkdownCodeFence(trimmed: string): string {
	const match = /^```(?:[a-zA-Z0-9_-]+)?\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
	return match?.[1] !== undefined ? match[1].trim() : trimmed;
}

function parseStructuredOrError(
	trimmed: string,
	input: BridgeInput,
): { readonly variant: string; readonly value: JsonValue; readonly summary?: string } | undefined {
	const parsed = tryParseStructuredOutcome(trimmed, input.allowedVariants);
	if (parsed !== undefined) {
		return parsed;
	}
	// Never coerce an invalid or undeclared structured JSON reply into "ok" / defaultVariant.
	const errorTarget = pickExplicitVariant(input.errorVariant, input.allowedVariants, "err");
	if (errorTarget === undefined) {
		return undefined;
	}
	return { variant: errorTarget, value: null, summary: `invalid structured reply: ${trimmed.slice(0, 120)}` };
}

function tryParseStructuredOutcome(
	trimmed: string,
	allowedVariants: readonly string[],
): { readonly variant: string; readonly value: JsonValue; readonly summary?: string } | undefined {
	if (!trimmed.startsWith("{")) {
		return undefined;
	}
	const checked = validateJsonOutcome(trimmed);
	if (checked === undefined || !allowedVariants.includes(checked.variant)) {
		return undefined;
	}
	return buildOutcomeObject(checked);
}

function validateJsonOutcome(
	trimmed: string,
): { readonly variant: string; readonly value?: JsonValue; readonly summary?: string } | undefined {
	const parsed = parseJsonSafe(trimmed);
	if (parsed === undefined) {
		return undefined;
	}
	const checked = validateAssistantOutcome.validate(parsed);
	return checked.ok ? checked.value : undefined;
}

function parseJsonSafe(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function buildOutcomeObject(outcome: {
	readonly variant: string;
	readonly value?: JsonValue;
	readonly summary?: string;
}): { readonly variant: string; readonly value: JsonValue; readonly summary?: string } {
	return {
		variant: outcome.variant,
		value: outcome.value ?? null,
		...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
	};
}

function pickExplicitVariant(
	preferred: string | undefined,
	allowed: readonly string[],
	conventional: string,
): string | undefined {
	if (preferred !== undefined) {
		return allowed.includes(preferred) ? preferred : undefined;
	}
	return allowed.includes(conventional) ? conventional : undefined;
}
