import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { AgentDispatchRequest, AgentPort, SettledOperationMeta, ShellRunner } from "@petrus/drivers";
import { PendingOpsDoc } from "@petrus/drivers";
import type {
	CommandRunner,
	NonceSource,
	OpenPetrusHostOptions,
	PetrusHost,
	PetrusServer,
	SetTimer,
	UiAsset,
} from "@petrus/host";
import { createNodeShellRunner, openPetrusHost, openPetrusServer } from "@petrus/host";
import type { Clock } from "@petrus/runtime";
import type { AntigravityAgentPort } from "./agent-port.ts";
import { createAntigravityAgentPort } from "./agent-port.ts";
import { openAlertLog } from "./alert-log.ts";
import type { ControlPanelServer } from "./control-panel-server.ts";
import { openControlPanelServer } from "./control-panel-server.ts";
import type { HttpFetch } from "./conversation-service.ts";
import type { AntigravityEnvironment } from "./environment.ts";
import { buildSafeShellBaseEnv } from "./environment.ts";

/** The settings and seams of the Petrus sidecar. */
export type AntigravitySidecarOptions = {
	readonly environment: AntigravityEnvironment;
	/** The single-writer SQLite file (`$ANTIGRAVITY_EXECUTABLE_DATA_DIR/petrus.sqlite`). */
	readonly sqlitePath: string;
	/** The Unix socket that the MCP server, the Stop hook and the `petrus` CLI connect to. */
	readonly socketPath: string;
	/** The Stop hook's alert file. */
	readonly alertsPath: string;
	/** The Control Panel's loopback port (`ANTIGRAVITY_SIDECAR_WEB_PORT`, or `0` standalone). */
	readonly port: number;
	readonly assets: ReadonlyMap<string, UiAsset>;
	readonly preloadJs: string | undefined;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly nonce: NonceSource;
	readonly fetch: HttpFetch;
	readonly runCommand: CommandRunner;
	readonly shellRunner?: ShellRunner;
	/** Default working directory for the built-in `ShellRunner` when `shellRunner` is not overridden. */
	readonly shellCwd?: string;
	/** Environment source read for non-secret `PETRUS_*` runtime vars (`buildSafeShellBaseEnv`). */
	readonly shellEnv?: Readonly<Record<string, string | undefined>>;
	/** Model tier for dispatched conversations. */
	readonly model?: string;
	/** Opens the host; `openPetrusHost` in production. */
	readonly openHost?: (options: OpenPetrusHostOptions) => Promise<PetrusHost>;
	readonly onError?: (error: unknown) => void;
};

/** A running Petrus sidecar: the host, its socket server, its Control Panel and its agent port. */
export type AntigravitySidecar = {
	readonly host: PetrusHost;
	readonly ipc: PetrusServer;
	readonly panel: ControlPanelServer;
	readonly agentPort: AntigravityAgentPort;
	readonly close: () => Promise<void>;
};

/**
 * Starts the Petrus sidecar: it opens `@petrus/host` on the SQLite file with the Antigravity agent port, serves the
 * host on the Unix socket and the Control Panel on the loopback port. In Antigravity the panel requires the sidecar
 * UI token for changes; standalone (no token) it accepts only loopback `Host` headers. What opened is closed again
 * when a later step fails.
 */
export async function startAntigravitySidecar(options: AntigravitySidecarOptions): Promise<AntigravitySidecar> {
	await mkdir(dirname(options.socketPath), { recursive: true });
	await mkdir(dirname(options.sqlitePath), { recursive: true });
	const rawPort = createAntigravityAgentPort({
		environment: options.environment,
		fetch: options.fetch,
		runCommand: options.runCommand,
		model: options.model,
	});
	const hostRef: { current?: PetrusHost } = {};
	const agentPort = withPriorSettledContext(rawPort, () => hostRef.current);
	const host = await (options.openHost ?? openPetrusHost)(hostOptions(options, agentPort));
	hostRef.current = host;
	const opened: { ipc?: PetrusServer } = {};
	try {
		opened.ipc = await openPetrusServer({ host, socketPath: options.socketPath });
		const panel = await openControlPanel(options, host);
		const ipc = opened.ipc;
		return { host, ipc, panel, agentPort, close: () => closeAll(panel, ipc, host) };
	} catch (error) {
		await opened.ipc?.close().catch(() => undefined);
		await host.close().catch(() => undefined);
		throw error;
	}
}

/**
 * Wraps an `AntigravityAgentPort` so every `spawn`/`send` appends prior settled summaries from `PendingOpsDoc` for
 * the same `(instanceId, transition)`, carrying forward prior findings across skipped/superseded work generically.
 */
export function withPriorSettledContext(
	port: AntigravityAgentPort,
	getHost: () => PetrusHost | undefined,
): AntigravityAgentPort {
	return {
		mode: port.mode,
		findByOperationId: port.findByOperationId,
		spawn: async (request, signal) =>
			port.spawn({ ...request, prompt: await enrichPrompt(request, getHost(), signal) }, signal),
		send: async (request, signal) =>
			port.send({ ...request, prompt: await enrichPrompt(request, getHost(), signal) }, signal),
	};
}

async function enrichPrompt(
	request: AgentDispatchRequest,
	host: PetrusHost | undefined,
	signal: AbortSignal,
): Promise<string> {
	const prior = await readPriorSummaries(host, request, signal);
	if (prior.length === 0) {
		return request.prompt;
	}
	const lines = prior.map(({ opId, meta }) => formatSettledEntry(opId, meta));
	return [request.prompt, "", `Prior settled results for ${request.transition}:`, ...lines].join("\n");
}

async function readPriorSummaries(
	host: PetrusHost | undefined,
	request: AgentDispatchRequest,
	signal: AbortSignal,
): Promise<readonly { readonly opId: string; readonly meta: SettledOperationMeta }[]> {
	if (host === undefined) {
		return [];
	}
	const doc = await host.harness
		.snapshot(PendingOpsDoc, request.instanceId, withAbortSignal(signal, BACKGROUND_CONTEXT))
		.catch(() => undefined);
	return collectTransitionSummaries(doc?.settledMeta, `${request.transition}/`);
}

function compareSettled(
	left: { readonly opId: string; readonly meta: SettledOperationMeta },
	right: { readonly opId: string; readonly meta: SettledOperationMeta },
): number {
	const delta = left.meta.settledAt - right.meta.settledAt;
	return delta !== 0 ? delta : left.opId.localeCompare(right.opId);
}

function collectTransitionSummaries(
	settledMeta: Readonly<Record<string, SettledOperationMeta>> | undefined,
	prefix: string,
): readonly { readonly opId: string; readonly meta: SettledOperationMeta }[] {
	if (settledMeta === undefined) {
		return [];
	}
	return Object.entries(settledMeta)
		.filter(([opId, meta]) => opId.startsWith(prefix) && hasSummary(meta))
		.map(([opId, meta]) => ({ opId, meta }))
		.sort(compareSettled);
}

function hasSummary(meta: SettledOperationMeta): boolean {
	return meta.summary !== undefined && meta.summary.trim() !== "";
}

function formatSettledEntry(opId: string, meta: SettledOperationMeta): string {
	const variant = meta.variant !== undefined ? ` (${meta.variant})` : "";
	return `- [${opId}${variant}]: ${meta.summary?.trim() ?? ""}`;
}

function hostOptions(options: AntigravitySidecarOptions, agentPort: AgentPort): OpenPetrusHostOptions {
	const baseEnv = buildSafeShellBaseEnv(options.sqlitePath, options.shellEnv ?? process.env);
	const defaultShellRunner = createNodeShellRunner({
		...(options.shellCwd !== undefined ? { defaultCwd: options.shellCwd } : {}),
		baseEnv,
	});
	return {
		sqlitePath: options.sqlitePath,
		clock: options.clock,
		setTimer: options.setTimer,
		nonce: options.nonce,
		agentPort,
		runCommand: options.runCommand,
		shellRunner: options.shellRunner ?? defaultShellRunner,
		...(options.onError !== undefined ? { onIngressError: options.onError } : {}),
	};
}

function openControlPanel(options: AntigravitySidecarOptions, host: PetrusHost): Promise<ControlPanelServer> {
	const alerts = openAlertLog(options.alertsPath);
	return openControlPanelServer({
		host,
		port: options.port,
		token: options.environment.uiToken,
		assets: options.assets,
		preloadJs: options.preloadJs,
		alerts: alerts.read,
		checkHost: options.environment.uiToken === undefined,
		...(options.onError !== undefined ? { onError: options.onError } : {}),
	});
}

async function closeAll(panel: ControlPanelServer, ipc: PetrusServer, host: PetrusHost): Promise<void> {
	await panel.close();
	await ipc.close();
	await host.close();
}
