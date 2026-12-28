/**
 * Permanent, single-command reproducible E2E verification harness for Petrus TS.
 * Exercises all 6 real entry points using only temp directories, sanitized child envs, and real child processes:
 *   EP1: pnpm net-check (all closed .pnet nets) and pnpm net-play (all .play scenarios)
 *   EP2: real `petrus` CLI + `petrus daemon` + Unix socket IPC against live SQLite
 *   EP3: real `petrus-sidecar.ts` + real local Git repo + real CI script + real SIGKILL recovery
 *        (agentapi dispatch boundary is simulated with a temp executable shim via ANTIGRAVITY_AGENTAPI_EXE)
 *   EP4: real stdio JSON-RPC 2.0 `petrus-mcp.ts` (full initialize + notifications/initialized + all 6 tools + error path)
 *   EP5: real `petrus-stop-hook.ts` binary (continue, 2nd-stop alert monotonicity, stale socket + missing socket fail-open)
 *   EP6: real headless Chromium driving the live Control Panel UI (inbox update without manual reload, Live Canvas, Publish report + exact op marker)
 *        + single-frame SQLite playback in Chromium and real `petrus-antigravity` install & doctor
 *
 * Usage:
 *   pnpm verify:e2e [--screenshots <dir>] [--keep-temp]
 *   pnpm verify:e2e --cold-frame [--screenshots <dir>] [--keep-temp]  # formal CLI and cold playback only
 */
import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, lit, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { gitCursorKey, scopedCursorKey, sensorIntegrationScope } from "../packages/host/src/index.ts";
import { readCommitShaFromSqlite, readSqliteConversationDocs } from "../examples/pr-readiness/src/commit-lookup.ts";
import { coldRecording } from "./e2e-cold-frame.ts";
import { verifyColdViewer } from "./e2e-cold-viewer.ts";
import type { BrowserSession, ManagedProcess, McpSpawnTarget, McpStdioClient } from "./e2e-helpers.ts";
import {
	buildSanitizedBrowserEnv,
	buildSanitizedEnv,
	commitTempFiles,
	createBrowserSession,
	createFakeAgentApiExe,
	fetchValidated,
	initTempGitRepo,
	pollUntil,
	runExec,
	spawnJsonProcess,
	startMcpStdioClient,
} from "./e2e-helpers.ts";
import { parseJson } from "./json.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PETRUS_BIN = join(REPO_ROOT, "packages", "host", "bin", "petrus.ts");
const SIDECAR_BIN = join(REPO_ROOT, "packages", "antigravity", "bin", "petrus-sidecar.ts");
const MCP_BIN = join(REPO_ROOT, "packages", "antigravity", "bin", "petrus-mcp.ts");
const STOP_HOOK_BIN = join(REPO_ROOT, "packages", "antigravity", "bin", "petrus-stop-hook.ts");
const PLUGIN_CLI_BIN = join(REPO_ROOT, "packages", "antigravity", "bin", "petrus-antigravity.ts");

const CLOSED_NETS: readonly string[] = [
	"examples/classics/nets/mutual-exclusion.pnet",
	"examples/classics/nets/order.pnet",
	"examples/classics/nets/order-handlers.pnet",
	"examples/classics/nets/watchdog.pnet",
	"examples/pr-readiness/nets/review.pnet",
	"examples/pr-readiness/nets/ci-fix.pnet",
	"examples/pr-readiness/nets/human-gate.pnet",
	"examples/pr-readiness/nets/readiness.pnet",
];

const PLAY_FILES: readonly string[] = [
	"examples/classics/nets/mutual-exclusion.play",
	"examples/classics/nets/order.play",
	"examples/classics/nets/order-handlers.play",
	"examples/classics/nets/watchdog.play",
	"examples/pr-readiness/plays/review.play",
	"examples/pr-readiness/plays/review-selection-first.play",
	"examples/pr-readiness/plays/ci-fix.play",
	"examples/pr-readiness/plays/ci-fix-exhausted.play",
	"examples/pr-readiness/plays/human-gate.play",
	"examples/pr-readiness/plays/integration.play",
];

const EXPECTED_PLUGIN_FILES: readonly string[] = [
	"plugin.json",
	"sidecars/petrus/sidecar.json",
	"mcp_config.json",
	"hooks.json",
	"skills/petrus-architect/SKILL.md",
	"agents/pr-reviewer.md",
	"agents/ci-fixer.md",
];

const EXPECTED_DOCTOR_CHECKS: readonly string[] = [
	"agent ci-fixer.md",
	"agent pr-reviewer.md",
	"hooks",
	"mcp",
	"plugin",
	"project",
	"running",
	"sidecar",
	"ui",
];

const GATE_PNET = `net e2e_gate

colour Item = "ord-1" | "ord-2"

place (pending): Item
place (published): Item
place (held): Item

handler [arrive]
  variant ok(x: Item): -x-> (pending)

(pending) -x-> [approve]
handler [approve]
  variant publish: -x-> (published)
  variant hold: -x-> (held)
`;

const GATE_MANIFEST = `workflowId = "e2e-gate"
net = "./gate.pnet"

[bindings.approve]
driver = "human"
[bindings.approve.config]
prompt = "Approve {{x}}?"
`;

const DELIVER_PNET = `net e2e_deliver

colour Item = "tok-1"

place (inp): Item
place (out): Item

handler [arrive]
  variant ok(x: Item): -x-> (inp)

(inp) -x-> [finish] -x-> (out)
`;

const daemonReadySchema = obj({ status: str(), dbPath: str(), socketPath: str() }, { open: true });
const sidecarReadySchema = obj({ controlPanel: str(), socket: str(), mode: str() }, { open: true });
const doctorDaemonSchema = obj(
	{ ok: bool(), dbExists: bool(), socketExists: bool(), daemon: obj({ reachable: bool() }, { open: true }) },
	{ open: true },
);
const deployStartSchema = obj(
	{
		deployed: obj({ workflowId: str(), versionId: str(), created: bool() }, { open: true }),
		started: obj({ instanceId: int(), workflowId: str() }, { open: true }),
	},
	{ open: true },
);
const pendingOpSchema = obj(
	{ operationId: str(), instanceId: int(), transition: str(), kind: str(), conversationId: opt(str()) },
	{ open: true },
);
const snapshotSchema = obj(
	{
		instanceId: int(),
		pendingOps: arr(pendingOpSchema),
		state: obj({ marking: map(arr(unknown())) }, { open: true }),
	},
	{ open: true },
);
const inboxEnvelopeSchema = obj(
	{
		ok: bool(),
		value: obj(
			{ pendingOps: arr(pendingOpSchema), faultedOps: arr(unknown()), pausedBudgets: arr(unknown()) },
			{ open: true },
		),
	},
	{ open: true },
);
const alertsEnvelopeSchema = obj(
	{
		ok: bool(),
		value: arr(obj({ at: int(), conversationId: str(), operationIds: arr(str()), reason: str() }, { open: true })),
	},
	{ open: true },
);
const decideResultSchema = obj({ accepted: bool(), status: str() }, { open: true });
const mcpInitSchema = obj({ protocolVersion: str(), serverInfo: obj({ name: str() }, { open: true }) }, { open: true });
const mcpToolsListSchema = obj({ tools: arr(obj({ name: str() }, { open: true })) }, { open: true });
const mcpPassedSchema = obj({ passed: bool() }, { open: true });
const mcpStatusSchema = obj(
	{
		instances: arr(obj({ instanceId: int(), workflowId: str() }, { open: true })),
		inbox: obj({ pendingOps: arr(pendingOpSchema) }, { open: true }),
	},
	{ open: true },
);
const stopHookOutputSchema = obj({ decision: opt(str()), reason: opt(str()) }, { open: true });
const pluginInstallSchema = obj({ installed: str(), files: arr(str()) }, { open: true });
const sidecarConfigFileSchema = obj(
	{ env: obj({ PETRUS_SOCKET: str(), PETRUS_ALERTS: str() }, { open: true }) },
	{ open: true },
);
const pluginDoctorSchema = obj(
	{ ok: bool(), checks: arr(obj({ name: str(), status: str(), detail: str() }, { open: true })) },
	{ open: true },
);
const browserErrorsSchema = obj(
	{ success: lit(true), data: obj({ errors: arr(unknown()) }, { open: true }) },
	{ open: true },
);
const browserConsoleSchema = obj(
	{
		success: lit(true),
		data: obj({ messages: arr(obj({ type: str(), text: str() }, { open: true })) }, { open: true }),
	},
	{ open: true },
);
const browserEvalCountSchema = obj(
	{
		success: lit(true),
		data: obj(
			{ result: obj({ nodes: int(), edges: int(), badges: int(), leaked: int() }, { open: true }) },
			{ open: true },
		),
	},
	{ open: true },
);
const sensorCursorsValidator = compile(obj({ cursors: map(unknown()) }, { open: true }));
const gitCursorValidator = compile(obj({ lastSha: str(), seq: int() }, { open: true }));
const shellArtifactValidator = compile(
	obj(
		{
			id: str(),
			kind: str(),
			content: str(),
			metadata: opt(obj({ exitCode: opt(int()) }, { open: true })),
		},
		{ open: true },
	),
);

type CliOptions = {
	readonly screenshotDir: string | undefined;
	readonly keepTemp: boolean;
	readonly coldFrameOnly: boolean;
};

type SidecarRuntime = {
	readonly fakeHome: string;
	readonly baseEnv: NodeJS.ProcessEnv;
	readonly dbPath: string;
	readonly socketPath: string;
	readonly alertsPath: string;
	readonly repoDir: string;
	readonly baselineSha: string;
	readonly reportPath: string;
	readonly manifestPath: string;
	readonly agentApiExe: string;
	readonly agentApiLog: string;
	process: ManagedProcess | undefined;
	panelUrl: string;
};

type PendingOpIdentity = {
	readonly operationId: string;
	readonly transition: string;
	readonly conversationId: string | undefined;
};

function requireDirectoryArg(value: string | undefined): string {
	if (value === undefined || value === "" || value.startsWith("--")) {
		throw new Error("flag --screenshots requires a directory path");
	}
	return resolve(value);
}

function parseScreenshotFlag(argv: readonly string[]): string | undefined {
	const dirIndex = argv.indexOf("--screenshots");
	if (dirIndex !== -1) {
		return requireDirectoryArg(argv[dirIndex + 1]);
	}
	const envDir = process.env.PETRUS_E2E_SCREENSHOT_DIR;
	return envDir ? resolve(envDir) : undefined;
}

function parseOptions(argv: readonly string[]): CliOptions {
	return {
		screenshotDir: parseScreenshotFlag(argv),
		keepTemp: argv.includes("--keep-temp"),
		coldFrameOnly: argv.includes("--cold-frame"),
	};
}

function logStep(tag: string, message: string): void {
	process.stdout.write(`[${tag}] ${message}\n`);
}

function assertOkExec(
	label: string,
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd = REPO_ROOT,
): string {
	const result = runExec(command, args, { cwd, env });
	assert.equal(
		result.exitCode,
		0,
		`${label} failed (exit=${String(result.exitCode)}, signal=${String(result.signal)}, error=${String(result.errorCode)}):\n${result.stderr}\n${result.stdout}`,
	);
	return result.stdout;
}

/** EP1: Run real pnpm net-check across all closed nets and pnpm net-play across all plays. */
function verifyEp1FormalCli(baseEnv: NodeJS.ProcessEnv): void {
	const checkOut = assertOkExec("EP1 net-check", "pnpm", ["net-check", ...CLOSED_NETS], baseEnv);
	for (const netFile of CLOSED_NETS) {
		assert.ok(
			checkOut.includes(`${netFile}: passed (errors: 0, warnings: 0,`),
			`net-check missing pass for ${netFile}`,
		);
	}
	assert.ok(checkOut.includes("note[PA301]"), "expected PA301 note");
	assert.ok(checkOut.includes("note[PA304]"), "expected PA304 note");
	logStep("EP1", `net-check PASS (${String(CLOSED_NETS.length)} nets, 0 errors, 0 warnings)`);

	const playOut = assertOkExec("EP1 net-play", "pnpm", ["net-play", ...PLAY_FILES], baseEnv);
	for (const playFile of PLAY_FILES) {
		assert.ok(playOut.includes(`${playFile}: passed (`), `net-play missing pass for ${playFile}`);
	}
	logStep("EP1", `net-play PASS (${String(PLAY_FILES.length)} plays, exit 0)`);
}

/** EP2: Spawn real `petrus daemon` and drive deploy/ps/emit/inspect/decide/doctor over Unix socket IPC. */
async function verifyEp2PetrusCliDaemon(tmpRoot: string, baseEnv: NodeJS.ProcessEnv): Promise<void> {
	const dir = join(tmpRoot, "ep2");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "gate.pnet"), GATE_PNET, "utf8");
	writeFileSync(join(dir, "workflow.toml"), GATE_MANIFEST, "utf8");
	const dbPath = join(dir, "daemon.sqlite");
	const socketPath = join(dir, "daemon.sock");

	const daemon = await spawnJsonProcess(
		[PETRUS_BIN, "daemon", "--db", dbPath, "--socket", socketPath, "--port", "0"],
		{
			cwd: dir,
			env: baseEnv,
		},
	);
	try {
		const ready = compile(daemonReadySchema).validate(daemon.readyJson);
		assert.ok(ready.ok && ready.value.status === "running" && ready.value.socketPath === socketPath);
		const instanceId = await exerciseEp2Commands(dir, dbPath, socketPath, baseEnv);
		logStep(
			"EP2",
			`petrus CLI + daemon PASS (pid=${String(daemon.pid)}, instance=${instanceId}, published=["ord-1"])`,
		);
	} finally {
		const stopped = await daemon.stopGraceful();
		assert.equal(stopped.forcedKill, false, "EP2 daemon required SIGKILL instead of clean SIGTERM shutdown");
		assert.equal(stopped.exitCode, 0, `EP2 daemon exited non-zero: ${String(stopped.exitCode)}`);
	}
}

async function exerciseEp2Commands(
	dir: string,
	dbPath: string,
	socketPath: string,
	env: NodeJS.ProcessEnv,
): Promise<string> {
	const doctor = parseJson(
		assertOkExec(
			"EP2 doctor",
			process.execPath,
			[PETRUS_BIN, "doctor", "--db", dbPath, "--socket", socketPath],
			env,
			dir,
		),
		doctorDaemonSchema,
	);
	assert.equal(doctor.ok && doctor.daemon.reachable && doctor.dbExists && doctor.socketExists, true);

	const deployed = parseJson(
		assertOkExec(
			"EP2 deploy --start",
			process.execPath,
			[PETRUS_BIN, "deploy", "workflow.toml", "--start", "--socket", socketPath],
			env,
			dir,
		),
		deployStartSchema,
	);
	assert.equal(deployed.deployed.workflowId, "e2e-gate");
	assert.equal(deployed.deployed.created, true);
	const instanceId = String(deployed.started.instanceId);

	const psList = parseJson(
		assertOkExec("EP2 ps", process.execPath, [PETRUS_BIN, "ps", "--socket", socketPath], env, dir),
		arr(obj({ instanceId: int() }, { open: true })),
	);
	assert.equal(psList.length, 1);
	assert.equal(psList[0]?.instanceId, deployed.started.instanceId);

	assertOkExec(
		"EP2 emit",
		process.execPath,
		[
			PETRUS_BIN,
			"emit",
			instanceId,
			"--source",
			"arrive",
			"--value",
			'"ord-1"',
			"--request-id",
			"e2e-cli-1",
			"--socket",
			socketPath,
		],
		env,
		dir,
	);
	const pendingOp = await pollUntil("EP2 pending approve op", () => {
		const snap = parseJson(
			assertOkExec(
				"EP2 inspect",
				process.execPath,
				[PETRUS_BIN, "inspect", instanceId, "--socket", socketPath],
				env,
				dir,
			),
			snapshotSchema,
		);
		return Promise.resolve(snap.pendingOps.find((op) => op.transition === "approve"));
	});
	const decided = parseJson(
		assertOkExec(
			"EP2 decide",
			process.execPath,
			[
				PETRUS_BIN,
				"decide",
				instanceId,
				pendingOp.operationId,
				"--variant",
				"publish",
				"--note",
				"CLI verified",
				"--socket",
				socketPath,
			],
			env,
			dir,
		),
		decideResultSchema,
	);
	assert.deepEqual(decided, { accepted: true, status: "delivered" });
	await pollUntil("EP2 published marking", () => {
		const snap = parseJson(
			assertOkExec(
				"EP2 inspect final",
				process.execPath,
				[PETRUS_BIN, "inspect", instanceId, "--socket", socketPath],
				env,
				dir,
			),
			snapshotSchema,
		);
		return Promise.resolve(snap.state.marking.published?.includes("ord-1") === true ? snap : undefined);
	});
	return instanceId;
}

function buildSidecarEnv(rt: SidecarRuntime): NodeJS.ProcessEnv {
	return buildSanitizedEnv(rt.fakeHome, {
		PETRUS_REPO_PATH: rt.repoDir,
		PETRUS_REPORT_PATH: rt.reportPath,
		PETRUS_CI_CMD: `${process.execPath} check.mjs`,
		PETRUS_ALERTS: rt.alertsPath,
		ANTIGRAVITY_AGENTAPI_EXE: rt.agentApiExe,
		ANTIGRAVITY_PROJECT_ID: "e2e-project",
	});
}

function prepareSidecarRuntime(tmpRoot: string, fakeHome: string, baseEnv: NodeJS.ProcessEnv): SidecarRuntime {
	const dir = join(tmpRoot, "sidecar");
	mkdirSync(dir, { recursive: true });
	const repoDir = join(tmpRoot, "git-repo");
	const baselineSha = initTempGitRepo(repoDir, baseEnv);
	const fakeAgent = createFakeAgentApiExe(dir);
	const sourceManifest = readFileSync(join(REPO_ROOT, "examples", "pr-readiness", "workflow.toml"), "utf8");
	const workflowNetAbs = join(REPO_ROOT, "examples", "pr-readiness", "nets", "workflow.pnet");
	const manifestText = sourceManifest
		.replace('net = "./nets/workflow.pnet"', `net = ${JSON.stringify(workflowNetAbs)}`)
		.replace('repoPath = "."', `repoPath = ${JSON.stringify(repoDir)}`)
		.replace("pollIntervalMs = 2000", "pollIntervalMs = 150");
	const manifestPath = join(dir, "pr-readiness-e2e.toml");
	writeFileSync(manifestPath, manifestText, "utf8");
	return {
		fakeHome,
		baseEnv,
		dbPath: join(dir, "petrus.sqlite"),
		socketPath: join(dir, "petrus.sock"),
		alertsPath: join(dir, "stop-alerts.jsonl"),
		repoDir,
		baselineSha,
		reportPath: join(tmpRoot, "readiness-report.md"),
		manifestPath,
		agentApiExe: fakeAgent.exePath,
		agentApiLog: fakeAgent.logPath,
		process: undefined,
		panelUrl: "",
	};
}

async function startSidecar(rt: SidecarRuntime): Promise<{ readonly pid: number; readonly panelUrl: string }> {
	const proc = await spawnJsonProcess(
		[SIDECAR_BIN, "--data-dir", join(rt.dbPath, ".."), "--db", rt.dbPath, "--socket", rt.socketPath, "--port", "0"],
		{ cwd: REPO_ROOT, env: buildSidecarEnv(rt), timeoutMs: 25_000 },
	);
	rt.process = proc;
	const ready = compile(sidecarReadySchema).validate(proc.readyJson);
	assert.ok(ready.ok, `invalid sidecar startup payload: ${JSON.stringify(proc.readyJson)}`);
	assert.equal(ready.value.socket, rt.socketPath, "sidecar socket mismatch");
	assert.equal(ready.value.mode, "agentapi", "expected agentapi dispatch mode with simulated shim");
	rt.panelUrl = ready.value.controlPanel;
	return { pid: proc.pid, panelUrl: ready.value.controlPanel };
}

async function openInitializedMcp(
	rt: SidecarRuntime,
	target: McpSpawnTarget = MCP_BIN,
	env: NodeJS.ProcessEnv = rt.baseEnv,
): Promise<McpStdioClient> {
	const mcp = startMcpStdioClient(target, rt.socketPath, REPO_ROOT, env);
	try {
		const init = compile(mcpInitSchema).validate(
			await mcp.request("initialize", {
				protocolVersion: "2025-06-18",
				clientInfo: { name: "petrus-e2e", version: "1.0.0" },
				capabilities: {},
			}),
		);
		assert.ok(init.ok && init.value.serverInfo.name === "petrus");
		mcp.notify("notifications/initialized");
		return mcp;
	} catch (error) {
		await mcp.close().catch(() => undefined);
		throw error;
	}
}

async function closeMcpStrict(mcp: McpStdioClient): Promise<void> {
	const stopped = await mcp.close();
	assert.deepEqual(
		stopped.protocolErrors,
		[],
		`petrus-mcp emitted protocol/stdout violations: ${JSON.stringify(stopped.protocolErrors)}`,
	);
	assert.equal(stopped.eofTimedOut, false, "petrus-mcp did not exit cleanly on stdin EOF");
	assert.equal(stopped.forcedKill, false, "petrus-mcp required SIGKILL on shutdown");
	assert.equal(stopped.exitCode, 0, `petrus-mcp exited non-zero: ${String(stopped.exitCode)}`);
}

async function fetchInbox(panelUrl: string): Promise<Static<typeof inboxEnvelopeSchema>["value"]> {
	const res = await fetchValidated(`${panelUrl}api/inbox`, inboxEnvelopeSchema);
	assert.equal(res.ok, true);
	return res.value;
}

async function fetchSnapshot(panelUrl: string, instanceId: number): Promise<Static<typeof snapshotSchema>> {
	const envelope = await fetchValidated(
		`${panelUrl}api/instances/${String(instanceId)}`,
		obj({ ok: bool(), value: snapshotSchema }, { open: true }),
	);
	assert.equal(envelope.ok, true);
	return envelope.value;
}

async function fetchAlerts(panelUrl: string): Promise<Static<typeof alertsEnvelopeSchema>["value"]> {
	const res = await fetchValidated(`${panelUrl}api/alerts`, alertsEnvelopeSchema);
	assert.equal(res.ok, true);
	return res.value;
}

function readSensorCursors(dbPath: string, instanceId: number): Readonly<Record<string, unknown>> | undefined {
	const docs = readSqliteConversationDocs(dbPath, instanceId, "petrus.host.sensor-cursors");
	const checked = sensorCursorsValidator.validate(docs[0]);
	return checked.ok ? checked.value.cursors : undefined;
}

function hasBaselineCursor(rt: SidecarRuntime, instanceId: number): boolean {
	const scope = sensorIntegrationScope("git.local", "local-git");
	const key = scopedCursorKey(scope, gitCursorKey(basename(rt.repoDir), "HEAD", "local-git"));
	const parsed = gitCursorValidator.validate(readSensorCursors(rt.dbPath, instanceId)?.[key]);
	return parsed.ok && parsed.value.seq === 0 && parsed.value.lastSha === rt.baselineSha;
}

type ShellArtifact = { readonly id: string; readonly content: string; readonly exitCode: number | undefined };

function readShellArtifacts(dbPath: string, instanceId: number): readonly ShellArtifact[] {
	const docs = readSqliteConversationDocs(dbPath, instanceId, "petrus.artifact");
	const result: ShellArtifact[] = [];
	for (const doc of docs) {
		const checked = shellArtifactValidator.validate(doc);
		if (checked.ok && checked.value.kind === "shell-output") {
			result.push({
				id: checked.value.id,
				content: checked.value.content,
				exitCode: checked.value.metadata?.exitCode,
			});
		}
	}
	return result;
}

const agentApiCallSchema = obj({ conversationId: str(), args: arr(str()) }, { open: true });

function readAgentApiCalls(logPath: string): readonly Static<typeof agentApiCallSchema>[] {
	if (!existsSync(logPath)) {
		return [];
	}
	return readFileSync(logPath, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => parseJson(line, agentApiCallSchema));
}

function readAgentApiDispatchCount(logPath: string): number {
	return readAgentApiCalls(logPath).length;
}

function countDispatchesForOp(logPath: string, operationId: string): number {
	const marker = `[petrus:op:${operationId}]`;
	return readAgentApiCalls(logPath).filter((call) => call.args.some((arg) => arg.includes(marker))).length;
}

function pendingOpIdentities(ops: readonly Static<typeof pendingOpSchema>[]): readonly PendingOpIdentity[] {
	return [...ops]
		.map((op) => ({ operationId: op.operationId, transition: op.transition, conversationId: op.conversationId }))
		.sort((left, right) => left.operationId.localeCompare(right.operationId));
}

/** Verify MCP initialize, notifications/initialized, tools/list, all 6 tools (including deliver & error path), and deploy. */
async function verifyMcpAllToolsAndDeploy(rt: SidecarRuntime): Promise<number> {
	const mcp = await openInitializedMcp(rt);
	try {
		const listed = compile(mcpToolsListSchema).validate(await mcp.request("tools/list", {}));
		assert.ok(listed.ok);
		const names = listed.value.tools.map((tool) => tool.name);
		for (const expected of [
			"petrus_check",
			"petrus_play",
			"petrus_deploy",
			"petrus_deliver",
			"petrus_settle",
			"petrus_status",
		]) {
			assert.ok(names.includes(expected), `missing MCP tool ${expected}`);
		}

		const checkRes = await mcp.callTool(
			"petrus_check",
			{ netFile: "examples/pr-readiness/nets/readiness.pnet" },
			mcpPassedSchema,
		);
		assert.equal(checkRes.passed, true);
		const playRes = await mcp.callTool(
			"petrus_play",
			{
				netFile: "examples/pr-readiness/nets/readiness.pnet",
				playFile: "examples/pr-readiness/plays/integration.play",
			},
			mcpPassedSchema,
		);
		assert.equal(playRes.passed, true);

		// Exercise petrus_deliver + error path on an isolated helper workflow, then archive it so EP6 sees 1 live instance.
		await verifyMcpDeliverAndErrorPath(rt, mcp);

		const deployed = await mcp.callTool(
			"petrus_deploy",
			{ manifestFile: rt.manifestPath, start: true },
			deployStartSchema,
		);
		assert.equal(deployed.deployed.workflowId, "pr-readiness");
		const status = await mcp.callTool("petrus_status", {}, mcpStatusSchema);
		assert.ok(status.instances.length >= 1);
		logStep(
			"EP4",
			`MCP initialize/tools/list/check/play/deliver/error/deploy/status PASS (instanceId=${String(deployed.started.instanceId)})`,
		);
		return deployed.started.instanceId;
	} finally {
		await closeMcpStrict(mcp);
	}
}

async function verifyMcpDeliverAndErrorPath(rt: SidecarRuntime, mcp: McpStdioClient): Promise<void> {
	const helper = await mcp.callTool(
		"petrus_deploy",
		{ workflowId: "e2e-deliver-probe", pnetSource: DELIVER_PNET, start: true },
		deployStartSchema,
	);
	const helperId = helper.started.instanceId;
	await mcp.callTool(
		"petrus_deliver",
		{
			instanceId: helperId,
			deliveryKey: "e2e-mcp-1",
			events: [{ transition: "arrive", result: { variant: "ok", value: "tok-1" } }],
		},
		unknown(),
	);
	await pollUntil("MCP deliver marking transition", async () => {
		const snap = await mcp.callTool("petrus_status", { instanceId: helperId }, snapshotSchema);
		return snap.state.marking.out?.includes("tok-1") === true ? snap : undefined;
	});
	const invalidCall = await mcp.callToolRaw("petrus_deliver", { instanceId: helperId, deliveryKey: "", events: [] });
	assert.equal(invalidCall.isError, true, "expected MCP tool error (isError: true) on invalid arguments");

	const archiveRes = await fetch(`${rt.panelUrl}api/rpc/archive`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ instanceId: String(helperId) }),
		signal: AbortSignal.timeout(10_000),
	});
	assert.equal(archiveRes.status, 200, "failed to archive helper deliver probe instance");
}

/** Commit 1 failing CI -> SIGKILL recovery -> Commit 2 green CI -> settle fix & review#1 -> return review#2 for the control panel. */
async function runGitCiCrashRecoveryToReview2(
	rt: SidecarRuntime,
	instanceId: number,
): Promise<{ readonly sha1: string; readonly sha2: string; readonly review2OpId: string }> {
	// Wait for git.local to persist baseline SHA before Commit 1 so Commit 1 is never absorbed as baseline seq 0.
	await pollUntil("git.local baseline cursor persisted", () =>
		Promise.resolve(hasBaselineCursor(rt, instanceId) ? true : undefined),
	);

	const sha1 = commitTempFiles(
		rt.repoDir,
		{ "check.mjs": 'process.stderr.write("e2e-commit-1-fail\\n"); process.exit(1);\n' },
		"Commit 1: failing test",
		rt.baseEnv,
	);
	const beforeCrash = await pollUntil("Commit 1 CI fail artifact + dispatched ops", async () => {
		const inbox = await fetchInbox(rt.panelUrl);
		const snap = await fetchSnapshot(rt.panelUrl, instanceId);
		const review = inbox.pendingOps.find(
			(op) => op.transition === "review.review" && op.conversationId !== undefined,
		);
		const fix = inbox.pendingOps.find(
			(op) => op.transition === "ci.diagnose_and_fix" && op.conversationId !== undefined,
		);
		const failArtifact = readShellArtifacts(rt.dbPath, instanceId).find(
			(a) => a.id.startsWith("shell:ci.run_ci/") && a.exitCode === 1 && a.content.includes("e2e-commit-1-fail"),
		);
		const dispatches = readAgentApiDispatchCount(rt.agentApiLog);
		return review !== undefined && fix !== undefined && failArtifact !== undefined && dispatches === 2
			? { review, fix, snap, inbox, failArtifact }
			: undefined;
	});
	assert.equal(readCommitShaFromSqlite(rt.dbPath, instanceId, 1), sha1);
	assert.deepEqual(beforeCrash.snap.state.marking["review.current"], [1]);
	logStep(
		"EP3",
		`Commit 1 (${sha1.slice(0, 7)}) verified: CI artifact exit=1 ('e2e-commit-1-fail'), 2 simulated agentapi dispatches`,
	);

	const preCrashMarking = beforeCrash.snap.state.marking;
	const preCrashOps = pendingOpIdentities(beforeCrash.inbox.pendingOps);
	const oldPid = rt.process?.pid;
	assert.equal(await rt.process?.killSigkill(), "SIGKILL");
	rt.process = undefined;
	const restarted = await startSidecar(rt);
	assert.notEqual(restarted.pid, oldPid);

	const afterCrashInbox = await fetchInbox(rt.panelUrl);
	const afterCrashSnap = await fetchSnapshot(rt.panelUrl, instanceId);
	assert.equal(afterCrashInbox.faultedOps.length, 0, "expected zero faulted/missing_task ops after SIGKILL");
	assert.deepEqual(afterCrashSnap.state.marking, preCrashMarking, "full marking mismatch after SIGKILL recovery");
	assert.deepEqual(pendingOpIdentities(afterCrashInbox.pendingOps), preCrashOps, "pending ops mismatch after SIGKILL");
	assert.equal(
		readAgentApiDispatchCount(rt.agentApiLog),
		2,
		"duplicate agentapi dispatch occurred during SIGKILL recovery",
	);
	logStep(
		"EP3",
		`SIGKILL recovery PASS (killed pid=${String(oldPid)}, restarted pid=${String(restarted.pid)}, full marking+ops exact match, 0 dup dispatches)`,
	);

	const sha2 = commitTempFiles(
		rt.repoDir,
		{ "check.mjs": 'process.stdout.write("e2e-commit-2-pass\\n"); process.exit(0);\n' },
		"Commit 2: passing fix",
		rt.baseEnv,
	);
	await pollUntil("Commit 2 green CI artifact + marking", async () => {
		const snap = await fetchSnapshot(rt.panelUrl, instanceId);
		const passArtifact = readShellArtifacts(rt.dbPath, instanceId).find(
			(a) => a.id.startsWith("shell:ci.run_ci/") && a.exitCode === 0 && a.content.includes("e2e-commit-2-pass"),
		);
		return snap.state.marking["ci.ci_green"]?.includes(2) === true && passArtifact !== undefined
			? passArtifact
			: undefined;
	});
	assert.equal(readCommitShaFromSqlite(rt.dbPath, instanceId, 2), sha2);

	const review2 = await settleFixAndReview1ViaMcp(
		rt,
		instanceId,
		beforeCrash.fix.operationId,
		beforeCrash.review.operationId,
	);
	assert.equal(
		countDispatchesForOp(rt.agentApiLog, beforeCrash.review.operationId),
		1,
		"pre-crash review operation was re-dispatched after SIGKILL recovery",
	);
	assert.equal(
		countDispatchesForOp(rt.agentApiLog, beforeCrash.fix.operationId),
		1,
		"pre-crash fix operation was re-dispatched after SIGKILL recovery",
	);
	logStep(
		"EP3",
		`Commit 2 (${sha2.slice(0, 7)}) verified: CI artifact exit=0 ('e2e-commit-2-pass'), ci.fix_budget=[0], 0 delayed dup dispatches, review#2 pending (${review2})`,
	);
	return { sha1, sha2, review2OpId: review2 };
}

async function settleFixAndReview1ViaMcp(
	rt: SidecarRuntime,
	instanceId: number,
	fixOpId: string,
	review1OpId: string,
): Promise<string> {
	const mcp = await openInitializedMcp(rt);
	try {
		const fixSettled = await mcp.callTool(
			"petrus_settle",
			{ instanceId, operationId: fixOpId, variant: "fixed", summary: "Fixed check.mjs in commit 2" },
			decideResultSchema,
		);
		assert.equal(fixSettled.accepted, true);
		const budgetSnap = await pollUntil("ci.fix_budget remaining = [0]", async () => {
			const snap = await fetchSnapshot(rt.panelUrl, instanceId);
			return snap.state.marking["ci.fix_budget"]?.length === 1 ? snap : undefined;
		});
		assert.deepEqual(budgetSnap.state.marking["ci.fix_budget"], [0]);

		const rev1Settled = await mcp.callTool(
			"petrus_settle",
			{ instanceId, operationId: review1OpId, variant: "reviewed", summary: "Commit 1 failed check.mjs" },
			decideResultSchema,
		);
		assert.equal(rev1Settled.accepted, true);
		const review2 = await pollUntil("Commit 2 review.review pending", async () => {
			const inbox = await fetchInbox(rt.panelUrl);
			return inbox.pendingOps.find((op) => op.transition === "review.review" && op.operationId !== review1OpId);
		});
		return review2.operationId;
	} finally {
		await closeMcpStrict(mcp);
	}
}

function assertCleanBrowser(browser: BrowserSession): void {
	const errOut = parseJson(browser.run("errors", "--json"), browserErrorsSchema);
	assert.equal(errOut.data.errors.length, 0, `browser uncaught page errors: ${JSON.stringify(errOut.data.errors)}`);
	const conOut = parseJson(browser.run("console", "--json"), browserConsoleSchema);
	const consoleErrors = conOut.data.messages.filter((entry) => entry.type === "error");
	assert.equal(consoleErrors.length, 0, `browser console errors: ${JSON.stringify(consoleErrors)}`);
}

/** EP6a: Drive real Chromium, observe the inbox update when MCP settles review#2, capture 3 screenshots, verify exact publish op+marker. */
async function verifyEp6ChromiumUi(
	rt: SidecarRuntime,
	instanceId: number,
	sha2: string,
	review2OpId: string,
	screenshotDir: string,
): Promise<readonly string[]> {
	mkdirSync(screenshotDir, { recursive: true });
	const s1 = join(screenshotDir, "01-needs-you.png");
	const s2 = join(screenshotDir, "02-live-canvas.png");
	const s3 = join(screenshotDir, "03-after-publish.png");
	const decisionNote = "Approved in Chromium E2E after CI green on commit 2";
	const browser = createBrowserSession(`petrus-e2e-${String(process.pid)}`, buildSanitizedBrowserEnv());
	try {
		// Open the control panel before settling the second review.
		browser.run("open", rt.panelUrl);
		browser.run("set", "viewport", "1280", "800");
		browser.run("set", "media", "light");
		browser.run("wait", '.feed-chip[data-feed="live"]');
		browser.run("wait", "--text", "review.review");

		const mcp = await openInitializedMcp(rt);
		try {
			const rev2Settled = await mcp.callTool(
				"petrus_settle",
				{ instanceId, operationId: review2OpId, variant: "reviewed", summary: "Commit 2 LGTM" },
				decideResultSchema,
			);
			assert.equal(rev2Settled.accepted, true);
			logStep(
				"EP4",
				`MCP petrus_settle review#2 PASS (-> ${rev2Settled.status}); waiting for the inbox to update in Chromium`,
			);
		} finally {
			await closeMcpStrict(mcp);
		}

		// The panel polls for changes. Wait for the approval without manually reloading the page.
		browser.run("wait", "--text", "gate.approve_action");
		browser.run("screenshot", s1);

		const canvasStats = captureLiveCanvas(browser, instanceId, s2);

		browser.run("click", 'nav[role="tablist"] button[role="tab"]:nth-of-type(1)');
		browser.run("wait", "--text", "gate.approve_action");
		browser.run("fill", "textarea", decisionNote);
		browser.run("find", "text", "Publish report", "click");

		const publishOpId = await waitForVerifiedPublish(rt, instanceId, sha2, decisionNote);
		browser.run("wait", "--text", "Nothing needs you.");
		browser.run("screenshot", s3);
		assertCleanBrowser(browser);
		logStep(
			"EP6",
			`Chromium UI + inbox update without manual reload PASS (0 console/page errors, canvas=${String(canvasStats.nodes)} nodes/${String(canvasStats.edges)} edges/${String(canvasStats.badges)} badge, publishOp=${publishOpId})`,
		);
		return [s1, s2, s3];
	} finally {
		browser.close();
	}
}

function captureLiveCanvas(
	browser: BrowserSession,
	instanceId: number,
	screenshotPath: string,
): Static<typeof browserEvalCountSchema>["data"]["result"] {
	browser.run("click", 'nav[role="tablist"] button[role="tab"]:nth-of-type(2)');
	browser.run("wait", "--text", `pr-readiness #${String(instanceId)}`);
	browser.run("click", ".instance-row button");
	browser.run("wait", "--text", "Open canvas");
	browser.run("click", ".instance-detail .action-primary");
	browser.run(
		"wait",
		"--fn",
		"document.querySelectorAll('.react-flow__node').length > 0 && document.querySelectorAll('.react-flow__edge').length > 0 && document.querySelectorAll('.pending-badge').length > 0",
	);
	browser.run("wait", "400");
	const stats = parseJson(
		browser.run(
			"eval",
			"--json",
			"({ nodes: document.querySelectorAll('.react-flow__node').length, edges: document.querySelectorAll('.react-flow__edge').length, badges: document.querySelectorAll('.pending-badge').length, leaked: [...document.querySelectorAll('.node-name')].filter((el) => (el.textContent ?? '').includes(':')).length })",
		),
		browserEvalCountSchema,
	).data.result;
	assert.ok(stats.nodes >= 10 && stats.edges >= 10 && stats.badges >= 1);
	assert.equal(stats.leaked, 0, "expected zero synthetic :busy/:result/:<variant> nodes on Live Canvas");
	browser.run("screenshot", screenshotPath);
	return stats;
}

const revisionPage = obj({
	ok: lit(true),
	value: obj({ entries: arr(obj({ seq: int({ minimum: 1 }) }, { open: true })), nextAfterSeq: opt(int()) }),
});
const completedFiring = obj({ id: str(), transition: str(), variant: str() }, { open: true });
const change = obj({ completed: arr(completedFiring) }, { open: true });
const exactRevision = obj({
	ok: lit(true),
	value: obj({ seq: int(), snapshot: obj({ lastChange: change }, { open: true }) }),
});

async function revisionRpc(
	rt: SidecarRuntime,
	method: string,
	instanceId: number,
	args: Readonly<Record<string, number>>,
): Promise<string> {
	const response = await fetch(rt.panelUrl + "api/rpc/" + method, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ instanceId: String(instanceId), ...args }),
		signal: AbortSignal.timeout(10000),
	});
	const body = await response.text();
	assert.equal(response.status, 200, method + ": " + body);
	return body;
}

async function publishAt(rt: SidecarRuntime, instanceId: number, seq: number): Promise<string | undefined> {
	const { value } = parseJson(await revisionRpc(rt, "readRevision", instanceId, { seq }), exactRevision);
	assert.equal(value.seq, seq);
	const published = value.snapshot.lastChange.completed.find((firing) => firing.transition === "gate.publish");
	if (published === undefined) return undefined;
	assert.equal(published.variant, "published");
	return published.id;
}

/** Read each exact revision once. A later scheduler commit must not hide publication. */
async function waitForPublishRevision(rt: SidecarRuntime, instanceId: number): Promise<string> {
	let afterSeq = 0;
	let published: string | undefined;
	return pollUntil("gate.publish completion and report", async () => {
		const { value } = parseJson(
			await revisionRpc(rt, "listRevisions", instanceId, { afterSeq, limit: 8 }),
			revisionPage,
		);
		for (const { seq } of value.entries) {
			assert.ok(seq > afterSeq);
			published = (await publishAt(rt, instanceId, seq)) ?? published;
			afterSeq = seq;
		}
		return value.nextAfterSeq === undefined && existsSync(rt.reportPath) ? published : undefined;
	});
}

async function waitForVerifiedPublish(
	rt: SidecarRuntime,
	instanceId: number,
	sha2: string,
	decisionNote: string,
): Promise<string> {
	const publishedId = await waitForPublishRevision(rt, instanceId);
	const publishArtifact = readShellArtifacts(rt.dbPath, instanceId).find(
		(a) => a.id.startsWith("shell:gate.publish/") && a.exitCode === 0,
	);
	assert.ok(publishArtifact !== undefined, "missing successful shell:gate.publish/* artifact in SQLite");
	const publishOpId = publishArtifact.id.slice("shell:".length, -":output".length);
	const reportContent = readFileSync(rt.reportPath, "utf8");
	assert.equal(publishOpId, publishedId);
	const expectedMarker = `<!-- petrus-op=${String(instanceId)}:${publishOpId}:${sha2} -->`;
	assert.ok(
		reportContent.includes(expectedMarker),
		`report missing exact marker ${expectedMarker}:\n${reportContent}`,
	);
	assert.equal(
		(reportContent.match(/<!-- petrus-op=[^>]+ -->/g) ?? []).length,
		1,
		"expected exactly 1 petrus-op marker",
	);
	assert.ok(reportContent.includes(decisionNote), `report missing decision note:\n${reportContent}`);
	return publishOpId;
}

/** EP5: Exercise real `petrus-stop-hook.ts` binary: alert monotonicity, stale socket fail-open, and missing socket < 250ms. */
async function verifyEp5StopHook(rt: SidecarRuntime): Promise<void> {
	commitTempFiles(
		rt.repoDir,
		{ "README.md": "commit 3 triggers live agent op\n" },
		"Commit 3: stop-hook probe",
		rt.baseEnv,
	);
	const liveAgentOp = await pollUntil("Commit 3 review.review conversationId", async () => {
		const inbox = await fetchInbox(rt.panelUrl);
		return inbox.pendingOps.find(
			(op) => op.transition === "review.review" && op.kind === "agent" && op.conversationId !== undefined,
		);
	});
	const conversationId = liveAgentOp.conversationId ?? "";
	assert.ok(conversationId !== "");

	const alertsBefore = (await fetchAlerts(rt.panelUrl)).filter((a) => a.conversationId === conversationId);
	assert.equal(alertsBefore.length, 0, "expected 0 alerts before attempt 1");

	const attempt1 = runExec(process.execPath, [STOP_HOOK_BIN, "--socket", rt.socketPath, "--alerts", rt.alertsPath], {
		cwd: REPO_ROOT,
		env: rt.baseEnv,
		input: JSON.stringify({ conversationId, terminationReason: "NO_TOOL_CALL" }),
	});
	assert.equal(attempt1.exitCode, 0);
	const out1 = parseJson(attempt1.stdout, stopHookOutputSchema);
	assert.equal(out1.decision, "continue");
	assert.ok(out1.reason?.includes(liveAgentOp.operationId) === true);

	const alertsAfter1 = (await fetchAlerts(rt.panelUrl)).filter((a) => a.conversationId === conversationId);
	assert.equal(alertsAfter1.length, 0, "expected 0 alerts after attempt 1");

	const attempt2 = runExec(process.execPath, [STOP_HOOK_BIN, "--socket", rt.socketPath, "--alerts", rt.alertsPath], {
		cwd: REPO_ROOT,
		env: rt.baseEnv,
		input: JSON.stringify({ conversationId, terminationReason: "NO_TOOL_CALL", continuationActive: true }),
	});
	assert.equal(attempt2.exitCode, 0);
	assert.deepEqual(JSON.parse(attempt2.stdout), {});

	const alertsAfter2 = (await fetchAlerts(rt.panelUrl)).filter(
		(a) => a.conversationId === conversationId && a.operationIds.includes(liveAgentOp.operationId),
	);
	assert.equal(alertsAfter2.length, 1, "expected exactly 1 alert after attempt 2");

	// Stale/unusable socket file (existsSync === true) must still fail open cleanly with exit 0 + {}.
	const staleSocketPath = join(rt.dbPath, "..", "stale.sock");
	writeFileSync(staleSocketPath, "not-a-live-socket", "utf8");
	const staleRun = runExec(process.execPath, [STOP_HOOK_BIN, "--socket", staleSocketPath], {
		cwd: REPO_ROOT,
		env: rt.baseEnv,
		input: JSON.stringify({ conversationId: "ghost", terminationReason: "NO_TOOL_CALL" }),
	});
	assert.equal(staleRun.exitCode, 0);
	assert.deepEqual(JSON.parse(staleRun.stdout), {});

	const failOpen = runExec(process.execPath, [STOP_HOOK_BIN, "--socket", join(rt.dbPath, "..", "nonexistent.sock")], {
		cwd: REPO_ROOT,
		env: rt.baseEnv,
		input: JSON.stringify({ conversationId: "ghost", terminationReason: "NO_TOOL_CALL" }),
	});
	assert.equal(failOpen.exitCode, 0);
	assert.deepEqual(JSON.parse(failOpen.stdout), {});
	assert.ok(failOpen.durationMs < 250, `fail-open stop hook took ${String(failOpen.durationMs)}ms (>= 250ms)`);
	logStep(
		"EP5",
		`Stop hook PASS (alerts 0->0->1 for ${conversationId}, stale-socket fail-open PASS, missing-socket=${String(failOpen.durationMs)}ms)`,
	);
}

function listRelativeFiles(rootDir: string, prefix = ""): readonly string[] {
	const entries = readdirSync(join(rootDir, prefix), { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		if (entry.isDirectory()) {
			files.push(...listRelativeFiles(rootDir, rel));
		} else {
			files.push(rel);
		}
	}
	return files;
}

function assertFullPluginDoctorReport(report: Static<typeof pluginDoctorSchema>, expectedSocketPath: string): void {
	assert.equal(report.ok, true);
	assert.equal(report.checks.length, EXPECTED_DOCTOR_CHECKS.length);
	assert.deepEqual(report.checks.map((c) => c.name).sort(), [...EXPECTED_DOCTOR_CHECKS].sort());
	const nonPass = report.checks.filter((check) => check.status !== "pass");
	assert.equal(nonPass.length, 0, `expected all doctor checks to pass, got: ${JSON.stringify(nonPass)}`);
	assert.ok(report.checks.find((c) => c.name === "running")?.detail.includes(expectedSocketPath) === true);
}

/** EP6b: Exercise real `petrus-antigravity.ts install <tmpPluginDir>` and `doctor <tmpPluginDir>` with isolated config/HOME. */
function verifyEp6PluginInstallAndDoctor(
	tmpRoot: string,
	rt: SidecarRuntime,
): { readonly pluginDir: string; readonly configPath: string } {
	const pluginDir = join(tmpRoot, "plugin-bundle");
	const configPath = join(tmpRoot, "antigravity-config.json");
	writeFileSync(
		configPath,
		JSON.stringify({ sidecars: { "petrus/petrus": { enabled: true, projectId: "e2e-project" } } }),
		"utf8",
	);
	const installOut = parseJson(
		assertOkExec(
			"EP6 plugin install",
			process.execPath,
			[PLUGIN_CLI_BIN, "install", pluginDir, "--socket", rt.socketPath, "--alerts", rt.alertsPath],
			rt.baseEnv,
		),
		pluginInstallSchema,
	);
	assert.equal(installOut.installed, pluginDir);
	assert.deepEqual([...installOut.files].sort(), [...EXPECTED_PLUGIN_FILES].sort());
	assert.deepEqual([...listRelativeFiles(pluginDir)].sort(), [...EXPECTED_PLUGIN_FILES].sort());
	const sidecarJson = parseJson(
		readFileSync(join(pluginDir, "sidecars", "petrus", "sidecar.json"), "utf8"),
		sidecarConfigFileSchema,
	);
	assert.equal(sidecarJson.env.PETRUS_SOCKET, rt.socketPath);
	assert.equal(sidecarJson.env.PETRUS_ALERTS, rt.alertsPath);

	const doctorRun = runExec(process.execPath, [PLUGIN_CLI_BIN, "doctor", pluginDir, "--config", configPath], {
		cwd: REPO_ROOT,
		env: rt.baseEnv,
	});
	assert.equal(doctorRun.exitCode, 0, `doctor failed:\n${doctorRun.stdout}\n${doctorRun.stderr}`);
	assertFullPluginDoctorReport(parseJson(doctorRun.stdout, pluginDoctorSchema), rt.socketPath);
	assert.equal(
		existsSync(join(rt.fakeHome, ".gemini", "config", "plugins", "petrus")),
		false,
		"isolated HOME polluted",
	);
	logStep("EP6", `petrus-antigravity install+doctor PASS (7 exact files, 9/9 checks PASS against ${rt.socketPath})`);
	return { pluginDir, configPath };
}

function writeBinShim(binDir: string, name: string, targetScript: string): void {
	const shimPath = join(binDir, name);
	writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${targetScript}" "$@"\n`, "utf8");
	chmodSync(shimPath, 0o755);
}

async function verifyDispatchedHelpDoctorAndMcp(
	label: string,
	petrusTarget: { readonly command: string; readonly baseArgs: readonly string[] },
	env: NodeJS.ProcessEnv,
	rt: SidecarRuntime,
	instanceId: number,
	pluginDir: string,
	configPath: string,
): Promise<void> {
	const helpOut = assertOkExec(`${label} --help`, petrusTarget.command, [...petrusTarget.baseArgs, "--help"], env);
	assert.ok(helpOut.includes("External plugins:"), `expected External plugins section in:\n${helpOut}`);
	assert.ok(helpOut.includes("antigravity") && helpOut.includes("mcp"), `missing plugins in:\n${helpOut}`);

	const doctorOut = assertOkExec(
		`${label} antigravity doctor`,
		petrusTarget.command,
		[...petrusTarget.baseArgs, "antigravity", "doctor", pluginDir, "--config", configPath],
		env,
	);
	assertFullPluginDoctorReport(parseJson(doctorOut, pluginDoctorSchema), rt.socketPath);

	const mcp = await openInitializedMcp(
		rt,
		{ command: petrusTarget.command, args: [...petrusTarget.baseArgs, "mcp"] },
		env,
	);
	try {
		const status = await mcp.callTool("petrus_status", {}, mcpStatusSchema);
		const matched = status.instances.find(
			(item) => item.instanceId === instanceId && item.workflowId === "pr-readiness",
		);
		assert.ok(matched !== undefined, `dispatched petrus mcp missing pr-readiness instance #${String(instanceId)}`);
	} finally {
		await closeMcpStrict(mcp);
	}
}

function createConsumerNodeModulesLayout(tmpRoot: string): string {
	const consumerNm = join(tmpRoot, "consumer", "node_modules");
	const binDir = join(consumerNm, ".bin");
	const scopeDir = join(consumerNm, "@petrus");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(scopeDir, { recursive: true });
	symlinkSync(join(REPO_ROOT, "packages", "host"), join(scopeDir, "host"));
	const linkedPetrusEntry = join(scopeDir, "host", "bin", "petrus.ts");
	writeBinShim(binDir, "petrus", linkedPetrusEntry);
	writeBinShim(binDir, "petrus-antigravity", PLUGIN_CLI_BIN);
	writeBinShim(binDir, "petrus-mcp", MCP_BIN);
	return join(binDir, "petrus");
}

/** Exercise git-style external dispatch (`petrus <cmd>` -> `petrus-<cmd>`) via PATH and node_modules/.bin fallback. */
async function verifyExternalSubcommandDispatch(
	tmpRoot: string,
	rt: SidecarRuntime,
	instanceId: number,
	pluginDir: string,
	configPath: string,
): Promise<void> {
	const binDir = join(tmpRoot, "external-bins");
	mkdirSync(binDir, { recursive: true });
	writeBinShim(binDir, "petrus-antigravity", PLUGIN_CLI_BIN);
	writeBinShim(binDir, "petrus-mcp", MCP_BIN);
	const dispatchEnv: NodeJS.ProcessEnv = { ...rt.baseEnv, PATH: `${binDir}:${rt.baseEnv.PATH ?? ""}` };

	await verifyDispatchedHelpDoctorAndMcp(
		"PATH dispatch",
		{ command: process.execPath, baseArgs: [PETRUS_BIN] },
		dispatchEnv,
		rt,
		instanceId,
		pluginDir,
		configPath,
	);

	// Exercise real consumer `node_modules/.bin/petrus` fallback when that bin dir is EXCLUDED from PATH.
	const consumerPetrusBin = createConsumerNodeModulesLayout(tmpRoot);
	const fallbackEnv: NodeJS.ProcessEnv = {
		...rt.baseEnv,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
	};
	await verifyDispatchedHelpDoctorAndMcp(
		"node_modules/.bin fallback",
		{ command: consumerPetrusBin, baseArgs: [] },
		fallbackEnv,
		rt,
		instanceId,
		pluginDir,
		configPath,
	);

	const traversal = runExec(process.execPath, [PETRUS_BIN, "../evil"], { cwd: REPO_ROOT, env: dispatchEnv });
	assert.equal(traversal.exitCode, 1, "expected path traversal subcommand to exit 1");
	assert.equal(traversal.stdout, "", "expected zero stdout on rejected subcommand");
	assert.ok(traversal.stderr.includes("unknown command"), `expected unknown command error:\n${traversal.stderr}`);
	logStep(
		"EP2",
		`git-style external dispatch PASS (PATH + node_modules/.bin fallback, 9/9 doctor, mcp instance=#${String(instanceId)} 0 protocol errors, traversal rejected)`,
	);
}

function exportScreenshotsIfRequested(captured: readonly string[], destDir: string | undefined): void {
	if (destDir === undefined) {
		return;
	}
	mkdirSync(destDir, { recursive: true });
	for (const file of captured) {
		const name = file.split("/").at(-1) ?? "shot.png";
		if (resolve(file) !== resolve(destDir, name)) {
			copyFileSync(file, join(destDir, name));
		}
	}
}

async function verifyColdPlayback(tmpRoot: string, opts: CliOptions, baseEnv: NodeJS.ProcessEnv): Promise<void> {
	const recording = await coldRecording(tmpRoot, baseEnv);
	const dir = opts.screenshotDir ?? join(tmpRoot, "screenshots");
	mkdirSync(dir, { recursive: true });
	const browser = createBrowserSession(`petrus-cold-${String(process.pid)}`, buildSanitizedBrowserEnv());
	try {
		await verifyColdViewer(browser, tmpRoot, recording, join(dir, "04-cold-dispatch.png"));
		assertCleanBrowser(browser);
		logStep(
			"Cold frame",
			"Chromium PASS: 2 inputs, 2 historical tests, 3 outputs; detected hidden or clipped text, hidden path or dot and overlapping audit routes",
		);
	} finally {
		browser.close();
	}
}

async function runServiceEntryPoints(tmpRoot: string, opts: CliOptions, rt: SidecarRuntime): Promise<void> {
	await verifyEp2PetrusCliDaemon(tmpRoot, rt.baseEnv);

	assertOkExec("EP3 build:ui", "pnpm", ["--filter", "@petrus/antigravity", "build:ui"], rt.baseEnv);
	assert.ok(existsSync(join(REPO_ROOT, "packages", "antigravity", "dist", "ui", "index.html")));
	const startedSidecar = await startSidecar(rt);
	logStep(
		"EP3",
		`Sidecar booted (pid=${String(startedSidecar.pid)}, url=${startedSidecar.panelUrl}, mode=agentapi-shim)`,
	);

	const instanceId = await verifyMcpAllToolsAndDeploy(rt);
	const { sha2, review2OpId } = await runGitCiCrashRecoveryToReview2(rt, instanceId);
	const shotDir = opts.screenshotDir ?? join(tmpRoot, "screenshots");
	const shots = await verifyEp6ChromiumUi(rt, instanceId, sha2, review2OpId, shotDir);
	exportScreenshotsIfRequested(shots, opts.screenshotDir);
	await verifyEp5StopHook(rt);
	const { pluginDir, configPath } = verifyEp6PluginInstallAndDoctor(tmpRoot, rt);
	await verifyExternalSubcommandDispatch(tmpRoot, rt, instanceId, pluginDir, configPath);
}

async function stopSidecarStrict(rt: SidecarRuntime | undefined): Promise<void> {
	if (rt?.process === undefined) {
		return;
	}
	const stopped = await rt.process.stopGraceful();
	assert.equal(stopped.forcedKill, false, "sidecar required SIGKILL instead of clean SIGTERM shutdown");
	assert.equal(stopped.exitCode, 0, `sidecar exited non-zero: ${String(stopped.exitCode)}`);
}

async function verifyServices(
	tmpRoot: string,
	opts: CliOptions,
	fakeHome: string,
	baseEnv: NodeJS.ProcessEnv,
): Promise<void> {
	const rt = prepareSidecarRuntime(tmpRoot, fakeHome, baseEnv);
	try {
		await runServiceEntryPoints(tmpRoot, opts, rt);
		await stopSidecarStrict(rt);
		rt.process = undefined;
	} finally {
		await rt.process?.stopGraceful().catch(() => undefined);
	}
}

async function main(): Promise<void> {
	const opts = parseOptions(process.argv.slice(2));
	const tmpRoot = mkdtempSync(join(tmpdir(), "petrus-e2e-"));
	if (opts.keepTemp) logStep("E2E", `Keeping temporary directory: ${tmpRoot}`);
	try {
		const fakeHome = join(tmpRoot, "home");
		mkdirSync(fakeHome, { recursive: true });
		const baseEnv = buildSanitizedEnv(fakeHome);
		verifyEp1FormalCli(baseEnv);
		await verifyColdPlayback(tmpRoot, opts, baseEnv);
		if (!opts.coldFrameOnly) await verifyServices(tmpRoot, opts, fakeHome, baseEnv);
	} finally {
		if (!opts.keepTemp) rmSync(tmpRoot, { recursive: true, force: true });
	}
	logStep(
		"E2E",
		opts.coldFrameOnly ? "PASS: formal CLI and cold playback only" : "ALL 6 ENTRY POINTS VERIFIED CLEANLY",
	);
}

await main();
