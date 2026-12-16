import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ShellRunner } from "@petrus/drivers";
import type {
	CommandRunner,
	NonceSource,
	OpenPetrusHostOptions,
	PetrusHost,
	PetrusServer,
	SetTimer,
} from "@petrus/host";
import { createNodeShellRunner, openPetrusHost, openPetrusServer } from "@petrus/host";
import type { Clock } from "@petrus/runtime";
import { createAntigravityAgentPort } from "./agent-port.ts";
import type { PetrusCaller } from "./connect.ts";
import { inProcessCaller } from "./connect.ts";
import type { HttpFetch } from "./conversation-service.ts";
import type { AntigravityEnvironment } from "./environment.ts";
import { buildSafeShellBaseEnv } from "./environment.ts";
import { withPriorSettledContext } from "./sidecar.ts";

/** The settings and seams for opening a local fallback host when no sidecar answers (`petrus-mcp --auto-start`). */
export type LocalFallbackHostOptions = {
	readonly environment: AntigravityEnvironment;
	readonly sqlitePath: string;
	/** When set, also binds a local Unix socket server so the Stop hook and CLI can reach this fallback host. */
	readonly socketPath?: string;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly nonce: NonceSource;
	readonly fetch: HttpFetch;
	readonly runCommand: CommandRunner;
	readonly shellRunner?: ShellRunner;
	readonly shellCwd?: string;
	readonly shellEnv?: Readonly<Record<string, string | undefined>>;
	readonly openHost?: (options: OpenPetrusHostOptions) => Promise<PetrusHost>;
	readonly openServer?: (options: { readonly host: PetrusHost; readonly socketPath: string }) => Promise<PetrusServer>;
};

/** A running local fallback host started by `petrus-mcp --auto-start`. */
export type LocalFallbackHost = {
	readonly host: PetrusHost;
	readonly ipc: PetrusServer | undefined;
	readonly caller: PetrusCaller;
	readonly close: () => Promise<void>;
};

/**
 * Opens an in-process Petrus host wired with `createAntigravityAgentPort`, `createNodeShellRunner`, and an optional
 * Unix socket IPC server so agent and shell workflows (and the Stop hook) work when `petrus-mcp --auto-start` runs
 * outside the Antigravity App.
 */
export async function openLocalFallbackHost(options: LocalFallbackHostOptions): Promise<LocalFallbackHost> {
	await mkdir(dirname(options.sqlitePath), { recursive: true });
	const rawPort = createAntigravityAgentPort({
		environment: options.environment,
		fetch: options.fetch,
		runCommand: options.runCommand,
	});
	const hostRef: { current?: PetrusHost } = {};
	const agentPort = withPriorSettledContext(rawPort, () => hostRef.current);
	const host = await (options.openHost ?? openPetrusHost)({
		sqlitePath: options.sqlitePath,
		clock: options.clock,
		setTimer: options.setTimer,
		nonce: options.nonce,
		agentPort,
		runCommand: options.runCommand,
		shellRunner: options.shellRunner ?? defaultFallbackShellRunner(options),
	});
	hostRef.current = host;
	try {
		const ipc = await bindOptionalSocket(options, host);
		return {
			host,
			ipc,
			caller: inProcessCaller(host),
			close: () => closeFallback(ipc, host),
		};
	} catch (error) {
		await host.close().catch(() => undefined);
		throw error;
	}
}

function defaultFallbackShellRunner(options: LocalFallbackHostOptions): ShellRunner {
	return createNodeShellRunner({
		...(options.shellCwd !== undefined ? { defaultCwd: options.shellCwd } : {}),
		baseEnv: buildSafeShellBaseEnv(options.sqlitePath, options.shellEnv ?? process.env),
	});
}

async function bindOptionalSocket(
	options: LocalFallbackHostOptions,
	host: PetrusHost,
): Promise<PetrusServer | undefined> {
	if (options.socketPath === undefined) {
		return undefined;
	}
	await mkdir(dirname(options.socketPath), { recursive: true });
	return (options.openServer ?? openPetrusServer)({ host, socketPath: options.socketPath });
}

async function closeFallback(ipc: PetrusServer | undefined, host: PetrusHost): Promise<void> {
	await ipc?.close();
	await host.close();
}
