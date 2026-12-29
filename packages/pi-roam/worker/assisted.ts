import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationId, Harness, ToolExecutionApi, Tx, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { withAbortSignal } from "@earendil-works/pi-roam/v1";
import { defineDoc } from "@earendil-works/pi-roam/v1/worker";
import { compile, map, obj, oneOf } from "@earendil-works/pi-schema";
import type { SignalDelivery } from "@petrus/drivers";
import { agentSettledSchema, signalAgentInTx } from "@petrus/drivers";
import type { HandlerResult } from "@petrus/runtime";
import type { Ticket } from "./assisted-ticket.ts";
import { readTicket, whileOpen } from "./assisted-ticket.ts";
import type { Script } from "./sandbox.ts";
import { runScript } from "./sandbox.ts";

type States = Readonly<Record<string, "granted" | "claimed">>;
type Invocation = Parameters<typeof runScript>[0];
type Api = Invocation & Pick<ToolExecutionApi, "conversationId" | "now">;
type Pinned = Script & { readonly target: string };
type WorkerUrl = WorkerRuntime["codemode"]["worker"];
type Assistant = (
	h: Harness,
	run: ConversationId,
	operation: string,
	script: Pinned,
	api: Api,
	ctx: Context,
) => Promise<SignalDelivery>;
const invalid = { accepted: false, status: "invalid" } as const;
const closed = { accepted: false, status: "closed" } as const;
const validate = compile(obj({ states: map(oneOf(["granted", "claimed"])) }));
const result = compile(agentSettledSchema);
const Grants = defineDoc<{ readonly states: States }>({
	kind: "henriquebastos.petrus.script-grants",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ states: {} }),
	checkpointWhen: () => false,
});

/** Return grant receipts, including claims that require operator review after an interruption. */
export async function scriptState(h: Harness, run: ConversationId, ctx: Context): Promise<States> {
	const grants = await h.snapshot(Grants, run, ctx);
	if (grants === undefined) return {};
	if (!validate.check(grants)) throw new Error("Invalid script grants.");
	return grants.states;
}

/** The pane verifies the person and the pinned script before calling this once for an operation. */
export async function grantScript(h: Harness, run: ConversationId, operation: string, ctx: Context): Promise<void> {
	await h.commit(async (tx) => {
		const ticket = await readTicket(tx, run, operation);
		if ("accepted" in ticket) throw new Error("No pending script for this operation.");
		const grants = await tx.doc(Grants, run);
		if (Object.hasOwn(grants.states, operation)) throw new Error("This operation already has a grant.");
		grants.states[operation] = "granted";
	}, ctx);
}

async function claim(tx: Tx, run: ConversationId, operation: string, api: Api): Promise<Ticket | SignalDelivery> {
	const ticket = await readTicket(tx, run, operation);
	if ("accepted" in ticket) return ticket;
	if (ticket.target !== String(api.conversationId)) return invalid;
	if (ticket.deadline <= api.now()) return closed;
	return consumeGrant(tx, ticket);
}

async function consumeGrant(tx: Tx, ticket: Ticket): Promise<Ticket | SignalDelivery> {
	const grants = await tx.doc(Grants, ticket.run);
	const state = grants.states[ticket.operation];
	if (state !== "granted") return state === "claimed" ? { accepted: false, status: "duplicate" } : invalid;
	grants.states[ticket.operation] = "claimed";
	return ticket;
}

function liveTools(h: Harness, api: Api, ticket: Ticket): Invocation {
	return {
		agent: async (ctx) => {
			// The invocation rejects after settlement, but its tool selection is a snapshot.
			await api.agent(ctx);
			const conversation = await h.conversation(api.conversationId, ctx);
			if (!conversation) throw new Error("The script target is unavailable.");
			return conversation.agent(ctx);
		},
		executeTool: (name, args, ctx, options) => {
			if (api.now() >= ticket.deadline) throw new Error("The operation expired.");
			return api.executeTool(name, args, ctx, options);
		},
	};
}

async function settle(
	h: Harness,
	ticket: Ticket,
	api: Api,
	value: HandlerResult,
	ctx: Context,
): Promise<SignalDelivery> {
	if (ctx.abortSignal?.aborted === true) return closed;
	if (!result.check(value)) return invalid;
	const { run, operation } = ticket;
	const delivery = await h.commit(async (tx) => {
		const current = await readTicket(tx, run, operation);
		if ("accepted" in current) return current;
		if (current.worker !== ticket.worker || current.target !== ticket.target) return invalid;
		if (current.deadline <= api.now()) return closed;
		return signalAgentInTx(tx, h, run, operation, value);
	}, ctx);
	if (delivery.accepted) h.resume();
	return delivery;
}

/** Run the pinned script once. Never restore a grant after an effect might have started. */
export function createAssistant(workerUrl: WorkerUrl, session: SessionId, lifetime?: AbortSignal): Assistant {
	const slot = `henriquebastos.petrus.sandbox:${session}`;
	return async (h, run, operation, script, api, caller) => {
		const ctx = lifetime ? withAbortSignal(lifetime, caller) : caller;
		if (script.target !== String(api.conversationId)) return invalid;
		// Node shares this lock across plugin reloads and drops it when the session process exits.
		return navigator.locks.request(slot, { ifAvailable: true }, async (lock) => {
			if (lock === null) return invalid;
			const ticket = await h.commit((tx) => claim(tx, run, operation, api), ctx);
			if ("accepted" in ticket) return ticket;
			const value = await whileOpen(h, ticket, ctx, (context) =>
				runScript(liveTools(h, api, ticket), context, workerUrl, script, {
					run: String(run),
					operation,
					binding: ticket.binding,
				}),
			);
			if ("accepted" in value) return value;
			return settle(h, ticket, api, value, ctx);
		});
	};
}
