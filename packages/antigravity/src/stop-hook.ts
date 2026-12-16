import { arr, bool, compile, int, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { PetrusClient, SetTimer } from "@petrus/host";
import type { Clock } from "@petrus/runtime";
import { waitAtMost } from "./bounded-wait.ts";

/** A Stop-hook alert: an agent stopped twice while operations it was dispatched for were still pending. */
export type StopHookAlert = {
	readonly at: number;
	readonly conversationId: string;
	readonly operationIds: readonly string[];
	readonly reason: string;
};

/** What the Stop hook prints. An empty object lets the agent stop; Antigravity parses it strictly. */
export type StopHookOutput = { readonly decision: "continue"; readonly reason: string } | Record<string, never>;

/** The seams of `handleStopHook`. */
export type StopHookOptions = {
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	/** How long the hook waits for the host (default 150 ms), far below the hook's own 2 s timeout. */
	readonly timeoutMs?: number;
	/** Stores the alert that a second stop with pending operations raises; a failure here is ignored. */
	readonly recordAlert?: (alert: StopHookAlert) => Promise<void>;
};

/** The default time the Stop hook waits for the host. */
export const STOP_HOOK_IPC_TIMEOUT_MS = 150;

const hookInput = compile(
	obj(
		{
			conversationId: str({ minLength: 1 }),
			terminationReason: opt(str()),
			continuationActive: opt(bool()),
		},
		{ open: true },
	),
);

const inboxAnswer = compile(
	obj(
		{
			pendingOps: arr(
				obj(
					{
						operationId: str(),
						instanceId: union([int(), str()]),
						kind: str(),
						allowedVariants: arr(str()),
						conversationId: opt(str()),
						delivered: opt(bool()),
					},
					{ open: true },
				),
			),
		},
		{ open: true },
	),
);

type PendingAgentOp = {
	readonly operationId: string;
	readonly instanceId: number | string;
	readonly allowedVariants: readonly string[];
};

const allowStop: StopHookOutput = {};

/**
 * Decides whether an Antigravity agent may stop. It asks the host for the agent operations dispatched to this
 * conversation that are not settled yet, and waits at most `timeoutMs`. It fails open: bad input, a slow or
 * absent host, or an unexpected answer lets the agent stop.
 *
 * With pending operations, a normal stop (`terminationReason` `NO_TOOL_CALL`) is turned into one continuation
 * that asks for `petrus_settle`. A stop during that continuation (`continuationActive`) records an alert for the
 * Control Panel's inbox and lets the agent stop, so the hook never loops.
 */
export async function handleStopHook(
	input: unknown,
	client: Pick<PetrusClient, "call">,
	options: StopHookOptions,
): Promise<StopHookOutput> {
	const parsed = hookInput.validate(input);
	if (!parsed.ok) {
		return allowStop;
	}
	const pending = await pendingFor(parsed.value.conversationId, client, options);
	if (pending.length === 0) {
		return allowStop;
	}
	if (parsed.value.continuationActive === true) {
		await recordAlert(parsed.value.conversationId, pending, options);
		return allowStop;
	}
	return parsed.value.terminationReason === "NO_TOOL_CALL"
		? { decision: "continue", reason: continueReason(pending) }
		: allowStop;
}

async function pendingFor(
	conversationId: string,
	client: Pick<PetrusClient, "call">,
	options: StopHookOptions,
): Promise<readonly PendingAgentOp[]> {
	const answer = await waitAtMost(
		client.call("inbox", {}),
		options.setTimer,
		options.timeoutMs ?? STOP_HOOK_IPC_TIMEOUT_MS,
	);
	const parsed = inboxAnswer.validate(answer.kind === "value" ? answer.value : undefined);
	if (!parsed.ok) {
		return [];
	}
	return parsed.value.pendingOps.filter(
		(op) => op.kind === "agent" && op.conversationId === conversationId && op.delivered !== true,
	);
}

async function recordAlert(
	conversationId: string,
	pending: readonly PendingAgentOp[],
	options: StopHookOptions,
): Promise<void> {
	const alert: StopHookAlert = {
		at: options.clock.now(),
		conversationId,
		operationIds: pending.map((op) => op.operationId),
		reason: "The agent stopped twice without calling petrus_settle.",
	};
	await options.recordAlert?.(alert).catch(() => undefined);
}

function continueReason(pending: readonly PendingAgentOp[]): string {
	const lines = pending.map(
		(op) =>
			`- operationId "${op.operationId}", instanceId "${String(op.instanceId)}", variants: ${op.allowedVariants.join(", ")}`,
	);
	return [
		`Petrus operation${pending.length > 1 ? "s are" : " is"} still pending:`,
		...lines,
		"Call petrus_settle with a valid variant for each before you stop.",
	].join("\n");
}
