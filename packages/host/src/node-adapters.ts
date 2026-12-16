import { spawn } from "node:child_process";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type {
	AgentDispatchHandle,
	AgentDispatchRequest,
	AgentPort,
	AgentSendRequest,
	OperationId,
	ShellCommand,
	ShellCommandResult,
	ShellRunner,
} from "@petrus/drivers";
import { externalConversationId } from "@petrus/drivers";
import { ExternalAgentBindingsDoc } from "./catalog.ts";
import type { CommandRunner } from "./ingress.ts";
import { nodeCommandRunner } from "./sensors/git-local.ts";

/** Options for creating a `ShellRunner` over `node:child_process`. */
export type NodeShellRunnerOptions = {
	/** Default working directory when a shell transition does not specify `cwd`. */
	readonly defaultCwd?: string;
	/** Base process environment keys forwarded to child commands (defaults to safe `PATH` only). */
	readonly baseEnv?: Readonly<Record<string, string>>;
};

/**
 * Creates a Node.js `ShellRunner` backed by `node:child_process` `spawn` with `AbortSignal` cancellation
 * and explicit environment confinement.
 */
export function createNodeShellRunner(options: NodeShellRunnerOptions = {}): ShellRunner {
	return {
		run: (command) => runSpawnedShellCommand(command, options),
	};
}

function runSpawnedShellCommand(command: ShellCommand, options: NodeShellRunnerOptions): Promise<ShellCommandResult> {
	return new Promise((resolveRun, rejectRun) => {
		const env = buildChildEnv(options.baseEnv, command);
		const cwd = command.cwd ?? options.defaultCwd;
		const child = spawn(command.command, [...command.args], {
			...(cwd !== undefined ? { cwd } : {}),
			env,
			stdio: ["ignore", "pipe", "pipe"],
			signal: command.signal,
		});
		collectChildOutput(child, command.signal, resolveRun, rejectRun);
	});
}

function buildChildEnv(
	baseEnv: Readonly<Record<string, string>> | undefined,
	command: Pick<ShellCommand, "instanceId" | "operationId" | "transition" | "env">,
): Record<string, string> {
	const fallbackPath = process.env.PATH !== undefined ? { PATH: process.env.PATH } : {};
	return {
		...(baseEnv ?? fallbackPath),
		...(command.env ?? {}),
		PETRUS_INSTANCE_ID: String(command.instanceId),
		PETRUS_OPERATION_ID: command.operationId,
		PETRUS_TRANSITION: command.transition,
	};
}

function collectChildOutput(
	child: ReturnType<typeof spawn>,
	signal: ShellCommand["signal"],
	resolveRun: (result: ShellCommandResult) => void,
	rejectRun: (error: Error) => void,
): void {
	const stdoutChunks: Buffer[] = [];
	const stderrChunks: Buffer[] = [];
	child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
	child.on("error", (error) => {
		if (signal.aborted) {
			resolveRun(abortedShellResult(stdoutChunks, stderrChunks));
			return;
		}
		rejectRun(error);
	});
	child.on("close", (code) => {
		resolveRun({
			exitCode: code,
			stdout: Buffer.concat(stdoutChunks).toString("utf8"),
			stderr: Buffer.concat(stderrChunks).toString("utf8"),
		});
	});
}

function abortedShellResult(stdoutChunks: readonly Buffer[], stderrChunks: readonly Buffer[]): ShellCommandResult {
	return {
		exitCode: null,
		stdout: Buffer.concat(stdoutChunks).toString("utf8"),
		stderr: Buffer.concat(stderrChunks).toString("utf8"),
		timedOut: true,
	};
}

/** CLI-command-backed `AgentPort` with optional durable binding attachment on a Pi Durable `Harness`. */
export type CmdAgentPort = AgentPort & {
	/** Attaches the host `Harness` so `(instanceId, operationId) -> conversationId` persists durably across restarts. */
	readonly attach: (harness: Harness) => void;
};

/** Options for creating a CLI-command-backed `AgentPort` (`--adapter cmd` or `--adapter antigravity`). */
export type CmdAgentPortOptions = {
	/** Executable invoked to dispatch an agent prompt (e.g. `"agentapi"` or custom CLI binary). */
	readonly command: string;
	/** Optional fixed leading arguments passed before dispatch args. */
	readonly baseArgs?: readonly string[];
	/** Working directory for spawned agent CLI commands. */
	readonly cwd?: string;
	/** Optional already-opened `Harness` for durable dispatch binding persistence. */
	readonly harness?: Harness;
	/** Injected command runner seam for deterministic tests (defaults to `nodeCommandRunner`). */
	readonly runCommand?: CommandRunner;
	/** Optional fallback lookup invoked when a binding is absent locally (e.g. remote tag search). */
	readonly findRemote?: (
		instanceId: ConversationId,
		opId: OperationId,
		signal: AbortSignal,
	) => Promise<AgentDispatchHandle | undefined>;
	/** Builds CLI arguments for a `spawn` dispatch request. */
	readonly buildSpawnArgs?: (request: AgentDispatchRequest) => readonly string[];
	/** Builds CLI arguments for a `send` dispatch request. */
	readonly buildSendArgs?: (request: AgentSendRequest) => readonly string[];
};

/**
 * Creates an `AgentPort` dispatching work to an external CLI command (`--adapter cmd`).
 * Persists dispatched conversation ids durably in `ExternalAgentBindingsDoc` once attached to a `Harness`
 * so `findByOperationId` survives restarts without duplicating external spawns.
 */
export function createCmdAgentPort(options: CmdAgentPortOptions): CmdAgentPort {
	const runner = options.runCommand ?? nodeCommandRunner;
	const dispatched = new Map<string, AgentDispatchHandle>();
	const spawnArgs = options.buildSpawnArgs ?? defaultCmdSpawnArgs;
	const sendArgs = options.buildSendArgs ?? defaultCmdSendArgs;
	let attachedHarness: Harness | undefined = options.harness;

	const runAndRecord = async (
		request: AgentDispatchRequest,
		args: readonly string[],
		signal: AbortSignal,
		fallbackId?: string,
	): Promise<AgentDispatchHandle> => {
		const res = await runAgentCli(options, runner, args, signal);
		const convId = parseCmdConversationId(
			res.stdout,
			fallbackId ?? `cmd:${String(request.instanceId)}:${request.operationId}`,
		);
		const handle: AgentDispatchHandle = { conversationId: externalConversationId(convId) };
		await persistCmdHandle(attachedHarness, dispatched, request.instanceId, request.operationId, handle, signal);
		return handle;
	};

	return {
		attach: (harness) => {
			attachedHarness = harness;
		},
		findByOperationId: (instanceId, opId, signal) =>
			lookupCmdHandle(attachedHarness, dispatched, options.findRemote, instanceId, opId, signal),
		spawn: (request, signal) => runAndRecord(request, spawnArgs(request), signal),
		send: (request, signal) => runAndRecord(request, sendArgs(request), signal, request.conversationId),
	};
}

async function runAgentCli(
	options: CmdAgentPortOptions,
	runner: CommandRunner,
	args: readonly string[],
	signal: AbortSignal,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
	const fullArgs = [...(options.baseArgs ?? []), ...args];
	const res = await runner(options.command, fullArgs, {
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		signal,
	});
	if (res.exitCode !== 0) {
		throw new Error(`agent command "${options.command}" failed (${String(res.exitCode)}): ${res.stderr.trim()}`);
	}
	return res;
}

async function persistCmdHandle(
	harness: Harness | undefined,
	memory: Map<string, AgentDispatchHandle>,
	instanceId: ConversationId,
	opId: OperationId,
	handle: AgentDispatchHandle,
	signal: AbortSignal,
): Promise<void> {
	const key = cmdKey(instanceId, opId);
	memory.set(key, handle);
	if (harness === undefined) {
		return;
	}
	const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
	await harness.commit(async (tx) => {
		const draft = await tx.doc(ExternalAgentBindingsDoc, ROOT_CONVERSATION_ID);
		draft.bindings[key] = handle.conversationId;
	}, ctx);
}

async function lookupCmdHandle(
	harness: Harness | undefined,
	memory: ReadonlyMap<string, AgentDispatchHandle>,
	findRemote: CmdAgentPortOptions["findRemote"],
	instanceId: ConversationId,
	opId: OperationId,
	signal: AbortSignal,
): Promise<AgentDispatchHandle | undefined> {
	const key = cmdKey(instanceId, opId);
	const durable = await readDurableCmdHandle(harness, key, signal);
	if (durable !== undefined) {
		return durable;
	}
	const cached = memory.get(key);
	if (cached !== undefined) {
		return cached;
	}
	return findRemote?.(instanceId, opId, signal);
}

async function readDurableCmdHandle(
	harness: Harness | undefined,
	key: string,
	signal: AbortSignal,
): Promise<AgentDispatchHandle | undefined> {
	if (harness === undefined) {
		return undefined;
	}
	const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const doc = await harness.snapshot(ExternalAgentBindingsDoc, ROOT_CONVERSATION_ID, ctx);
	const convId = doc !== undefined && Object.hasOwn(doc.bindings, key) ? doc.bindings[key] : undefined;
	return convId !== undefined ? { conversationId: externalConversationId(convId) } : undefined;
}

/**
 * Creates an `AgentPort` targeting Antigravity's `agentapi` CLI (`--adapter antigravity`).
 * Uses `agentapi new-conversation` (with `--profile` when declared) and `agentapi send-message --as-user`,
 * and persists dispatch handles durably in `ExternalAgentBindingsDoc` once attached to a `Harness`.
 */
export function createAntigravityCliAgentPort(
	options: Pick<CmdAgentPortOptions, "cwd" | "harness" | "runCommand" | "findRemote"> = {},
): CmdAgentPort {
	return createCmdAgentPort({
		...options,
		command: "agentapi",
		buildSpawnArgs: (req) => [
			"new-conversation",
			...(req.profile !== undefined ? [`--profile=${req.profile}`] : []),
			`--title=[petrus:op:${req.operationId}] ${req.transition}`,
			req.prompt,
		],
		buildSendArgs: (req) => ["send-message", "--as-user", req.conversationId, req.prompt],
	});
}

function defaultCmdSpawnArgs(request: AgentDispatchRequest): readonly string[] {
	return [
		"--operation-id",
		request.operationId,
		"--transition",
		request.transition,
		...(request.profile !== undefined ? ["--profile", request.profile] : []),
		request.prompt,
	];
}

function defaultCmdSendArgs(request: AgentSendRequest): readonly string[] {
	return [
		"--conversation-id",
		request.conversationId,
		"--operation-id",
		request.operationId,
		"--transition",
		request.transition,
		request.prompt,
	];
}

function parseCmdConversationId(stdout: string, fallback: string): string {
	const trimmed = stdout.trim();
	if (trimmed === "") {
		return fallback;
	}
	const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
	return firstLine !== "" ? firstLine : fallback;
}

function cmdKey(instanceId: number, opId: string): string {
	return `${String(instanceId)}::${opId}`;
}
