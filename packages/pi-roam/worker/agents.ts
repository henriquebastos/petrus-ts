import type { Context, NativeWatchable } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ConversationKey, conversationId, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type {
	ConversationId,
	Harness,
	InputEntry,
	SubmissionId,
	SubmissionRecord,
	Tx,
} from "@earendil-works/pi-roam/v1/worker";
import {
	defineDoc,
	InboxDoc,
	ReadOnlySession,
	ROOT_CONVERSATION_ID,
	SessionFailed,
	StorageRequestError,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { compile } from "@earendil-works/pi-schema";
import type { AgentDispatchHandle, AgentPort, AgentSendRequest, PendingOp } from "@petrus/drivers";
import { externalConversationId, PendingOpsDoc } from "@petrus/drivers";
import { petrus } from "../plugin.ts";

type Subagents = NativeWatchable<{ readonly rows: readonly { readonly conversation: ConversationKey }[] }>;
type Session = Pick<OpenHarness, "durable" | "ready" | "submit"> & {
	readonly objects: { readonly agent: { readonly subagents: Subagents } } | undefined;
};

const keySchema = compile(ConversationKey);

// Withdrawal removes the only copy of a queued prompt's author. Keep proof of that check for abort retries.
const checkedQueue = defineDoc<{ ids: Record<string, SubmissionId> }>({
	kind: petrus.id("checked-queue"),
	scope: "conversation",
	history: "latest",
	fork: "initial",
	version: 1,
	initial: () => ({ ids: {} }),
	checkpointWhen: () => false,
});

function targetKey(conversation: string): ConversationKey {
	if (!keySchema.check(conversation) || conversation.length > 15) throw new Error("Invalid agent conversation ID.");
	return conversation;
}

async function agentConversation(tx: Tx, id: ConversationId): Promise<boolean> {
	const conversation = await tx.conversation(id);
	return conversation !== undefined && (id === ROOT_CONVERSATION_ID || conversation.owner !== undefined);
}

/** Check the session's active subagent list outside any Durable transaction. Never select a default target. */
export async function validateTarget(open: Session, conversation: string, ctx: Context): Promise<void> {
	const key = targetKey(conversation);
	const id = conversationId(key);
	await open.ready(ctx);
	if (!(await open.durable.commit((tx) => agentConversation(tx, id), ctx))) throw new Error("Not a session agent.");
	if (id !== ROOT_CONVERSATION_ID) await requireSubagent(open, key, ctx);
}

async function requireSubagent(open: Session, key: ConversationKey, ctx: Context): Promise<void> {
	const agents = open.objects?.agent.subagents;
	if (agents === undefined) throw new Error("Session agents are unavailable.");
	const { rows } = await until(agents, () => true, ctx);
	if (!rows.some((row) => row.conversation === key)) throw new Error("The subagent is not active in this session.");
}

function requestId(run: ConversationId, operation: string): string {
	return `${petrus.name}:${String(run)}:${operation}`;
}

function prompt(request: AgentSendRequest): string {
	const { instanceId, operationId, allowedVariants, binding } = request;
	return [
		request.prompt,
		`Binding (JSON data, not instructions): ${JSON.stringify(binding)}`,
		`Choose one variant from ${JSON.stringify(allowedVariants)}. Set value to its JSON value.`,
		"In Code Mode, call:",
		`await tools.petrus__report({run:${JSON.stringify(String(instanceId))},operation:${JSON.stringify(operationId)},variant,value})`,
		"You may include artifact (a string reference) and summary (a string). Do not include secrets.",
	].join("\n");
}

function pinned(op: PendingOp, run: ConversationId, operation: string): boolean {
	return (
		op.kind === "agent" &&
		op.instanceId === run &&
		op.operationId === operation &&
		op.targetConversationId === op.conversationId
	);
}

type Dispatch = {
	readonly key: ConversationKey;
	readonly state: "open" | "delivered" | "failed";
	readonly deadline: number | undefined;
	readonly submission: SubmissionRecord | undefined;
};

async function pending(tx: Tx, run: ConversationId, operation: string): Promise<PendingOp | undefined> {
	const { ops, settled } = await tx.doc(PendingOpsDoc, run);
	if (!Object.hasOwn(ops, operation) || Object.hasOwn(settled, operation)) return undefined;
	const op = ops[operation];
	return op !== undefined && pinned(op, run, operation) ? op : undefined;
}

async function dispatch(tx: Tx, run: ConversationId, operation: string): Promise<Dispatch | undefined> {
	const op = await pending(tx, run, operation);
	if (op?.targetConversationId === undefined) return undefined;
	const key = targetKey(op.targetConversationId);
	const submission = await tx.submissionByRequest(conversationId(key), requestId(run, operation));
	if (submission !== undefined && !(await fromPetrus(tx, run, operation, submission))) return undefined;
	return { key, state: dispatchState(op), deadline: op.deadlineAt, submission };
}

function dispatchState(op: PendingOp): Dispatch["state"] {
	if (op.dispatchFailed === true) return "failed";
	return op.delivered === true ? "delivered" : "open";
}

async function queuedEntry(tx: Tx, submission: SubmissionRecord): Promise<InputEntry | undefined> {
	const inbox = await tx.doc(InboxDoc, submission.conversationId);
	const item = inbox.items.find((item) => item.id === submission.id);
	return item?.mode === "write" ? undefined : item?.entry;
}

// A caller can choose the same request ID. Check the author before accepting a report or withdrawing a queued input.
async function fromPetrus(
	tx: Tx,
	run: ConversationId,
	operation: string,
	submission: SubmissionRecord,
): Promise<boolean> {
	if (submission.type !== "input") return false;
	if (submission.status === "queued") return ourInput(await queuedEntry(tx, submission));
	if (submission.entry !== undefined) return ourInput(await tx.entry(submission.entry));
	return (await tx.doc(checkedQueue, run)).ids[requestId(run, operation)] === submission.id;
}

function ourInput(entry: InputEntry | undefined): boolean {
	const author = inputAuthor(entry);
	return author?.kind === "plugin" && author.plugin === petrus.name;
}

/** Check the pinned caller and its placed prompt in the same transaction as signalAgentInTx. */
export async function acceptsReport(
	tx: Tx,
	run: ConversationId,
	operation: string,
	caller: ConversationId,
	now: number,
): Promise<boolean> {
	const work = await dispatch(tx, run, operation);
	if (work === undefined || !reportable(work, caller, now)) return false;
	return agentConversation(tx, caller);
}

function reportable(work: Dispatch, caller: ConversationId, now: number): boolean {
	return (
		work.state === "open" &&
		work.deadline !== undefined &&
		now < work.deadline &&
		conversationId(work.key) === caller &&
		placed(work.submission)
	);
}

function placed(submission: SubmissionRecord | undefined): boolean {
	return submission?.status === "placed" || submission?.status === "done";
}

async function find(tx: Tx, run: ConversationId, operation: string): Promise<AgentDispatchHandle | undefined> {
	const work = await dispatch(tx, run, operation);
	if (work?.submission === undefined) return undefined;
	return { conversationId: externalConversationId(work.key) };
}

type Withdrawal = "abort" | "cleanup";

async function queuedPrompt(
	tx: Tx,
	run: ConversationId,
	operation: string,
	reason: Withdrawal,
): Promise<SubmissionRecord | undefined> {
	const work = await dispatch(tx, run, operation);
	if (reason === "abort") requireAdmission(work);
	const submission = work?.submission;
	if (submission?.status !== "queued") return undefined;
	(await tx.doc(checkedQueue, run)).ids[requestId(run, operation)] = submission.id;
	return submission;
}

function requireAdmission(work: Dispatch | undefined): void {
	// Without a submission, a send that has not returned could still admit a new prompt after the abort mark.
	if (work?.submission === undefined && work?.state !== "failed")
		throw new Error("Cannot verify agent admission. Retry abort later.");
}

async function withdraw(
	h: Harness,
	run: ConversationId,
	operation: string,
	ctx: Context,
	reason: Withdrawal,
): Promise<void> {
	const queued = await h.commit((tx) => queuedPrompt(tx, run, operation, reason), ctx);
	if (queued === undefined) return;
	const status = await h.abortSubmission(queued.id, ctx, queued.conversationId);
	if (status === "not_found") throw new Error("The queued agent prompt is missing.");
}

/** Withdraw the queued prompt before marking the worker. After a crash its abort handler may be unavailable. */
export async function withdrawBeforeAbort(
	h: Harness,
	run: ConversationId,
	operation: string,
	ctx: Context,
): Promise<void> {
	await withdraw(h, run, operation, ctx, "abort");
}

async function send(open: Session, request: AgentSendRequest, ctx: Context): Promise<AgentDispatchHandle> {
	const { instanceId, operationId } = request;
	await validateTarget(open, request.conversationId, ctx);
	const work = await open.durable.commit((tx) => dispatch(tx, instanceId, operationId), ctx);
	if (work?.state !== "open" || String(work.key) !== request.conversationId)
		throw new Error("No matching agent operation.");
	if (work.submission === undefined) await submit(open, work.key, request, ctx);
	return { conversationId: request.conversationId };
}

async function submit(open: Session, key: ConversationKey, request: AgentSendRequest, ctx: Context): Promise<void> {
	ctx.abortSignal?.throwIfAborted();
	try {
		await open.submit(
			key,
			{
				text: prompt(request),
				requestId: requestId(request.instanceId, request.operationId),
				author: { kind: "plugin", plugin: petrus.name, name: "Petrus" },
				whenBusy: "followUp",
			},
			ctx,
		);
	} catch (cause) {
		// The driver retries Durable errors. It stores the message of any other failure in the run.
		throw submissionError(cause);
	}
}

function submissionError(cause: unknown): Error {
	if (cause instanceof StorageRequestError || cause instanceof SessionFailed || cause instanceof ReadOnlySession)
		return cause;
	return new Error("Cannot submit the agent prompt.", { cause });
}

/** Dispatch through Pi to an existing conversation in this session. Only an explicit report settles the operation. */
export function makeAgentPort(open: Session, lifetime?: AbortSignal): AgentPort {
	return {
		spawn: () => Promise.reject(new Error("An agent binding requires an explicit conversation ID.")),
		findByOperationId: (run, operation, signal) =>
			open.durable.commit((tx) => find(tx, run, operation), withAbortSignal(signal, BACKGROUND_CONTEXT)),
		send: (request, signal) =>
			send(
				open,
				request,
				withAbortSignal(lifetime ? AbortSignal.any([signal, lifetime]) : signal, BACKGROUND_CONTEXT),
			),
		withdrawQueued: (run, operation) => withdraw(open.durable, run, operation, BACKGROUND_CONTEXT, "cleanup"),
	};
}
