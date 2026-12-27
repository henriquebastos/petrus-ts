import { createDriverTestRuntime } from "./disk.ts";
import {
	closeSync,
	existsSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { ConversationId, Storage, Wake } from "@earendil-works/pi-durable";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compile, int, map, obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import { definitionOrder, placeId } from "@petrus/petri-net";
import type {
	AgentDispatchHandle,
	AgentPort,
	DriverSignalHost,
	OperationId,
	ScriptedAgentStore,
	ShellRunner,
} from "../src/index.ts";
import {
	bindLoweredNet,
	createDefaultDriverRegistry,
	deliverAgentResult,
	deliverHumanDecision,
	externalConversationId,
	listPendingOps,
	PendingOpsDoc,
	scriptedAgentPort,
} from "../src/index.ts";
import { readRetentionEnv } from "./disk.ts";

/** Absolute path to this worker script for spawning real child-process `SIGKILL` recovery runs. */
export const SIGKILL_WORKER_PATH: string = import.meta.filename;

/** Declarative 3-stage pipeline net (`agent -> human -> shell`) shared with recovery replay verification. */
const SIGKILL_PNET = `
net sigkill_pipeline

colour Item = "pr-1"

place (ready): Item
place (reviewed): Item
place (approved): Item
place (deployed): Item
place (failed): Item

(ready) -x-> [review]
handler [review]
  variant ok: -x-> (reviewed)
  variant timeout: -x-> (failed)

(reviewed) -x-> [approve]
handler [approve]
  variant ok: -x-> (approved)
  variant reject: -x-> (failed)

(approved) -x-> [deploy]
handler [deploy]
  variant ok: -x-> (deployed)
  variant fail: -x-> (failed)
`;

const storeFileSchema = obj({
	nextId: int({ minimum: 0 }),
	handles: map(obj({ conversationId: str({ minLength: 1 }) })),
});
const validateStoreFile = compile(storeFileSchema);

type StoreState = {
	nextId: number;
	handles: Record<string, AgentDispatchHandle>;
};

type WorkerPaths = {
	readonly dbPath: string;
	readonly storePath: string;
	readonly dispatchLogPath: string;
	readonly shellLogPath: string;
};

type WorkerSession = {
	readonly harness: Harness;
	readonly runReady: () => Promise<void>;
	readonly reports: readonly string[];
	readonly close: () => Promise<void>;
};

function createFileAgentStore(storePath: string): ScriptedAgentStore {
	const readState = (): StoreState => loadStoreState(storePath);
	const writeState = (state: StoreState): void => {
		const tmp = `${storePath}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), "utf8");
		renameSync(tmp, storePath);
	};
	return {
		get: (key) => readState().handles[key],
		set: (key, handle) => {
			const state = readState();
			const existing = state.handles[key];
			if (existing !== undefined) {
				return existing;
			}
			state.handles[key] = handle;
			writeState(state);
			return handle;
		},
		nextId: () => {
			const state = readState();
			state.nextId += 1;
			writeState(state);
			return state.nextId;
		},
	};
}

function loadStoreState(storePath: string): StoreState {
	if (!existsSync(storePath)) {
		return { nextId: 0, handles: {} };
	}
	const parsed = validateStoreFile.validate(JSON.parse(readFileSync(storePath, "utf8")));
	if (!parsed.ok) {
		throw new Error("corrupt scripted store file");
	}
	return {
		nextId: parsed.value.nextId,
		handles: Object.fromEntries(
			Object.entries(parsed.value.handles).map(([k, v]) => [
				k,
				{ conversationId: externalConversationId(v.conversationId) },
			]),
		),
	};
}

function appendDurableLine(filePath: string, line: string): void {
	const fd = openSync(filePath, "a");
	try {
		writeSync(fd, `${line}\n`);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function hasRecordedOperation(filePath: string, instanceId: ConversationId, operationId: string): boolean {
	if (!existsSync(filePath)) {
		return false;
	}
	const key = `${String(instanceId)}:${operationId}`;
	return readFileSync(filePath, "utf8")
		.split("\n")
		.some((line) => line.includes(`"key":${JSON.stringify(key)}`));
}

/**
 * Announces `marker` to the parent and holds the event loop open indefinitely via a ref'd interval
 * so Node never exits early with code 13 before the parent delivers `SIGKILL`.
 */
function signalReadyAndFreeze(marker: string): Promise<never> {
	setInterval(() => undefined, 60_000);
	process.stdout.write(`${marker}\n`);
	return new Promise<never>(() => undefined);
}

function noResumeHost(harness: Harness): DriverSignalHost {
	return {
		commit: harness.commit.bind(harness),
		snapshot: harness.snapshot.bind(harness),
		getTask: harness.getTask.bind(harness),
		resume: () => undefined,
	};
}

function buildWorkerPort(
	mode: string,
	storePath: string,
	dispatchLogPath: string,
): { readonly port: AgentPort; readonly scripted: ReturnType<typeof scriptedAgentPort> } {
	const scripted = scriptedAgentPort({
		store: createFileAgentStore(storePath),
		steps: [(req) => (req.binding.x === "pr-1" ? { variant: "ok", summary: "verified-after-restart" } : undefined)],
	});
	const port: AgentPort = {
		findByOperationId: (instanceId, operationId, signal) =>
			scripted.findByOperationId(instanceId, operationId, signal),
		send: (req, signal) => scripted.send(req, signal),
		spawn: async (req, signal) => {
			const handle = await scripted.spawn(req, signal);
			appendDurableLine(dispatchLogPath, JSON.stringify({ op: req.operationId, conv: handle.conversationId }));
			if (mode === "kill-after-spawn") {
				await signalReadyAndFreeze("READY:after-spawn");
			}
			return handle;
		},
	};
	return { port, scripted };
}

function buildWorkerShellRunner(mode: string, shellLogPath: string): ShellRunner {
	return {
		run: async (command) => {
			if (!hasRecordedOperation(shellLogPath, command.instanceId, command.operationId)) {
				appendDurableLine(
					shellLogPath,
					JSON.stringify({
						key: `${String(command.instanceId)}:${command.operationId}`,
						instanceId: command.instanceId,
						op: command.operationId,
						cmd: command.command,
					}),
				);
			}
			if (mode === "kill-after-shell-effect") {
				await signalReadyAndFreeze("READY:after-shell-effect");
			}
			return { exitCode: 0, stdout: `deployed ${command.args.join(" ")}`, stderr: "" };
		},
	};
}

export async function openWorkerHarness(
	dbPath: string,
	extension: ReturnType<typeof createDriverTestRuntime>["extension"],
	storageOverride?: Storage,
): Promise<WorkerSession> {
	const retentionMs = readRetentionEnv();
	const storage = storageOverride ?? (await openNodeSqliteStorage(dbPath));
	const registry = createRegistry();
	registry.install(extension);
	const reports: string[] = [];
	const waiters = new Set<() => void>();
	const harness = await Harness.open(
		storage,
		{
			models: createModels(),
			registry,
			now: () => 1_000,
			setTimer: (_cb, _ms, opts) => (opts.background ? undefined : () => undefined),
			onWake: (wake: Wake) => {
				if (!wake.active) {
					for (const resolve of waiters) {
						resolve();
					}
					waiters.clear();
				}
			},
			onReport: (report) => {
				reports.push(`${report.kind}:${String(report.error)}`);
			},
			...(retentionMs !== undefined ? { settings: { documentRetentionMs: retentionMs } } : {}),
		},
		BACKGROUND_CONTEXT,
	);
	const runReady = async (): Promise<void> => {
		harness.resume();
		if (harness.wake().active) {
			await new Promise<void>((resolve) => {
				waiters.add(resolve);
			});
		}
	};
	return {
		harness,
		runReady,
		reports,
		close: async () => {
			await harness.close(BACKGROUND_CONTEXT);
			await storage.close(BACKGROUND_CONTEXT);
		},
	};
}

async function findPendingOpByKind(harness: Harness, convId: ConversationId, kind: string): Promise<OperationId> {
	const ops = await listPendingOps(harness, convId, BACKGROUND_CONTEXT);
	const match = ops.find((op) => op.kind === kind);
	if (match === undefined) {
		throw new Error(`expected pending ${kind} op`);
	}
	return match.operationId;
}

async function deliverHumanOk(host: DriverSignalHost, harness: Harness, convId: ConversationId): Promise<void> {
	const opId = await findPendingOpByKind(harness, convId, "human");
	const delivery = await deliverHumanDecision(
		host,
		convId,
		opId,
		{ variant: "ok", note: "lgtm", actor: "alice" },
		BACKGROUND_CONTEXT,
	);
	if (!delivery.accepted) {
		throw new Error(`human decision delivery failed: ${delivery.status}`);
	}
}

async function deliverAgentOkOnPausedHarness(harness: Harness, convId: ConversationId): Promise<string> {
	const opId = await findPendingOpByKind(harness, convId, "agent");
	const delivery = await deliverAgentResult(
		noResumeHost(harness),
		convId,
		opId,
		{ variant: "ok", summary: "verified-after-restart" },
		BACKGROUND_CONTEXT,
	);
	if (!delivery.accepted) {
		throw new Error(`agent result delivery failed: ${delivery.status}`);
	}
	return opId;
}

async function assertDeliveredUnsettled(harness: Harness, convId: ConversationId, opId: string): Promise<void> {
	const doc = await harness.snapshot(PendingOpsDoc, convId, BACKGROUND_CONTEXT);
	if (doc?.ops[opId]?.delivered !== true) {
		throw new Error(`expected ${opId} to remain unsettled with delivered=true on paused harness`);
	}
}

async function runKillMode(
	mode: string,
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	scripted: ReturnType<typeof scriptedAgentPort>,
	paths: WorkerPaths,
	convId: ConversationId,
): Promise<void> {
	await runtime
		.instance(session.harness, convId)
		.enqueue({ requestId: "sk-req-1", tokens: { [placeId("ready")]: ["pr-1"] } }, BACKGROUND_CONTEXT);
	if (mode === "kill-after-admission") {
		await signalReadyAndFreeze("READY:after-admission");
	}
	await session.runReady();
	if (mode === "kill-while-sleeping") {
		await signalReadyAndFreeze("READY:while-sleeping");
	}
	if (mode === "kill-after-delivery") {
		await killAfterPausedAgentDelivery(runtime, session, paths.dbPath, convId);
		return;
	}
	await finishThroughHumanAndShellKill(mode, runtime, session, scripted, paths, convId);
}

async function killAfterPausedAgentDelivery(
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	dbPath: string,
	convId: ConversationId,
): Promise<void> {
	// Close the resumed session and reopen a freshly PAUSED Harness so delivering AgentSettled cannot race ahead!
	await session.close();
	const paused = await openWorkerHarness(dbPath, runtime.extension);
	const opId = await deliverAgentOkOnPausedHarness(paused.harness, convId);
	await assertDeliveredUnsettled(paused.harness, convId, opId);
	await signalReadyAndFreeze("READY:after-delivery");
}

async function finishThroughHumanAndShellKill(
	mode: string,
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	scripted: ReturnType<typeof scriptedAgentPort>,
	paths: WorkerPaths,
	convId: ConversationId,
): Promise<void> {
	await scripted.settlePending(session.harness, convId, BACKGROUND_CONTEXT);
	await session.runReady();
	if (mode === "kill-after-human-decision") {
		await killAfterPausedHumanDecision(runtime, session, paths, convId);
		return;
	}
	await deliverHumanOk(session.harness, session.harness, convId);
	await session.runReady();
}

async function killAfterPausedHumanDecision(
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	paths: WorkerPaths,
	convId: ConversationId,
): Promise<void> {
	// Close the resumed session and reopen a freshly PAUSED Harness so HumanDecided commits without starting shell!
	await session.close();
	const paused = await openWorkerHarness(paths.dbPath, runtime.extension);
	const opId = await findPendingOpByKind(paused.harness, convId, "human");
	await deliverHumanOk(noResumeHost(paused.harness), paused.harness, convId);
	await assertDeliveredUnsettled(paused.harness, convId, opId);
	if (existsSync(paths.shellLogPath)) {
		throw new Error("shell effect ran prematurely on paused harness");
	}
	await signalReadyAndFreeze("READY:after-human-decision");
}

async function runCompletionMode(
	mode: string,
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	scripted: ReturnType<typeof scriptedAgentPort>,
	convId: ConversationId,
): Promise<void> {
	if (mode === "baseline") {
		await runtime
			.instance(session.harness, convId)
			.enqueue({ requestId: "sk-req-1", tokens: { [placeId("ready")]: ["pr-1"] } }, BACKGROUND_CONTEXT);
	}
	await session.runReady();
	if (mode === "baseline" || mode === "recover-full") {
		await scripted.settlePending(session.harness, convId, BACKGROUND_CONTEXT);
		await session.runReady();
	}
	if (mode !== "recover-after-human-decision") {
		await deliverHumanOk(session.harness, session.harness, convId);
		await session.runReady();
	}
	await emitFinalState(runtime, session, convId);
}

async function emitFinalState(
	runtime: ReturnType<typeof createDriverTestRuntime>,
	session: WorkerSession,
	convId: ConversationId,
): Promise<void> {
	const state = await runtime.instance(session.harness, convId).state(BACKGROUND_CONTEXT);
	const pending = await listPendingOps(session.harness, convId, BACKGROUND_CONTEXT);
	const pendingDoc = await session.harness.snapshot(PendingOpsDoc, convId, BACKGROUND_CONTEXT);
	process.stdout.write(
		`${JSON.stringify({
			marking: state.marking,
			lastChange: state.lastChange,
			activeCount: Object.keys(state.activeFirings).length,
			budget: state.budget,
			pendingCount: pending.length,
			rawOps: pendingDoc?.ops ?? {},
			settledMeta: pendingDoc?.settledMeta ?? {},
			reports: session.reports,
		})}\n`,
	);
}

async function runWorkerMain(mode: string, nonce: string, paths: WorkerPaths): Promise<void> {
	const parsed = readNet(SIGKILL_PNET);
	if (!parsed.ok) {
		throw new Error("invalid sigkill pnet");
	}
	const { port, scripted } = buildWorkerPort(mode, paths.storePath, paths.dispatchLogPath);
	const shellRunner = buildWorkerShellRunner(mode, paths.shellLogPath);
	const clock = { now: () => 1_000 };
	const bound = bindLoweredNet(
		parsed.value,
		{
			review: { driver: "agent", config: { prompt: "Review {{x}}", timeoutMs: 60_000 } },
			approve: { driver: "human", config: { prompt: "Approve {{x}}?" } },
			deploy: { driver: "shell", config: { command: "deploy", args: ["{{x}}"] } },
		},
		createDefaultDriverRegistry(),
		{ clock, agentPort: port, shellRunner },
	);
	const runtime = createDriverTestRuntime({
		name: "sigkill-pipeline",
		nonce,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const session = await openWorkerHarness(paths.dbPath, runtime.extension);
	try {
		const convId = (await session.harness.root(BACKGROUND_CONTEXT)).id;
		if (mode.startsWith("kill-")) {
			await runKillMode(mode, runtime, session, scripted, paths, convId);
		} else {
			await runCompletionMode(mode, runtime, session, scripted, convId);
		}
	} finally {
		await session.close();
	}
}

function requireArg(argv: readonly string[], index: number, name: string): string {
	const value = argv[index];
	if (value === undefined) {
		throw new Error(
			`missing ${name} — usage: sigkill-worker.ts <mode> <nonce> <dbPath> <storePath> <dispatchLogPath> <shellLogPath>`,
		);
	}
	return value;
}

function parseWorkerArgs(argv: readonly string[]): {
	readonly mode: string;
	readonly nonce: string;
	readonly paths: WorkerPaths;
} {
	return {
		mode: requireArg(argv, 2, "mode"),
		nonce: requireArg(argv, 3, "nonce"),
		paths: {
			dbPath: requireArg(argv, 4, "dbPath"),
			storePath: requireArg(argv, 5, "storePath"),
			dispatchLogPath: requireArg(argv, 6, "dispatchLogPath"),
			shellLogPath: requireArg(argv, 7, "shellLogPath"),
		},
	};
}

if (process.argv[1] === SIGKILL_WORKER_PATH) {
	const { mode, nonce, paths } = parseWorkerArgs(process.argv);
	await runWorkerMain(mode, nonce, paths);
}
