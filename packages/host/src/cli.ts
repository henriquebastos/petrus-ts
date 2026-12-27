import { dirname, extname, join, posix, relative, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { compile, obj, str } from "@earendil-works/pi-schema";
import type { AgentPort, ShellRunner } from "@petrus/drivers";
import { scriptedAgentPort } from "@petrus/drivers";
import { netCheckCommand } from "@petrus/net-check";
import { netPlayCommand } from "@petrus/net-play";
import { parseNet, resolveNetPath } from "@petrus/net-text";
import { placeId } from "@petrus/petri-net";
import type { Clock } from "@petrus/runtime";
import { boolFlag, parseCliArgs, portFlag, stringFlag } from "./cli-args.ts";
import type { ExternalCommandRunner, ExternalPluginDiscovery } from "./cli-dispatch.ts";
import {
	BUILTIN_CLI_COMMANDS,
	discoverExternalPlugins,
	resolveExternalSubcommand,
	spawnExternalCommand,
} from "./cli-dispatch.ts";
import type { OpenPetrusHostOptions, PetrusHost } from "./host-engine.ts";
import { openPetrusHost } from "./host-engine.ts";
import type { CommandRunner } from "./ingress.ts";
import { parseWorkflowManifest } from "./manifest.ts";
import type { CmdAgentPort } from "./node-adapters.ts";
import { createAntigravityCliAgentPort, createCmdAgentPort, createNodeShellRunner } from "./node-adapters.ts";
import type { PiAgentPort, PiAgentPortOptions } from "./pi-agent-port.ts";
import { createPiAgentPort } from "./pi-agent-port.ts";
import { jsonValueSchema } from "./rpc-schemas.ts";
import type { NonceSource, SetTimer } from "./seams.ts";
import type { PetrusClient, PetrusClientTarget, PetrusServer, PetrusServerOptions } from "./server.ts";
import { createPetrusClient, openPetrusServer } from "./server.ts";

const validateJson = compile(jsonValueSchema);
const validateDeployedVersion = compile(
	obj({ workflowId: str({ minLength: 1 }), versionId: str({ minLength: 1 }) }, { open: true }),
);

/** Supported `petrus run --adapter` / `petrus daemon --adapter` values. */
export type CliAdapterKind = "scripted" | "antigravity" | "pi" | "cmd";

/** Result returned by `runCli` for deterministic CLI testing and process exit handling. */
export type CliResult = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

/** Injected environment seams used by `runCli` (no ambient clock, timers, or filesystem assumptions). */
export type CliEnv = {
	readonly cwd: string;
	readonly defaultDbPath: string;
	readonly defaultSocketPath: string;
	readonly readFile: (path: string) => string | undefined;
	readonly fileExists: (path: string) => boolean;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly nonce: NonceSource;
	readonly shellRunner?: ShellRunner;
	readonly runCommand?: CommandRunner;
	/** Optional Pi AI `Models` registry required when `--adapter pi` is selected. */
	readonly models?: OpenPetrusHostOptions["models"];
	/** Optional default Pi agent model/profile configuration used when `--adapter pi` is selected. */
	readonly piDefaultAgent?: PiAgentPortOptions["defaultAgent"];
	readonly createClient?: (target: PetrusClientTarget) => PetrusClient;
	readonly openHost?: (options: OpenPetrusHostOptions) => Promise<PetrusHost>;
	readonly openServer?: (options: PetrusServerOptions) => Promise<PetrusServer>;
	/** Optional callback invoked as soon as a long-running server (`daemon`, `ui`, `run --view`) is listening. */
	readonly onReady?: (output: string) => void;
	readonly waitForShutdown?: () => Promise<void>;
	/** Optional external `petrus-*` plugin discovery seam (wired by `createNodeCliEnv`). */
	readonly pluginDiscovery?: ExternalPluginDiscovery;
	/** Optional external `petrus-*` process runner seam (defaults to `spawnExternalCommand`). */
	readonly spawnExternal?: ExternalCommandRunner;
};

const HELP_TEXT = [
	"Usage: petrus <command> [options]",
	"",
	"Commands:",
	"  check <file> [--max-states <n>]                               Verify a .pnet file",
	"  play <file...>                                                Run .play scenario files",
	"  run <file> [--once] [--view <port>] [--adapter <kind>]        Run a workflow locally",
	"  daemon [--db <path>] [--port <n>] [--socket <path>]           Start the Petrus host daemon",
	"  ps [--all] [--socket <path> | --url <url>]                    List workflow instances",
	"  deploy <manifest|pnet> [--workflow <id>] [--start]            Deploy an immutable workflow version",
	"  start <workflowId> [--version <id>] [--tokens <json>]         Start a workflow instance on the daemon",
	"  emit <instanceId> --source <s> --value <json> [--variant <v>] [--request-id <id>]  Deliver a source event",
	"  decide <instanceId> <opId> --variant <v> [--note <text>]      Settle a pending human decision",
	"  inspect <instanceId>                                          Inspect instance marking, budget, and ops",
	"  abort <instanceId> <opId>                                     Abort an in-flight operation",
	"  resolve <instanceId> <opId> --variant <v> [--value <json>]    Resolve a faulted/ended operation",
	"  ui [--port <n>] [--socket <path> | --url <url>]               Print or serve the local Control Panel",
	"  doctor [--db <path>] [--socket <path> | --url <url>]          Check host database and daemon health",
].join("\n");

/** Executes one `petrus` CLI invocation against injected `env` seams and returns `{ exitCode, stdout, stderr }`. */
export async function runCli(argv: readonly string[], env: CliEnv): Promise<CliResult> {
	const command = argv[0];
	try {
		if (isTopLevelHelpCommand(command)) {
			return okResult(formatHelpText(env.pluginDiscovery));
		}
		if (!BUILTIN_CLI_COMMANDS.has(command)) {
			return await dispatchExternalCommand(command, argv.slice(1), env);
		}
		return await runBuiltinCli(argv, env);
	} catch (error) {
		return errResult(`${error instanceof Error ? error.message : String(error)}\n`);
	}
}

function isTopLevelHelpCommand(command: string | undefined): command is undefined | "help" | "--help" | "-h" {
	return command === undefined || command === "help" || command === "--help" || command === "-h";
}

function formatPluginHelpLine(name: string): string {
	const pad = Math.max(2, 62 - name.length);
	return `  ${name}${" ".repeat(pad)}Run external plugin petrus-${name}`;
}

function formatHelpText(discovery: ExternalPluginDiscovery | undefined): string {
	const plugins = discovery !== undefined ? discoverExternalPlugins(discovery) : [];
	if (plugins.length === 0) {
		return `${HELP_TEXT}\n`;
	}
	const lines = plugins.map((plugin) => formatPluginHelpLine(plugin.name));
	return `${HELP_TEXT}\n\nExternal plugins:\n${lines.join("\n")}\n`;
}

async function runBuiltinCli(argv: readonly string[], env: CliEnv): Promise<CliResult> {
	const parsed = parseCliArgs(argv);
	if (boolFlag(parsed.flags, "help") || boolFlag(parsed.flags, "h")) {
		return okResult(formatHelpText(env.pluginDiscovery));
	}
	return dispatchCliCommand(parsed.command ?? "", parsed.positionals, parsed.flags, env);
}

async function dispatchExternalCommand(command: string, rawArgs: readonly string[], env: CliEnv): Promise<CliResult> {
	const executablePath =
		env.pluginDiscovery !== undefined ? resolveExternalSubcommand(command, env.pluginDiscovery) : undefined;
	if (executablePath === undefined) {
		return errResult(`unknown command: ${command}\n${formatHelpText(env.pluginDiscovery)}`);
	}
	const runner = env.spawnExternal ?? spawnExternalCommand;
	const result = await runner(executablePath, rawArgs, { cwd: env.cwd });
	return { exitCode: result.exitCode, stdout: "", stderr: result.stderr };
}

async function dispatchCliCommand(
	command: string,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	const local = await dispatchLocalCommand(command, positionals, flags, env);
	if (local !== undefined) {
		return local;
	}
	return dispatchDaemonCommand(command, positionals, flags, env);
}

async function dispatchLocalCommand(
	command: string,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult | undefined> {
	if (command === "check") {
		return runCheckCommand(positionals, flags, env);
	}
	if (command === "play") {
		return runPlayCommand(positionals, env);
	}
	if (command === "run") {
		return runWorkflowCommand(positionals, flags, env);
	}
	return dispatchHostLocalCommand(command, flags, env);
}

async function dispatchHostLocalCommand(
	command: string,
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult | undefined> {
	if (command === "daemon") {
		return runDaemonCommand(flags, env);
	}
	if (command === "ui") {
		return runUiCommand(flags, env);
	}
	if (command === "doctor") {
		return runDoctorCommand(flags, env);
	}
	return undefined;
}

async function dispatchDaemonCommand(
	command: string,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	const client = makeClient(flags, env);
	if (command === "ps") {
		const includeArchived = boolFlag(flags, "all");
		const value = await client.call("listInstances", { ...(includeArchived ? { includeArchived: true } : {}) });
		return okResult(`${JSON.stringify(value, null, 2)}\n`);
	}
	if (command === "deploy") {
		return runDeployCommand(client, positionals, flags, env);
	}
	if (command === "start") {
		return runStartCommand(client, positionals, flags);
	}
	return dispatchInstanceCommand(client, command, positionals, flags, env);
}

async function dispatchInstanceCommand(
	client: PetrusClient,
	command: string,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	if (command === "emit") {
		return runEmitCommand(client, positionals, flags, env);
	}
	return dispatchOpCommand(client, command, positionals, flags);
}

async function dispatchOpCommand(
	client: PetrusClient,
	command: string,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
): Promise<CliResult> {
	if (command === "decide") {
		return runDecideCommand(client, positionals, flags);
	}
	if (command === "inspect") {
		const id = requirePositional(positionals, 0, "instanceId");
		return okResult(`${JSON.stringify(await client.call("snapshot", { instanceId: id }), null, 2)}\n`);
	}
	if (command === "abort") {
		const id = requirePositional(positionals, 0, "instanceId");
		const opId = requirePositional(positionals, 1, "operationId");
		return okResult(
			`${JSON.stringify(await client.call("abort", { instanceId: id, operationId: opId }), null, 2)}\n`,
		);
	}
	return runResolveCommand(client, positionals, flags);
}

function runCheckCommand(
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): CliResult {
	const args: string[] = [...positionals];
	const maxStates = stringFlag(flags, "max-states");
	if (maxStates !== undefined) {
		args.push("--max-states", maxStates);
	}
	return netCheckCommand(args, (file) => env.readFile(resolve(env.cwd, file)));
}

function runPlayCommand(positionals: readonly string[], env: CliEnv): CliResult {
	return netPlayCommand(positionals, (file) => env.readFile(resolve(env.cwd, file)));
}

async function runWorkflowCommand(
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	const file = requirePositional(positionals, 0, "workflow file");
	const spec = loadDeployInput(resolve(env.cwd, file), stringFlag(flags, "workflow"), env);
	const adapter = parseAdapterKind(stringFlag(flags, "adapter") ?? "scripted");
	const viewPort = portFlag(flags, "view");
	const extraTokens = parseOptionalTokens(stringFlag(flags, "tokens"));
	const host = await openHostWithAdapter(adapter, stringFlag(flags, "db"), stringFlag(flags, "agent-cmd"), env);
	let server: PetrusServer | undefined;
	try {
		if (viewPort !== undefined) {
			server = await (env.openServer ?? openPetrusServer)({ host, port: viewPort, webhooks: host.webhooks });
		}
		return await executeLocalRun(host, spec, extraTokens, flags, server, env);
	} finally {
		await server?.close();
		await host.close();
	}
}

async function executeLocalRun(
	host: PetrusHost,
	spec: DeployInputSpec,
	extraTokens: ReturnType<typeof parseOptionalTokens>,
	flags: ReadonlyMap<string, string | true>,
	server: PetrusServer | undefined,
	env: CliEnv,
): Promise<CliResult> {
	const deployed = await host.deploy(spec);
	const started = await host.start({
		workflowId: deployed.workflowId,
		versionId: deployed.versionId,
		...(extraTokens !== undefined ? { initialTokens: extraTokens } : {}),
	});
	await host.waitUntilQuiescent(BACKGROUND_CONTEXT);
	await announceAndHoldRun(flags, server, env);
	const snap = await host.snapshot(started.instanceId);
	return okResult(formatLocalRunOutput(deployed, started, snap, server?.url));
}

async function announceAndHoldRun(
	flags: ReadonlyMap<string, string | true>,
	server: PetrusServer | undefined,
	env: CliEnv,
): Promise<void> {
	if (boolFlag(flags, "once")) {
		return;
	}
	notifyViewUrl(server?.url, env.onReady);
	await env.waitForShutdown?.();
}

function notifyViewUrl(url: string | undefined, onReady: ((output: string) => void) | undefined): void {
	if (url !== undefined) {
		onReady?.(`${JSON.stringify({ viewUrl: url })}\n`);
	}
}

function formatLocalRunOutput(
	deployed: unknown,
	started: unknown,
	snapshot: unknown,
	viewUrl: string | undefined,
): string {
	return `${JSON.stringify({ deployed, started, snapshot, ...(viewUrl !== undefined ? { viewUrl } : {}) }, null, 2)}\n`;
}

async function openHostWithAdapter(
	adapter: CliAdapterKind,
	dbPath: string | undefined,
	agentCmd: string | undefined,
	env: CliEnv,
): Promise<PetrusHost> {
	const built = buildAdapterPorts(adapter, agentCmd, env);
	const options = buildAdapterHostOptions(dbPath, built, env);
	return (env.openHost ?? openPetrusHost)(options);
}

type BuiltAdapterPorts = {
	readonly agentPort: AgentPort;
	readonly piPort?: PiAgentPort;
};

function buildAdapterPorts(adapter: CliAdapterKind, agentCmd: string | undefined, env: CliEnv): BuiltAdapterPorts {
	if (adapter === "pi") {
		return buildPiAdapterPort(env);
	}
	if (adapter === "scripted") {
		return { agentPort: scriptedAgentPort() };
	}
	const cmdPort = buildCmdLikePort(adapter, agentCmd, env);
	return { agentPort: cmdPort };
}

function buildPiAdapterPort(env: CliEnv): BuiltAdapterPorts {
	if (env.models === undefined && env.piDefaultAgent === undefined) {
		throw new Error(
			"--adapter pi requires a configured Pi model/provider (provide models or piDefaultAgent via CliEnv)",
		);
	}
	const piPort = createPiAgentPort(
		env.piDefaultAgent !== undefined ? { defaultAgent: env.piDefaultAgent } : undefined,
	);
	return { agentPort: piPort, piPort };
}

function buildCmdLikePort(adapter: "antigravity" | "cmd", agentCmd: string | undefined, env: CliEnv): CmdAgentPort {
	const shared = { cwd: env.cwd, ...(env.runCommand !== undefined ? { runCommand: env.runCommand } : {}) };
	if (adapter === "antigravity") {
		return createAntigravityCliAgentPort(shared);
	}
	return createCmdAgentPort({ command: agentCmd ?? "petrus-agent", ...shared });
}

function buildAdapterHostOptions(
	dbPath: string | undefined,
	built: BuiltAdapterPorts,
	env: CliEnv,
): OpenPetrusHostOptions {
	const storageOpt =
		dbPath !== undefined ? { sqlitePath: resolve(env.cwd, dbPath) } : { storage: new MemoryStorage() };
	return {
		...storageOpt,
		clock: env.clock,
		setTimer: env.setTimer,
		nonce: env.nonce,
		shellRunner: env.shellRunner ?? createNodeShellRunner({ defaultCwd: env.cwd }),
		agentPort: built.agentPort,
		...optionalAdapterExtras(built.piPort, env),
	};
}

function optionalAdapterExtras(
	piPort: PiAgentPort | undefined,
	env: CliEnv,
): Pick<OpenPetrusHostOptions, "runCommand" | "extraExtensions" | "models"> {
	return {
		...(env.runCommand !== undefined ? { runCommand: env.runCommand } : {}),
		...(env.models !== undefined ? { models: env.models } : {}),
		...(piPort !== undefined ? { extraExtensions: [piPort.extension] } : {}),
	};
}

async function runDaemonCommand(flags: ReadonlyMap<string, string | true>, env: CliEnv): Promise<CliResult> {
	const paths = resolveDaemonPaths(flags, env);
	const adapter = parseAdapterKind(stringFlag(flags, "adapter") ?? "scripted");
	const host = await openHostWithAdapter(adapter, paths.dbPath, stringFlag(flags, "agent-cmd"), env);
	return serveAndHold(
		host,
		() =>
			(env.openServer ?? openPetrusServer)({
				host,
				port: paths.port,
				socketPath: paths.socketPath,
				webhooks: host.webhooks,
			}),
		env,
		(server) => ({
			status: "running",
			dbPath: paths.dbPath,
			socketPath: paths.socketPath,
			url: server.url,
			rehydratedVersions: host.rehydratedVersions,
		}),
	);
}

async function serveAndHold(
	host: PetrusHost,
	startServer: () => Promise<PetrusServer>,
	env: CliEnv,
	summary: (server: PetrusServer) => Readonly<Record<string, unknown>>,
): Promise<CliResult> {
	let server: PetrusServer | undefined;
	try {
		server = await startServer();
		const text = `${JSON.stringify(summary(server), null, 2)}\n`;
		env.onReady?.(text);
		await env.waitForShutdown?.();
		return okResult(text);
	} finally {
		await server?.close();
		await host.close();
	}
}

function resolveDaemonPaths(
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): { readonly dbPath: string; readonly socketPath: string; readonly port: number } {
	return {
		dbPath: resolve(env.cwd, stringFlag(flags, "db") ?? env.defaultDbPath),
		socketPath: resolve(env.cwd, stringFlag(flags, "socket") ?? env.defaultSocketPath),
		port: portFlag(flags, "port") ?? 0,
	};
}

async function runDeployCommand(
	client: PetrusClient,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	const file = requirePositional(positionals, 0, "manifest or .pnet file");
	const shouldStart = boolFlag(flags, "start");
	const extraTokens = parseOptionalTokens(stringFlag(flags, "tokens"));
	const payload = loadDeployInput(resolve(env.cwd, file), stringFlag(flags, "workflow"), env);
	const deployed = await client.call("deploy", payload);
	if (!shouldStart) {
		return okResult(`${JSON.stringify(deployed, null, 2)}\n`);
	}
	const started = await startDeployedVersion(client, deployed, extraTokens);
	return okResult(`${JSON.stringify({ deployed, started }, null, 2)}\n`);
}

async function startDeployedVersion(
	client: PetrusClient,
	deployed: JsonValue,
	extraTokens: ReturnType<typeof parseOptionalTokens>,
): Promise<JsonValue> {
	const checked = validateDeployedVersion.validate(deployed);
	if (!checked.ok) {
		throw new Error("deploy answered without workflowId and versionId");
	}
	return client.call("start", {
		workflowId: checked.value.workflowId,
		versionId: checked.value.versionId,
		...(extraTokens !== undefined ? { initialTokens: extraTokens } : {}),
	});
}

async function runStartCommand(
	client: PetrusClient,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
): Promise<CliResult> {
	const workflowId = requirePositional(positionals, 0, "workflowId");
	const versionId = stringFlag(flags, "version");
	const extraTokens = parseOptionalTokens(stringFlag(flags, "tokens"));
	const result = await client.call("start", {
		workflowId,
		...(versionId !== undefined ? { versionId } : {}),
		...(extraTokens !== undefined ? { initialTokens: extraTokens } : {}),
	});
	return okResult(`${JSON.stringify(result, null, 2)}\n`);
}

async function runEmitCommand(
	client: PetrusClient,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<CliResult> {
	const instanceId = requirePositional(positionals, 0, "instanceId");
	const source = resolveAliasedFlag(flags, "source", "place");
	const value = parseJsonArg(resolveAliasedFlag(flags, "value", "token"), "--value");
	const variant = defaultEmitVariant(flags, value);
	const deliveryKey = stringFlag(flags, "request-id") ?? `cli-emit:${source}:${env.nonce()}`;
	const result = await client.call("deliver", {
		instanceId,
		integration: "cli",
		deliveryKey,
		events: [{ transition: source, result: { variant, value } }],
	});
	return okResult(`${JSON.stringify(result, null, 2)}\n`);
}

function resolveAliasedFlag(flags: ReadonlyMap<string, string | true>, canonical: string, legacy: string): string {
	return stringFlag(flags, canonical) ?? stringFlag(flags, legacy) ?? requireFlag(flags, canonical);
}

function defaultEmitVariant(flags: ReadonlyMap<string, string | true>, value: unknown): string {
	return stringFlag(flags, "variant") ?? (value === null ? "done" : "ok");
}

type OperationVariantArgs = {
	readonly instanceId: string;
	readonly operationId: string;
	readonly variant: string;
	readonly valueRaw: string | undefined;
};

function readOperationVariantArgs(
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
): OperationVariantArgs {
	return {
		instanceId: requirePositional(positionals, 0, "instanceId"),
		operationId: requirePositional(positionals, 1, "operationId"),
		variant: requireFlag(flags, "variant"),
		valueRaw: stringFlag(flags, "value"),
	};
}

async function runDecideCommand(
	client: PetrusClient,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
): Promise<CliResult> {
	const { instanceId, operationId: opId, variant, valueRaw } = readOperationVariantArgs(positionals, flags);
	const note = stringFlag(flags, "note");
	const actor = stringFlag(flags, "actor");
	const result = await client.call("decide", {
		instanceId,
		operationId: opId,
		decision: {
			variant,
			...(valueRaw !== undefined ? { value: parseJsonArg(valueRaw, "--value") } : {}),
			...(note !== undefined ? { note } : {}),
			...(actor !== undefined ? { actor } : {}),
		},
	});
	return okResult(`${JSON.stringify(result, null, 2)}\n`);
}

async function runResolveCommand(
	client: PetrusClient,
	positionals: readonly string[],
	flags: ReadonlyMap<string, string | true>,
): Promise<CliResult> {
	const { instanceId, operationId: opId, variant, valueRaw } = readOperationVariantArgs(positionals, flags);
	const value = valueRaw !== undefined ? parseJsonArg(valueRaw, "--value") : null;
	const result = await client.call("resolve", {
		instanceId,
		operationId: opId,
		result: { variant, value },
	});
	return okResult(`${JSON.stringify(result, null, 2)}\n`);
}

async function runUiCommand(flags: ReadonlyMap<string, string | true>, env: CliEnv): Promise<CliResult> {
	const url = stringFlag(flags, "url");
	if (url !== undefined) {
		return okResult(`${JSON.stringify({ uiUrl: url })}\n`);
	}
	// Validate CLI flags BEFORE opening the host so invalid flags never leak a database lock.
	const port = portFlag(flags, "port") ?? 0;
	const host = await openHostWithAdapter("scripted", stringFlag(flags, "db"), undefined, env);
	return serveAndHold(
		host,
		() => (env.openServer ?? openPetrusServer)({ host, port, webhooks: host.webhooks }),
		env,
		(server) => ({ uiUrl: server.url, port: server.port }),
	);
}

async function runDoctorCommand(flags: ReadonlyMap<string, string | true>, env: CliEnv): Promise<CliResult> {
	const dbPath = resolve(env.cwd, stringFlag(flags, "db") ?? env.defaultDbPath);
	const socketPath = resolve(env.cwd, stringFlag(flags, "socket") ?? env.defaultSocketPath);
	const daemon = await probeDaemonHealth(flags, env);
	const report = {
		ok: true,
		dbPath,
		dbExists: env.fileExists(dbPath),
		socketPath,
		socketExists: env.fileExists(socketPath),
		daemon,
	};
	return okResult(`${JSON.stringify(report, null, 2)}\n`);
}

async function probeDaemonHealth(
	flags: ReadonlyMap<string, string | true>,
	env: CliEnv,
): Promise<{ readonly reachable: boolean; readonly health?: JsonValue; readonly error?: string }> {
	const client = makeClient(flags, env);
	try {
		const health = await client.health();
		return { reachable: true, health };
	} catch (error) {
		return { reachable: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function makeClient(flags: ReadonlyMap<string, string | true>, env: CliEnv): PetrusClient {
	const url = stringFlag(flags, "url");
	const target: PetrusClientTarget =
		url !== undefined
			? { baseUrl: url }
			: { socketPath: resolve(env.cwd, stringFlag(flags, "socket") ?? env.defaultSocketPath) };
	return (env.createClient ?? createPetrusClient)(target);
}

type DeployInputSpec = Parameters<PetrusHost["deploy"]>[0];

function loadDeployInput(fullPath: string, workflowOverride: string | undefined, env: CliEnv): DeployInputSpec {
	const text = env.readFile(fullPath);
	if (text === undefined) {
		throw new Error(`file not found: ${fullPath}`);
	}
	if (extname(fullPath) === ".pnet") {
		const subFiles = collectSubFiles(fullPath, text, env);
		return {
			workflowId: workflowOverride ?? deriveWorkflowName(fullPath),
			pnetSource: text,
			...(subFiles !== undefined ? { subFiles } : {}),
			bindings: {},
		};
	}
	return loadManifestDeployInput(fullPath, text, workflowOverride, env);
}

function loadManifestDeployInput(
	manifestPath: string,
	text: string,
	workflowOverride: string | undefined,
	env: CliEnv,
): DeployInputSpec {
	const parsed = parseWorkflowManifest(text);
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	const manifest = parsed.value;
	const { netPath, pnetSource } = readManifestNetSource(manifestPath, manifest.net, env);
	const subFiles = collectSubFiles(netPath, pnetSource, env);
	return {
		workflowId: workflowOverride ?? manifest.workflowId,
		pnetSource,
		bindings: manifest.bindings,
		...optionalManifestExtras(subFiles, manifest),
	};
}

function optionalManifestExtras(
	subFiles: Record<string, string> | undefined,
	manifest: { readonly ingress?: DeployInputSpec["ingress"]; readonly startLimit?: number },
): Pick<DeployInputSpec, "subFiles" | "ingress" | "startLimit"> {
	return {
		...(subFiles !== undefined ? { subFiles } : {}),
		...(manifest.ingress !== undefined ? { ingress: manifest.ingress } : {}),
		...(manifest.startLimit !== undefined ? { startLimit: manifest.startLimit } : {}),
	};
}

function readManifestNetSource(
	manifestPath: string,
	netRelPath: string | undefined,
	env: CliEnv,
): { readonly netPath: string; readonly pnetSource: string } {
	if (netRelPath === undefined) {
		throw new Error(`manifest ${manifestPath} must declare a "net" .pnet file path`);
	}
	const netPath = resolve(dirname(manifestPath), netRelPath);
	const pnetSource = env.readFile(netPath);
	if (pnetSource === undefined) {
		throw new Error(`referenced .pnet file not found: ${netPath}`);
	}
	return { netPath, pnetSource };
}

function collectSubFiles(rootFile: string, rootSource: string, env: CliEnv): Record<string, string> | undefined {
	const rootDir = dirname(rootFile);
	const collected: Record<string, string> = {};
	const visited = new Set<string>([rootFile]);
	collectSubFilesRecursive(rootFile, rootSource, rootDir, env, visited, collected);
	return Object.keys(collected).length > 0 ? collected : undefined;
}

function collectSubFilesRecursive(
	currentFile: string,
	currentSource: string,
	rootDir: string,
	env: CliEnv,
	visited: Set<string>,
	collected: Record<string, string>,
): void {
	const parsed = parseNet(currentSource);
	for (const statement of parsed.document.statements) {
		if (statement.kind !== "use") {
			continue;
		}
		loadReferencedSubFile(currentFile, statement.file, rootDir, env, visited, collected);
	}
}

function loadReferencedSubFile(
	currentFile: string,
	targetRel: string,
	rootDir: string,
	env: CliEnv,
	visited: Set<string>,
	collected: Record<string, string>,
): void {
	const diskPath = resolve(dirname(currentFile), targetRel);
	if (visited.has(diskPath)) {
		return;
	}
	visited.add(diskPath);
	const source = env.readFile(diskPath);
	if (source === undefined) {
		throw new Error(`referenced sub-net file not found: ${diskPath}`);
	}
	const virtualKey = normalizeRelativeSubKey(rootDir, diskPath, currentFile, targetRel);
	collected[virtualKey] = source;
	collectSubFilesRecursive(diskPath, source, rootDir, env, visited, collected);
}

function normalizeRelativeSubKey(rootDir: string, diskPath: string, currentFile: string, targetRel: string): string {
	const relFromRoot = relative(rootDir, diskPath).replaceAll("\\", "/");
	const key = relFromRoot !== "" ? relFromRoot : resolveNetPath(currentFile, targetRel);
	return posix.normalize(key);
}

function deriveWorkflowName(filePath: string): string {
	const base = filePath.split("/").at(-1) ?? "workflow";
	return base.replace(/\.pnet$/, "") || "workflow";
}

function parseAdapterKind(raw: string): CliAdapterKind {
	if (raw === "scripted" || raw === "antigravity" || raw === "pi" || raw === "cmd") {
		return raw;
	}
	throw new Error(`unsupported adapter "${raw}" (expected scripted, antigravity, pi, or cmd)`);
}

function parseOptionalTokens(raw: string | undefined): Record<ReturnType<typeof placeId>, JsonValue[]> | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const parsed = parseJsonArg(raw, "--tokens");
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("--tokens must be a JSON object mapping place names to token arrays");
	}
	return Object.fromEntries(
		Object.entries(parsed).map(([place, value]) => [placeId(place), Array.isArray(value) ? value : [value]]),
	);
}

function parseJsonArg(raw: string, flagName: string): JsonValue {
	try {
		const parsed: unknown = JSON.parse(raw);
		const checked = validateJson.validate(parsed);
		if (!checked.ok) {
			throw new Error(checked.errors.map((e) => e.message).join("; "));
		}
		return checked.value;
	} catch (error) {
		throw new Error(`invalid JSON for ${flagName}: ${error instanceof Error ? error.message : String(error)}`, {
			cause: error,
		});
	}
}

function requirePositional(positionals: readonly string[], index: number, label: string): string {
	const value = positionals[index];
	if (value === undefined || value.trim() === "") {
		throw new Error(`missing required argument <${label}>`);
	}
	return value;
}

function requireFlag(flags: ReadonlyMap<string, string | true>, name: string): string {
	const value = stringFlag(flags, name);
	if (value === undefined || value.trim() === "") {
		throw new Error(`missing required flag --${name}`);
	}
	return value;
}

function okResult(stdout: string): CliResult {
	return { exitCode: 0, stdout, stderr: "" };
}

function errResult(stderr: string): CliResult {
	return { exitCode: 1, stdout: "", stderr };
}

/** Builds default host database and socket paths inside `stateDir`. */
export function defaultHostPaths(stateDir: string): { readonly dbPath: string; readonly socketPath: string } {
	return {
		dbPath: join(stateDir, "petrus.sqlite"),
		socketPath: join(stateDir, "petrus.sock"),
	};
}
