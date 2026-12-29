import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import type { ToolExecutionApi } from "@earendil-works/pi-roam/v1/worker";
import type { AgentSettledPayload, PendingOp, SignalDelivery } from "@petrus/drivers";
import {
	artifactId,
	deliverHumanDecision,
	listPendingOps,
	operationId,
	PendingOpsDoc,
	signalAgentInTx,
} from "@petrus/drivers";
import type { NetInstanceSnapshot, SchedulingStatus, StartBudget } from "@petrus/runtime";
import type { AssistedScript, Bundle } from "../src/manifest.ts";
import { readStableInstance } from "@petrus/runtime";
import { scriptOf } from "../src/manifest.ts";
import { acceptsReport, withdrawBeforeAbort } from "./agents.ts";
import { grantScript, scriptState } from "./assisted.ts";
import type { Run } from "./instances.ts";

function binding(run: Run, transition: string): NonNullable<Bundle["bindings"]>[string] | undefined {
	return run.version.bundle.bindings?.[transition];
}
/** Resolve the script by the pending transition, never by a caller-supplied name. */
export async function pendingScript(run: Run, operation: string, ctx: Context): Promise<AssistedScript | undefined> {
	const op = (await listPendingOps(run.h, run.id, ctx)).find((item) => item.operationId === operation);
	return op && scriptOf(binding(run, op.transition));
}
/** A report can refer to an artifact but only its outcome enters the marking. */
export function agentOutcome(
	variant: string,
	value: JsonValue,
	artifact?: string,
	summary?: string,
): AgentSettledPayload {
	return {
		variant,
		value,
		...(artifact ? { artifactId: artifactId(artifact) } : {}),
		...(summary ? { summary } : {}),
	};
}
/** Reject synthetic, late and foreign reports before delivery, including reports for assisted scripts. */
export async function report(
	run: Run,
	operation: string,
	payload: AgentSettledPayload,
	api: Pick<ToolExecutionApi, "conversationId" | "now">,
	ctx: Context,
): Promise<SignalDelivery> {
	const { h, id } = run;
	const result = await h.commit(async (tx) => {
		const op = (await tx.doc(PendingOpsDoc, id)).ops[operation];
		if (!op || binding(run, op.transition)?.driver !== "agent") return undefined;
		if (!(await acceptsReport(tx, id, operation, api.conversationId, api.now()))) return undefined;
		return signalAgentInTx(tx, h, id, operation, payload);
	}, ctx);
	if (result?.accepted === true) h.resume();
	return result ?? { accepted: false, status: "invalid" };
}

/** A decision has no cancellation outcome. Withdraw a queued prompt before marking an agent abort. */
export async function abort(run: Run, operation: string, ctx: Context): Promise<"denied" | "marked" | "terminal"> {
	const firing = (await run.instance.state(ctx)).activeFirings[operation];
	if (!firing) return "terminal";
	const driver = binding(run, firing.transition)?.driver;
	if (driver === "human") return "denied";
	if (driver === "agent") await withdrawBeforeAbort(run.h, run.id, operation, ctx);
	return run.instance.abort(operation, ctx);
}

type Action = {
	readonly operation: string;
	readonly action: string;
	readonly variant?: string | undefined;
	readonly note?: string | undefined;
};
/** Only the person-authorized worker method can reach this function. */
export async function act(run: Run, input: Action, person: string, ctx: Context): Promise<string> {
	const { h, id } = run;
	const { operation, action } = input;
	if (action === "abort") return abortStatus(await abort(run, operation, ctx));
	if (action === "grant") {
		if (!(await pendingScript(run, operation, ctx))) return "invalid";
		await grantScript(h, id, operation, ctx);
		return "accepted";
	}
	if (action !== "decide") return "invalid";
	return decide(run, input, person, ctx);
}
function abortStatus(status: "marked" | "terminal" | "denied"): string {
	if (status === "denied") return status;
	return status === "marked" ? "accepted" : "closed";
}
async function decide(
	{ h, id }: Run,
	{ operation, variant, note }: Action,
	person: string,
	ctx: Context,
): Promise<string> {
	if (!variant) return "invalid";
	const result = await deliverHumanDecision(
		h,
		id,
		operationId(operation),
		{ variant, actor: person, ...(note ? { note } : {}) },
		ctx,
	);
	return result.accepted ? "accepted" : result.status;
}

type Artifact = {
	readonly operation: string;
	readonly reference: string | undefined;
	readonly summary: string | undefined;
};
type Details = NetInstanceSnapshot &
	StartBudget & {
		readonly pending: readonly PendingOp[];
		readonly scheduling: SchedulingStatus;
		readonly artifacts: readonly Artifact[];
	};
async function artifacts({ h, id }: Run, ctx: Context): Promise<readonly Artifact[]> {
	const state = await h.snapshot(PendingOpsDoc, id, ctx);
	return Object.entries(state?.settledMeta ?? {}).flatMap(([operation, meta]) =>
		meta.summary || meta.artifactId ? [{ operation, reference: meta.artifactId, summary: meta.summary }] : [],
	);
}
/** Never combine a stale approval with a newer marking. */
export function inspect(run: Run, ctx: Context): Promise<Details> {
	const { h, id, instance } = run;
	return readStableInstance(h, id, async () => {
		const { state, scheduling } = await instance.inspect(ctx);
		const pending = await listPendingOps(h, id, ctx);
		return { ...state, ...state.budget, scheduling, pending, artifacts: await artifacts(run, ctx) };
	});
}

function choices(op: PendingOp): PendingOp["options"] {
	if (op.kind !== "human") return undefined;
	return (
		op.options?.map(({ variant, label }) => ({
			variant,
			label: variant === label ? label : `${variant}: ${label}`,
		})) ?? op.allowedVariants.map((variant) => ({ label: variant, variant }))
	);
}
/** Expose code for an informed grant only on a live pending operation. */
export async function presentation(
	run: Run,
	ctx: Context,
	snapshot?: Details,
): Promise<{
	used: number;
	limit: number;
	status: string;
	pending: readonly object[];
	artifacts: readonly Artifact[];
}> {
	const state = snapshot ?? (await inspect(run, ctx));
	const grants = await scriptState(run.h, run.id, ctx);
	const pending = state.pending
		.filter((op) => op.delivered !== true && op.dispatchFailed !== true)
		.map((op) => {
			const script = scriptOf(binding(run, op.transition));
			return {
				id: op.operationId,
				node: op.transition,
				abortable: op.kind !== "human",
				kind: script ? "script" : op.kind,
				prompt: op.prompt,
				options: choices(op),
				conversationId: op.conversationId,
				script: script
					? {
							input: JSON.stringify(op.binding ?? {}),
							code: script.code,
							allowedTools: script.allowedTools,
							timeoutMs: script.timeoutMs,
							state: grants[op.operationId] ?? "waiting",
						}
					: undefined,
			};
		});
	return {
		used: state.used,
		limit: state.ceiling,
		status: state.scheduling.status,
		pending,
		artifacts: state.artifacts,
	};
}
