import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, lit, nul, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { parseJson } from "./json.ts";

/** Result of a synchronous subprocess run with exit code, signal, error code, streams, and elapsed ms. */
export type ExecResult = {
	readonly exitCode: number;
	readonly signal: NodeJS.Signals | null;
	readonly errorCode: string | undefined;
	readonly stdout: string;
	readonly stderr: string;
	readonly durationMs: number;
};

/** Options for `runExec`. */
export type RunExecOptions = {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly input?: string;
	readonly timeoutMs?: number;
};

const errorCodeSchema = compile(obj({ code: opt(str()) }, { open: true }));

function isInheritedSensitiveVar(key: string): boolean {
	return key.startsWith("PETRUS_") || key.startsWith("ANTIGRAVITY_") || key.startsWith("GIT_");
}

/** Builds a sanitized child environment: strips `PETRUS_*`, `ANTIGRAVITY_*`, `GIT_*`, isolates `HOME` and Git config. */
export function buildSanitizedEnv(
	fakeHome: string,
	extra: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!isInheritedSensitiveVar(key)) {
			clean[key] = value;
		}
	}
	return {
		...clean,
		HOME: fakeHome,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		...extra,
	};
}

/** Builds a sanitized browser environment (strips `PETRUS_*`/`ANTIGRAVITY_*`/`GIT_*` while preserving browser cache lookup). */
export function buildSanitizedBrowserEnv(): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!isInheritedSensitiveVar(key)) {
			clean[key] = value;
		}
	}
	return clean;
}

function safeStreamText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** Runs an executable via `spawnSync`, preserving stderr on exit 0 and treating signals/errors as non-zero failures. */
export function runExec(command: string, args: readonly string[], options: RunExecOptions = {}): ExecResult {
	const startedAt = performance.now();
	const result = spawnSync(command, [...args], {
		cwd: options.cwd,
		env: options.env,
		input: options.input,
		timeout: options.timeoutMs ?? 60_000,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
	const durationMs = Math.round(performance.now() - startedAt);
	const errorCode = extractErrorCode(result.error);
	const exitCode = resolveSpawnExitCode(result.status, result.signal, result.error);
	const stdout = safeStreamText(result.stdout);
	const stderr = appendSpawnError(safeStreamText(result.stderr), result.error);
	return { exitCode, signal: result.signal, errorCode, stdout, stderr, durationMs };
}

function extractErrorCode(error: Error | undefined): string | undefined {
	if (error === undefined) {
		return undefined;
	}
	const checked = errorCodeSchema.validate(error);
	return checked.ok ? checked.value.code : undefined;
}

function nonZeroStatus(status: number | null): number {
	return status !== null && status !== 0 ? status : 1;
}

function resolveSpawnExitCode(status: number | null, signal: NodeJS.Signals | null, error: Error | undefined): number {
	if (error !== undefined || signal !== null) {
		return nonZeroStatus(status);
	}
	return status ?? 1;
}

function appendSpawnError(stderr: string, error: Error | undefined): string {
	return error === undefined
		? stderr
		: `${stderr}${stderr.endsWith("\n") || stderr === "" ? "" : "\n"}${error.message}`;
}

/** Result of a graceful `SIGTERM` shutdown attempt. */
type GracefulStopResult = {
	readonly exitCode: number | null;
	readonly forcedKill: boolean;
};

/** Handle for a spawned long-running daemon or sidecar process. */
export type ManagedProcess = {
	readonly pid: number;
	readonly readyJson: unknown;
	readonly getStderr: () => string;
	readonly stopGraceful: () => Promise<GracefulStopResult>;
	readonly killSigkill: () => Promise<NodeJS.Signals | null>;
};

/** Spawns a Node script and waits until stdout yields a complete JSON object. */
export async function spawnJsonProcess(
	args: readonly string[],
	options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs?: number },
): Promise<ManagedProcess> {
	const child = spawn(process.execPath, [...args], {
		cwd: options.cwd,
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stderrChunks: string[] = [];
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderrChunks.push(chunk);
	});
	const readyJson = await waitForReadyJson(child, () => stderrChunks.join(""), options.timeoutMs ?? 20_000);
	const pid = child.pid;
	if (pid === undefined) {
		throw new Error(`spawned process missing pid: ${args.join(" ")}`);
	}
	return {
		pid,
		readyJson,
		getStderr: () => stderrChunks.join(""),
		stopGraceful: () => stopChildGraceful(child),
		killSigkill: () => killChildSigkill(child),
	};
}

function tryParseJsonObject(text: string): { readonly ok: true; readonly value: unknown } | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) {
		return undefined;
	}
	try {
		return { ok: true, value: JSON.parse(trimmed) };
	} catch {
		return undefined;
	}
}

function waitForReadyJson(child: ChildProcess, getStderr: () => string, timeoutMs: number): Promise<unknown> {
	return new Promise((resolveReady, rejectReady) => {
		let stdoutBuffer = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectReady(new Error(`timed out waiting for ready JSON (stderr: ${getStderr()})`));
		}, timeoutMs);
		const finish = (fn: () => void): void => {
			clearTimeout(timer);
			fn();
		};
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdoutBuffer += chunk;
			const parsed = tryParseJsonObject(stdoutBuffer);
			if (parsed !== undefined) {
				finish(() => {
					resolveReady(parsed.value);
				});
			}
		});
		child.once("error", (error) => {
			finish(() => {
				rejectReady(new Error(`failed to spawn child process: ${error.message}`, { cause: error }));
			});
		});
		child.once("exit", (code, signal) => {
			finish(() => {
				rejectReady(
					new Error(
						`process exited before ready (code=${String(code)}, signal=${String(signal)}, stderr=${getStderr()})`,
					),
				);
			});
		});
	});
}

function waitForChildExit(
	child: ChildProcess,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
	if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolveExit) => {
		child.once("exit", (code, signal) => {
			resolveExit({ code, signal });
		});
	});
}

function tryKillGroup(pid: number | undefined, signal: NodeJS.Signals, detachedGroup: boolean): boolean {
	if (!detachedGroup || pid === undefined || process.platform === "win32") {
		return false;
	}
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals, detachedGroup: boolean): void {
	if (tryKillGroup(child.pid, signal, detachedGroup)) {
		return;
	}
	try {
		child.kill(signal);
	} catch {
		// Child exited concurrently before signal delivery.
	}
}

async function stopChildGraceful(child: ChildProcess): Promise<GracefulStopResult> {
	if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
		return { exitCode: child.exitCode, forcedKill: false };
	}
	killProcessTree(child, "SIGTERM", false);
	const exited = await raceTimeout(waitForChildExit(child), 5_000);
	if (exited === undefined) {
		killProcessTree(child, "SIGKILL", false);
		await waitForChildExit(child);
		return { exitCode: null, forcedKill: true };
	}
	return { exitCode: exited.code, forcedKill: false };
}

async function killChildSigkill(child: ChildProcess): Promise<NodeJS.Signals | null> {
	const exitPromise = waitForChildExit(child);
	killProcessTree(child, "SIGKILL", false);
	const exited = await exitPromise;
	return exited.signal;
}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	return new Promise((resolveRace) => {
		const timer = setTimeout(() => {
			resolveRace(undefined);
		}, timeoutMs);
		void promise.then((value) => {
			clearTimeout(timer);
			resolveRace(value);
		});
	});
}

const jsonRpcResponseSchema = obj(
	{
		jsonrpc: lit("2.0"),
		id: union([int(), str(), nul()]),
		result: opt(unknown()),
		error: opt(obj({ code: int(), message: str() }, { open: true })),
	},
	{ open: true },
);

const mcpToolResultSchema = obj(
	{
		content: arr(obj({ type: str(), text: str() }, { open: true })),
		isError: opt(bool()),
	},
	{ open: true },
);

/** Result of closing an `McpStdioClient`, including EOF-timeout and protocol-violation diagnostics. */
type McpCloseResult = {
	readonly exitCode: number | null;
	readonly eofTimedOut: boolean;
	readonly forcedKill: boolean;
	readonly protocolErrors: readonly string[];
};

/** Target executable for `startMcpStdioClient` (a `.ts` script run under Node, or an explicit command + args). */
export type McpSpawnTarget = string | { readonly command: string; readonly args: readonly string[] };

/** Stdio JSON-RPC 2.0 client driving a live `petrus-mcp.ts` child process. */
export type McpStdioClient = {
	readonly request: (method: string, params?: unknown) => Promise<unknown>;
	readonly notify: (method: string, params?: unknown) => void;
	readonly callTool: <T>(name: string, args: Readonly<Record<string, unknown>>, schema: Schema<T>) => Promise<T>;
	readonly callToolRaw: (
		name: string,
		args: Readonly<Record<string, unknown>>,
	) => Promise<{ readonly isError: boolean; readonly text: string }>;
	readonly close: () => Promise<McpCloseResult>;
};

type PendingRpc = { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void };

type McpClientState = {
	readonly child: ChildProcess;
	readonly pending: Map<number, PendingRpc>;
	readonly protocolErrors: string[];
	readonly closePromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
	lineBuffer: string;
	stderrText: string;
	stdinBroken: boolean;
	nextId: number;
};

function spawnMcpProcess(
	target: McpSpawnTarget,
	socketPath: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): ChildProcess {
	const command = typeof target === "string" ? process.execPath : target.command;
	const args =
		typeof target === "string" ? [target, "--socket", socketPath] : [...target.args, "--socket", socketPath];
	return spawn(command, args, {
		cwd,
		env,
		detached: process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
	});
}

function createMcpClientState(child: ChildProcess): McpClientState {
	const closePromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
		(resolveClose) => {
			child.once("close", (code, signal) => {
				resolveClose({ code, signal });
			});
		},
	);
	return {
		child,
		pending: new Map<number, PendingRpc>(),
		protocolErrors: [],
		closePromise,
		lineBuffer: "",
		stderrText: "",
		stdinBroken: false,
		nextId: 1,
	};
}

function attachMcpStdioListeners(state: McpClientState): void {
	const { child } = state;
	child.stdin?.on("error", (error) => {
		state.stdinBroken = true;
		recordProtocolError(state, `petrus-mcp stdin error: ${error.message}`);
	});
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		state.stderrText += chunk;
	});
}

type ProcEntry = { readonly pid: number; readonly ppid: number; readonly pgid: number };

function parseProcLine(line: string): ProcEntry | undefined {
	const parts = line.trim().split(/\s+/);
	if (parts.length !== 3) {
		return undefined;
	}
	const pid = Number(parts[0]);
	const ppid = Number(parts[1]);
	const pgid = Number(parts[2]);
	return Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid) ? { pid, ppid, pgid } : undefined;
}

function listPosixProcessTable(): readonly ProcEntry[] {
	if (process.platform === "win32") {
		return [];
	}
	const res = spawnSync("ps", ["-ax", "-o", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 2_000 });
	if (res.status !== 0 || typeof res.stdout !== "string") {
		return [];
	}
	return res.stdout
		.split("\n")
		.map(parseProcLine)
		.filter((entry): entry is ProcEntry => entry !== undefined);
}

function enqueueDirectChildren(
	parentPid: number,
	table: readonly ProcEntry[],
	pids: Set<number>,
	pgids: Set<number>,
	queue: number[],
): void {
	for (const entry of table) {
		if (entry.ppid === parentPid && !pids.has(entry.pid)) {
			pids.add(entry.pid);
			pgids.add(entry.pgid);
			queue.push(entry.pid);
		}
	}
}

function collectDescendantTargets(
	rootPid: number,
	table: readonly ProcEntry[],
): { readonly pids: readonly number[]; readonly pgids: readonly number[] } {
	const queue = [rootPid];
	const pids = new Set<number>();
	const pgids = new Set<number>();
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		enqueueDirectChildren(next, table, pids, pgids, queue);
	}
	const ownPgid = table.find((entry) => entry.pid === process.pid)?.pgid;
	pgids.delete(0);
	pgids.delete(process.pid);
	if (ownPgid !== undefined) {
		pgids.delete(ownPgid);
	}
	return { pids: [...pids], pgids: [...pgids] };
}

function trySignalRaw(targetPid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(targetPid, signal);
	} catch {
		// Target process or group already exited.
	}
}

function killDetachedSubtreeSigkill(child: ChildProcess): void {
	const rootPid = child.pid;
	if (rootPid !== undefined && process.platform !== "win32") {
		const { pids, pgids } = collectDescendantTargets(rootPid, listPosixProcessTable());
		for (const pgid of pgids) {
			trySignalRaw(-pgid, "SIGKILL");
		}
		for (const pid of pids) {
			trySignalRaw(pid, "SIGKILL");
		}
	}
	killProcessTree(child, "SIGKILL", true);
}

function destroyChildStreams(child: ChildProcess): void {
	child.stdin?.destroy();
	child.stdout?.destroy();
	child.stderr?.destroy();
}

function decodeStrictUtf8(decoder: TextDecoder, state: McpClientState, chunk?: Buffer): string | undefined {
	try {
		return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		recordProtocolError(state, `invalid UTF-8 bytes on petrus-mcp stdout: ${detail}`);
		return undefined;
	}
}

function flushMcpStdoutEnd(decoder: TextDecoder, state: McpClientState): void {
	const tail = decodeStrictUtf8(decoder, state);
	if (tail !== undefined && tail !== "") {
		state.lineBuffer = dispatchMcpLines(state.lineBuffer + tail, state);
	}
	if (state.lineBuffer !== "") {
		recordProtocolError(
			state,
			`unterminated trailing stdout bytes from petrus-mcp: ${JSON.stringify(state.lineBuffer)}`,
		);
	}
}

function attachMcpStdoutListeners(state: McpClientState): void {
	const { stdout } = state.child;
	if (stdout === null) {
		return;
	}
	const decoder = new TextDecoder("utf-8", { fatal: true });
	stdout.on("data", (chunk: Buffer) => {
		const text = decodeStrictUtf8(decoder, state, chunk);
		if (text !== undefined) {
			state.lineBuffer = dispatchMcpLines(state.lineBuffer + text, state);
		}
	});
	stdout.once("end", () => {
		flushMcpStdoutEnd(decoder, state);
	});
}

function attachMcpChildStreams(state: McpClientState): void {
	attachMcpStdioListeners(state);
	attachMcpStdoutListeners(state);
	state.child.once("error", (error) => {
		recordProtocolError(state, `petrus-mcp process error: ${error.message}`);
	});
	state.child.once("exit", () => {
		rejectAllPending(state.pending, new Error(`petrus-mcp exited unexpectedly (stderr: ${state.stderrText})`));
	});
}

/** Spawns an MCP stdio JSON-RPC 2.0 server (`petrus-mcp.ts` or `petrus mcp`) against `socketPath`. */
export function startMcpStdioClient(
	target: McpSpawnTarget,
	socketPath: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): McpStdioClient {
	const child = spawnMcpProcess(target, socketPath, cwd, env);
	const state = createMcpClientState(child);
	attachMcpChildStreams(state);
	const request = (method: string, params?: unknown): Promise<unknown> => {
		const id = state.nextId;
		state.nextId += 1;
		return sendMcpRequest(state, id, method, params);
	};
	const notify = (method: string, params?: unknown): void => {
		sendMcpNotification(state, method, params);
	};
	return {
		request,
		notify,
		callTool: (name, args, schema) => callMcpTool(request, name, args, schema),
		callToolRaw: (name, args) => callMcpToolRaw(request, name, args),
		close: () => closeMcpChild(state),
	};
}

function canWriteStdin(state: McpClientState): boolean {
	const stdin = state.child.stdin;
	return !state.stdinBroken && stdin !== null && !stdin.destroyed && !stdin.writableEnded;
}

function sendMcpNotification(state: McpClientState, method: string, params: unknown): void {
	if (!canWriteStdin(state)) {
		recordProtocolError(state, `cannot send MCP notification ${method}: stdin closed`);
		return;
	}
	const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
	state.child.stdin?.write(`${JSON.stringify(payload)}\n`);
}

async function escalateMcpStop(state: McpClientState): Promise<McpCloseResult> {
	killProcessTree(state.child, "SIGTERM", true);
	const afterTerm = await raceTimeout(state.closePromise, 5_000);
	if (afterTerm !== undefined) {
		return {
			exitCode: afterTerm.code,
			eofTimedOut: true,
			forcedKill: false,
			protocolErrors: [...state.protocolErrors],
		};
	}
	killDetachedSubtreeSigkill(state.child);
	const afterKill = await raceTimeout(state.closePromise, 2_000);
	if (afterKill === undefined) {
		destroyChildStreams(state.child);
	}
	return { exitCode: null, eofTimedOut: true, forcedKill: true, protocolErrors: [...state.protocolErrors] };
}

async function closeMcpChild(state: McpClientState): Promise<McpCloseResult> {
	if (canWriteStdin(state)) {
		state.child.stdin?.end();
	}
	const closed = await raceTimeout(state.closePromise, 5_000);
	if (closed !== undefined) {
		return {
			exitCode: closed.code,
			eofTimedOut: false,
			forcedKill: false,
			protocolErrors: [...state.protocolErrors],
		};
	}
	return escalateMcpStop(state);
}

function recordProtocolError(state: McpClientState, message: string): void {
	state.protocolErrors.push(message);
	rejectAllPending(state.pending, new Error(message));
}

function dispatchMcpLines(buffer: string, state: McpClientState): string {
	const lines = buffer.split("\n");
	const remainder = lines.pop() ?? "";
	for (const line of lines) {
		if (line.trim() === "") {
			recordProtocolError(state, "unexpected blank stdout line from petrus-mcp");
		} else {
			resolveMcpLine(line, state);
		}
	}
	return remainder;
}

function resolveMcpLine(line: string, state: McpClientState): void {
	let parsed: ReturnType<typeof parseJson<typeof jsonRpcResponseSchema>>;
	try {
		parsed = parseJson(line, jsonRpcResponseSchema);
	} catch (error) {
		recordProtocolError(state, `malformed JSON-RPC line from petrus-mcp: ${String(error)} (${line})`);
		return;
	}
	deliverParsedRpcResponse(parsed, state);
}

function hasValidRpcOutcomeXor(parsed: Readonly<Record<string, unknown>>): boolean {
	return Object.hasOwn(parsed, "result") !== Object.hasOwn(parsed, "error");
}

function deliverParsedRpcResponse(
	parsed: {
		readonly id: number | string | null;
		readonly result?: unknown;
		readonly error?: { readonly code: number; readonly message: string };
	},
	state: McpClientState,
): void {
	if (typeof parsed.id !== "number") {
		recordProtocolError(state, `unexpected non-numeric JSON-RPC response id: ${JSON.stringify(parsed.id)}`);
		return;
	}
	if (!hasValidRpcOutcomeXor(parsed)) {
		recordProtocolError(state, `JSON-RPC response id=${String(parsed.id)} must have exactly one of result or error`);
		return;
	}
	const entry = state.pending.get(parsed.id);
	if (entry === undefined) {
		recordProtocolError(state, `unexpected or duplicate JSON-RPC response id: ${String(parsed.id)}`);
		return;
	}
	state.pending.delete(parsed.id);
	if (parsed.error !== undefined) {
		entry.reject(new Error(`JSON-RPC error ${String(parsed.error.code)}: ${parsed.error.message}`));
		return;
	}
	entry.resolve(parsed.result);
}

function rejectAllPending(pending: Map<number, PendingRpc>, error: Error): void {
	for (const entry of pending.values()) {
		entry.reject(error);
	}
	pending.clear();
}

function preflightMcpRequestError(state: McpClientState, method: string): Error | undefined {
	const prior = state.protocolErrors[0];
	if (prior !== undefined) {
		return new Error(prior);
	}
	if (!canWriteStdin(state)) {
		return new Error(`cannot send MCP request ${method}: stdin closed`);
	}
	return undefined;
}

function sendMcpRequest(state: McpClientState, id: number, method: string, params: unknown): Promise<unknown> {
	const preflightError = preflightMcpRequestError(state, method);
	if (preflightError !== undefined) {
		return Promise.reject(preflightError);
	}
	return new Promise((resolveReq, rejectReq) => {
		const timer = setTimeout(() => {
			state.pending.delete(id);
			rejectReq(new Error(`MCP request timed out: ${method} (id=${String(id)})`));
		}, 15_000);
		state.pending.set(id, {
			resolve: (value) => {
				clearTimeout(timer);
				resolveReq(value);
			},
			reject: (error) => {
				clearTimeout(timer);
				rejectReq(error);
			},
		});
		const payload = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
		state.child.stdin?.write(`${JSON.stringify(payload)}\n`);
	});
}

async function callMcpToolRaw(
	request: (method: string, params?: unknown) => Promise<unknown>,
	name: string,
	args: Readonly<Record<string, unknown>>,
): Promise<{ readonly isError: boolean; readonly text: string }> {
	const raw = await request("tools/call", { name, arguments: args });
	const checked = compile(mcpToolResultSchema).validate(raw);
	if (!checked.ok) {
		throw new Error(`unexpected MCP tools/call result for ${name}`);
	}
	return { isError: checked.value.isError === true, text: checked.value.content[0]?.text ?? "" };
}

async function callMcpTool<T>(
	request: (method: string, params?: unknown) => Promise<unknown>,
	name: string,
	args: Readonly<Record<string, unknown>>,
	schema: Schema<T>,
): Promise<T> {
	const result = await callMcpToolRaw(request, name, args);
	if (result.isError) {
		throw new Error(`MCP tool ${name} returned error: ${result.text}`);
	}
	return parseJson(result.text, schema);
}

function sleepMs(ms: number): Promise<void> {
	return new Promise<void>((resolveWait) => {
		setTimeout(resolveWait, ms);
	});
}

/** Polls `check` until it returns a defined value or `timeoutMs` expires. */
export async function pollUntil<T>(
	label: string,
	check: () => Promise<T | undefined>,
	timeoutMs = 15_000,
	intervalMs = 100,
): Promise<T> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const value = await check();
		if (value !== undefined) {
			return value;
		}
		await sleepMs(intervalMs);
	}
	throw new Error(`timed out waiting for: ${label}`);
}

/** Fetches `url` with an explicit timeout and validates its JSON body with `schema`. */
export async function fetchValidated<T>(url: string, schema: Schema<T>, timeoutMs = 10_000): Promise<T> {
	const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok) {
		throw new Error(`HTTP ${String(response.status)} from ${url}`);
	}
	const bodyText = await response.text();
	return parseJson(bodyText, schema);
}

/** Initializes a fresh local Git repository with an initial baseline commit under an isolated env. */
export function initTempGitRepo(repoDir: string, env: NodeJS.ProcessEnv): string {
	mkdirSync(repoDir, { recursive: true });
	git(repoDir, ["init", "-q"], env);
	git(repoDir, ["config", "user.email", "e2e@petrus.local"], env);
	git(repoDir, ["config", "user.name", "Petrus E2E"], env);
	return commitTempFiles(repoDir, { "README.md": "baseline\n" }, "baseline commit", env);
}

/** Writes `files`, stages them, commits with `message`, and returns the 40-char `HEAD` SHA. */
export function commitTempFiles(
	repoDir: string,
	files: Readonly<Record<string, string>>,
	message: string,
	env: NodeJS.ProcessEnv,
): string {
	for (const [relPath, content] of Object.entries(files)) {
		writeFileSync(join(repoDir, relPath), content, "utf8");
	}
	git(repoDir, ["add", "."], env);
	git(repoDir, ["commit", "-q", "-m", message], env);
	return git(repoDir, ["rev-parse", "HEAD"], env).trim();
}

function git(repoDir: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
	const res = runExec("git", args, { cwd: repoDir, env });
	if (res.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed (exit ${String(res.exitCode)}): ${res.stderr}`);
	}
	return res.stdout;
}

/** Creates an executable temp `agentapi` shim that logs invocations and returns deterministic conversation IDs. */
export function createFakeAgentApiExe(dir: string): { readonly exePath: string; readonly logPath: string } {
	const logPath = join(dir, "agentapi-calls.jsonl");
	const counterPath = join(dir, "agentapi-counter.txt");
	const scriptPath = join(dir, "fake-agentapi.mjs");
	const exePath = join(dir, "fake-agentapi.sh");
	const scriptBody = [
		'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
		`const logPath = ${JSON.stringify(logPath)};`,
		`const counterPath = ${JSON.stringify(counterPath)};`,
		"const args = process.argv.slice(2);",
		"const prev = existsSync(counterPath) ? Number(readFileSync(counterPath, 'utf8').trim()) : 0;",
		"const next = prev + 1;",
		"writeFileSync(counterPath, String(next), 'utf8');",
		"const conversationId = `e2e-conv-${String(next)}`;",
		"appendFileSync(logPath, JSON.stringify({ conversationId, args }) + '\\n', 'utf8');",
		"process.stdout.write(JSON.stringify({ conversationId }) + '\\n');",
		"",
	].join("\n");
	writeFileSync(scriptPath, scriptBody, "utf8");
	writeFileSync(exePath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
	chmodSync(exePath, 0o755);
	return { exePath, logPath };
}

/** Thin wrapper around the repo's `agent-browser` headless Chromium CLI. */
export type BrowserSession = {
	readonly run: (...args: string[]) => string;
	readonly close: () => void;
};

/** Creates a dedicated `agent-browser` session that fails on non-zero commands or failed close. */
export function createBrowserSession(sessionName: string, env: NodeJS.ProcessEnv): BrowserSession {
	let opened = false;
	const run = (...args: string[]): string => {
		if (args[0] === "open") {
			opened = true;
		}
		const res = runExec("agent-browser", ["--session", sessionName, ...args], { env, timeoutMs: 30_000 });
		if (res.exitCode !== 0) {
			throw new Error(`agent-browser ${args.join(" ")} failed (exit ${String(res.exitCode)}): ${res.stderr}`);
		}
		return res.stdout;
	};
	return {
		run,
		close: () => {
			if (!opened) {
				return;
			}
			opened = false;
			const res = runExec("agent-browser", ["--session", sessionName, "close"], { env, timeoutMs: 15_000 });
			if (res.exitCode !== 0) {
				throw new Error(`agent-browser close failed (exit ${String(res.exitCode)}): ${res.stderr}`);
			}
		},
	};
}
