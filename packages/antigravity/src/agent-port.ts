import type { AgentDispatchHandle, AgentDispatchRequest, AgentPort, OperationId } from "@petrus/drivers";
import { externalConversationId } from "@petrus/drivers";
import type { CommandRunner } from "@petrus/host";
import type { AgentApi } from "./agentapi.ts";
import { createAgentApi } from "./agentapi.ts";
import type { ConversationService, HttpFetch } from "./conversation-service.ts";
import { createConversationService } from "./conversation-service.ts";
import type { AntigravityEnvironment } from "./environment.ts";

/** How the port reaches Antigravity: the language server's `ConversationService`, or only the `agentapi` CLI. */
export type AntigravityDispatchMode = "language-server" | "agentapi";

/** An `AgentPort` that starts and wakes Antigravity conversations, and says which way it reaches them. */
export type AntigravityAgentPort = AgentPort & { readonly mode: AntigravityDispatchMode };

/** The seams and settings of `createAntigravityAgentPort`. */
export type AntigravityAgentPortOptions = {
	/** The variables Antigravity gave the sidecar (`readAntigravityEnvironment`). */
	readonly environment: AntigravityEnvironment;
	/** HTTP client for the language server; `globalThis.fetch` in production. */
	readonly fetch: HttpFetch;
	/** Runs `agentapi`; `nodeCommandRunner` of `@petrus/host` in production. */
	readonly runCommand: CommandRunner;
	/** Model tier (`flash_lite`, `flash`, `pro`) or model id; Antigravity's default when absent. */
	readonly model?: string | undefined;
	/** Working directory of `agentapi`. */
	readonly cwd?: string;
	/** Name of the MCP tool that settles an operation, as the dispatched agent sees it. */
	readonly settleToolName?: string;
};

/** The most conversations a title lookup reads; the language server caps a page at 100. */
const TITLE_SCAN_PAGE = 100;

/** The marker that starts the title of every conversation that Petrus dispatches for an operation. */
export function operationTitleMarker(operationId: string): string {
	return `[petrus:op:${operationId}]`;
}

/** The tags of a conversation that Petrus dispatched: one names the operation, one the net instance. */
export function operationTags(instanceId: number, operationId: string): readonly string[] {
	return [`petrus:op:${operationId}`, `petrus:instance:${String(instanceId)}`];
}

/**
 * Creates the Antigravity `AgentPort`.
 *
 * - With the language server (`ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`) and no `profile`, `spawn`
 *   calls `CreateConversation` with the tags `petrus:op:<operationId>` and `petrus:instance:<instanceId>`, so
 *   `findByOperationId` finds it with `ListConversations(tags)` after a crash before the dispatch checkpoint.
 * - With a `profile` (a Custom Agent), `spawn` runs `agentapi new-conversation --profile=<profile>`; its title
 *   starts with `[petrus:op:<operationId>]`, which `findByOperationId` looks for when no tagged conversation exists.
 * - Without the language server, `spawn` runs `agentapi new-conversation` and `findByOperationId` finds nothing:
 *   a duplicate conversation can then only settle a duplicate, which `petrus_settle` refuses (`"duplicate"`).
 * - `send` always runs `agentapi send-message --as-user`, which wakes the conversation.
 */
export function createAntigravityAgentPort(options: AntigravityAgentPortOptions): AntigravityAgentPort {
	const environment = options.environment;
	const agentApi = createAgentApi({
		executable: environment.agentapiExecutable,
		runCommand: options.runCommand,
		cwd: options.cwd,
		secrets: [environment.csrfToken, environment.uiToken],
	});
	const service = conversationServiceOf(options);
	const settleTool = options.settleToolName ?? "petrus_settle";
	const model = options.model;
	return {
		mode: service !== undefined ? "language-server" : "agentapi",
		findByOperationId: async (instanceId, operationId, signal) =>
			service !== undefined ? findDispatched(service, environment, instanceId, operationId, signal) : undefined,
		spawn: async (request, signal) => {
			const prompt = withSettleInstructions(request, settleTool);
			const id = await spawnConversation({ request, prompt, model, environment, service, agentApi }, signal);
			return { conversationId: externalConversationId(id) };
		},
		send: async (request, signal) => {
			const prompt = withSettleInstructions(request, settleTool);
			await agentApi.sendMessage({ conversationId: request.conversationId, prompt, model }, signal);
			return { conversationId: request.conversationId };
		},
	};
}

function conversationServiceOf(options: AntigravityAgentPortOptions): ConversationService | undefined {
	const { lsAddress, csrfToken } = options.environment;
	if (lsAddress === undefined || csrfToken === undefined) {
		return undefined;
	}
	return createConversationService({ address: lsAddress, csrfToken, fetch: options.fetch });
}

type SpawnPlan = {
	readonly request: AgentDispatchRequest;
	readonly prompt: string;
	readonly model: string | undefined;
	readonly environment: AntigravityEnvironment;
	readonly service: ConversationService | undefined;
	readonly agentApi: AgentApi;
};

function spawnConversation(plan: SpawnPlan, signal: AbortSignal): Promise<string> {
	const { request, prompt, model, service } = plan;
	const title = `${operationTitleMarker(request.operationId)} ${request.transition} · instance ${String(request.instanceId)}`;
	if (service !== undefined && request.profile === undefined) {
		const tags = operationTags(request.instanceId, request.operationId);
		return service.create({ title, prompt, tags, projectId: plan.environment.projectId, model }, signal);
	}
	return plan.agentApi.newConversation({ title, prompt, profile: request.profile, model }, signal);
}

async function findDispatched(
	service: ConversationService,
	environment: AntigravityEnvironment,
	instanceId: number,
	operationId: OperationId,
	signal: AbortSignal,
): Promise<AgentDispatchHandle | undefined> {
	const projectId = environment.projectId;
	const tagged = await service.list({ tags: operationTags(instanceId, operationId), projectId, pageSize: 1 }, signal);
	const byTitle =
		tagged[0] ??
		(await service.list({ projectId, pageSize: TITLE_SCAN_PAGE }, signal)).find((listing) =>
			isDispatchTitle(listing.title, instanceId, operationId),
		);
	return byTitle !== undefined ? { conversationId: externalConversationId(byTitle.id) } : undefined;
}

function isDispatchTitle(title: string | undefined, instanceId: number, operationId: string): boolean {
	return (
		title !== undefined &&
		title.startsWith(operationTitleMarker(operationId)) &&
		title.endsWith(`· instance ${String(instanceId)}`)
	);
}

/**
 * The prompt that the agent receives: the transition's prompt, then how to report its result. The agent learns
 * the instance, the operation and the variants it may choose, and that it must not stop before settling.
 */
export function withSettleInstructions(request: AgentDispatchRequest, settleToolName: string): string {
	const variants = request.allowedVariants.map((variant) => `"${variant}"`).join(", ");
	return [
		request.prompt,
		"",
		"---",
		`Petrus operation ${request.operationId} (instance ${String(request.instanceId)}, transition ${request.transition}).`,
		`When the work is done, call the MCP tool \`${settleToolName}\` once with instanceId "${String(request.instanceId)}",`,
		`operationId "${request.operationId}" and a variant from: ${variants}. Add a short summary.`,
		`Do not end your turn before \`${settleToolName}\` accepts the result.`,
	].join("\n");
}
