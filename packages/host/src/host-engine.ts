import { posix } from "node:path";
import type { Store } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	Extension,
	Harness,
	HarnessOptions,
	Registry,
	Report,
	SetTimer as DurableSetTimer,
	Storage,
	Wake,
} from "@earendil-works/pi-durable";
import {
	createRegistry,
	defineExtension,
	Harness as DurableHarness,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type {
	AgentPort,
	AgentResult,
	ArtifactStore,
	DriverRegistry,
	HandlerBinding,
	HumanDecision,
	PendingOp,
	ShellRunner,
	SignalDelivery,
} from "@petrus/drivers";
import {
	attachDriverValidators,
	bindLoweredNet,
	createArtifactStore,
	createDefaultDriverRegistry,
	deliverAgentResult,
	deliverHumanDecision,
	listPendingOps,
	operationId,
} from "@petrus/drivers";
import type { CheckReport } from "@petrus/net-check";
import { checkNet } from "@petrus/net-check";
import type { PlayReport } from "@petrus/net-play";
import { parsePlay, runPlay } from "@petrus/net-play";
import type { LoweredNet, ReadNetOptions } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import type { Marking, Net, SelectionPolicy, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, tokenKey } from "@petrus/petri-net";
import type {
	Batch,
	Clock,
	Committed,
	HandlerResult,
	NetInstance,
	NetInstanceState,
	Operation,
	Runtime,
	StartBudget,
} from "@petrus/runtime";
import { busyPlaceId, createRuntime, resultPlaceId } from "@petrus/runtime";
import type { StoredInstanceRecord, StoredWorkflowVersion, WorkflowCatalogState } from "./catalog.ts";
import {
	archiveInstanceInTx,
	collectActiveVersionIds,
	markInstanceInitializedInTx,
	recordInstanceInTx,
	removeInstanceInTx,
	upsertWorkflowVersion,
	WorkflowCatalogDoc,
} from "./catalog.ts";
import type { CommandRunner, IngressRegistry, WatchDirectory, WebhookRouter } from "./ingress.ts";
import { createWebhookRouter, normalizeWebhookPath } from "./ingress.ts";
import type { AbortPhaseScope, InternalInstanceIngressManager } from "./instance-ingress.ts";
import { createAbortPhaseScope, createIngressStopError, createScopedIngressManager } from "./instance-ingress.ts";
import type { LiveFollowTarget, LiveFrameListener, LiveFrameManager } from "./live-manager.ts";
import { createLiveFrameManager } from "./live-manager.ts";
import type { DeclarativeDriverBinding, DeclarativeIngressBinding } from "./manifest.ts";
import type { AcquireLock, NonceSource, SetTimer, WorkflowVersionId } from "./seams.ts";
import {
	DEFAULT_LIVE_IDLE_MS,
	DEFAULT_START_LIMIT,
	MAX_TIMER_SLICE_MS,
	workflowExtensionName,
	workflowVersionId,
} from "./seams.ts";
import { createDefaultIngressRegistry } from "./sensors/builtin.ts";
import type { OpenedHostStorage, OpenHostStorageOptions } from "./storage.ts";
import { openHostStorage } from "./storage.ts";

/** Options for opening a portable `PetrusHost` over SQLite or an injected Pi Durable `Storage`. */
export type OpenPetrusHostOptions = {
	/** SQLite file path for single-writer `StoreStorage`; mutually exclusive with `storage`. */
	readonly sqlitePath?: string;
	/** Injected Pi Durable `Storage` (e.g. `MemoryStorage` or host-owned `StoreStorage`). */
	readonly storage?: Storage;
	/** Optional Chord `Store` associated with an injected `storage`. */
	readonly store?: Store;
	/** Owner claim passed to `StoreStorage.open` when opening `sqlitePath`. */
	readonly owner?: string;
	/** Lock name override when opening `sqlitePath`. */
	readonly lockName?: string;
	/** SQLite busy timeout override (ms), defaulting to 5000ms. */
	readonly busyTimeoutMs?: number;
	/** Injected process-lock seam used when opening `sqlitePath`. */
	readonly acquireLock?: AcquireLock;
	/** Shared logical or wall clock seam. */
	readonly clock: Clock;
	/** Injected timer seam for `followLog` idle teardown, ingress sensors, and Durable sleeps. */
	readonly setTimer: SetTimer;
	/** Deterministic or unique nonce generator for compiled runtimes and boot ids. */
	readonly nonce: NonceSource;
	/** Optional `Models` instance for Pi Durable conversations. */
	readonly models?: Models | (() => Models);
	/** Optional driver registry (defaults to `createDefaultDriverRegistry()`). */
	readonly driverRegistry?: DriverRegistry;
	/** Optional ingress sensor registry (defaults to `createDefaultIngressRegistry()`). */
	readonly ingressRegistry?: IngressRegistry;
	/** Optional loopback webhook router shared with `openPetrusServer`. */
	readonly webhooks?: WebhookRouter;
	/** Optional directory watcher seam injected into `fs.watch` ingress sensors. */
	readonly watchDirectory?: WatchDirectory;
	/** Optional command runner seam injected into `git.local` ingress sensors. */
	readonly runCommand?: CommandRunner;
	/** Optional selection policy (defaults to `definitionOrder`). */
	readonly policy?: SelectionPolicy;
	/** Optional `AgentPort` injected into `agent` drivers. */
	readonly agentPort?: AgentPort;
	/** Optional `ShellRunner` injected into `shell` drivers. */
	readonly shellRunner?: ShellRunner;
	/** Extra Pi Durable extensions installed before `harness.resume()` (e.g. Pi agent bridge). */
	readonly extraExtensions?: readonly Extension[];
	/** Default authored start limit per instance (defaults to 500). */
	readonly defaultStartLimit?: number;
	/** Idle delay (ms) before stopping an unobserved `followLog` session (defaults to 30000). */
	readonly liveIdleMs?: number;
	/** Whether to call `harness.resume()` automatically after pre-resume rehydration (defaults to `true`). */
	readonly autoResume?: boolean;
	/** Optional callback receiving Pi Durable reports and sensor errors. */
	readonly onReport?: (report: Report) => void;
	/** Optional callback receiving ingress sensor runtime errors. */
	readonly onIngressError?: (error: unknown) => void;
	/** Optional Pi Durable document cache retention delay in milliseconds (nonnegative safe integer). */
	readonly documentRetentionMs?: number;
};

/** Input for static `.pnet` verification via `host.check`. */
export type CheckWorkflowInput = {
	readonly pnetSource: string;
	readonly maxStates?: number;
	readonly netFile?: string;
	readonly subFiles?: Readonly<Record<string, string>>;
};

/** Input for `.play` scenario verification via `host.play`. */
export type PlayWorkflowInput = {
	readonly playSource: string;
	readonly pnetSource: string;
	readonly netFile?: string;
	readonly subFiles?: Readonly<Record<string, string>>;
};

/** Input for deploying an immutable workflow version via `host.deploy`. */
export type DeployWorkflowInput = {
	readonly workflowId: string;
	readonly pnetSource: string;
	readonly subFiles?: Readonly<Record<string, string>>;
	readonly bindings: Readonly<Record<string, DeclarativeDriverBinding>>;
	readonly ingress?: readonly DeclarativeIngressBinding[];
	readonly startLimit?: number;
};

/** Result returned by `host.deploy`. */
export type DeployWorkflowResult = {
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly hash: string;
	readonly created: boolean;
	readonly deployedAt: number;
};

/** Input for starting a new instance of a deployed workflow via `host.start`. */
export type StartInstanceInput = {
	readonly workflowId: string;
	readonly versionId?: WorkflowVersionId;
	readonly initialTokens?: Marking;
	readonly requestId?: string;
	readonly metadata?: Readonly<Record<string, JsonValue>>;
};

/** Result returned by `host.start`. */
export type StartInstanceResult = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly createdAt: number;
};

/** Input for enqueuing external tokens into a running instance. */
export type EnqueueInput = {
	readonly instanceId: ConversationId;
	readonly requestId: string;
	readonly tokens: Marking;
};

/** Input for settling a pending `agent` operation. */
export type SettleInput = {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly result: AgentResult;
};

/** Input for deciding a pending `human` operation. */
export type DecideInput = {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly decision: HumanDecision;
};

/** Input for aborting an in-flight operation. */
export type AbortInput = {
	readonly instanceId: ConversationId;
	readonly operationId: string;
};

/** Input for manually resolving an operation whose task ended without settling. */
export type ResolveInput = {
	readonly instanceId: ConversationId;
	readonly operationId: string;
	readonly result: HandlerResult;
};

/** Input for raising an instance's authored start ceiling. */
export type RaiseStartLimitInput = {
	readonly instanceId: ConversationId;
	readonly ceiling: number;
};

/** Filter options for `host.listInstances`. */
export type ListInstancesOptions = {
	readonly includeArchived?: boolean;
	readonly workflowId?: string;
};

/** Summary row returned by `host.listInstances`. */
export type InstanceSummary = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly budget: StartBudget;
	readonly inFlightCount: number;
	readonly pendingCount: number;
};

/** One pending operation enriched with its workflow identity for the inbox view. */
export type InboxPendingItem = PendingOp & {
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
};

/** One in-flight operation whose task is no longer live and requires operator `resolve`. */
export type FaultedOperationItem = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly operationId: string;
	readonly transition: Operation["transition"];
	readonly binding: Operation["binding"];
};

/** One active instance paused at its authored start ceiling. */
export type PausedBudgetItem = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly budget: StartBudget;
};

/** Aggregated operator inbox across active instances (`PendingOpsDoc` + faulted ops + paused budgets). */
export type InboxSnapshot = {
	readonly pendingOps: readonly InboxPendingItem[];
	readonly faultedOps: readonly FaultedOperationItem[];
	readonly pausedBudgets: readonly PausedBudgetItem[];
};

/** Complete committed snapshot of one workflow instance. */
export type InstanceSnapshot = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly state: NetInstanceState;
	readonly budget: StartBudget;
	readonly inFlight: readonly Operation[];
	readonly pendingOps: readonly PendingOp[];
};

/** Portable headless Petrus host managing immutable workflow versions, durable instances, and live replay. */
export type PetrusHost = {
	readonly harness: Harness;
	readonly registry: Registry;
	readonly store: Store | undefined;
	readonly artifacts: ArtifactStore;
	/** Loopback webhook router mounted by `webhook.http` sensors declared on active instances. */
	readonly webhooks: WebhookRouter;
	/** Workflow version ids rehydrated into `registry` before `harness.resume()` on boot. */
	readonly rehydratedVersions: readonly WorkflowVersionId[];
	readonly check: (input: CheckWorkflowInput) => CheckReport;
	readonly play: (input: PlayWorkflowInput) => PlayReport;
	readonly deploy: (input: DeployWorkflowInput, context?: Context) => Promise<DeployWorkflowResult>;
	readonly start: (input: StartInstanceInput, context?: Context) => Promise<StartInstanceResult>;
	readonly enqueue: (input: EnqueueInput, context?: Context) => Promise<Committed>;
	readonly settle: (input: SettleInput, context?: Context) => Promise<SignalDelivery>;
	readonly decide: (input: DecideInput, context?: Context) => Promise<SignalDelivery>;
	readonly abort: (input: AbortInput, context?: Context) => Promise<"marked" | "terminal">;
	readonly resolve: (input: ResolveInput, context?: Context) => Promise<Committed>;
	readonly raiseStartLimit: (input: RaiseStartLimitInput, context?: Context) => Promise<Committed>;
	readonly archive: (instanceId: ConversationId, context?: Context) => Promise<StoredInstanceRecord>;
	readonly listInstances: (options?: ListInstancesOptions, context?: Context) => Promise<readonly InstanceSummary[]>;
	readonly listVersions: (context?: Context) => Promise<readonly StoredWorkflowVersion[]>;
	readonly inbox: (context?: Context) => Promise<InboxSnapshot>;
	readonly snapshot: (instanceId: ConversationId, context?: Context) => Promise<InstanceSnapshot | undefined>;
	readonly liveFrames: (instanceId: ConversationId, listener: LiveFrameListener) => () => void;
	readonly liveSessionCount: () => number;
	/** Returns the count of currently running manifest-declared ingress sensors. */
	readonly activeIngressCount: () => number;
	readonly watchChanges: (listener: () => void) => () => void;
	/** Waits until no active/ready Pi Durable task is running (sleeping/blocked tasks do not hold this). */
	readonly waitUntilQuiescent: (context?: Context) => Promise<void>;
	readonly close: (context?: Context) => Promise<void>;
};

type CompiledWorkflow = {
	readonly version: StoredWorkflowVersion;
	readonly lowered: LoweredNet;
	readonly runtime: Runtime;
	readonly extensionName: string;
};

type RuntimeEnvironment = {
	readonly harness: Harness;
	readonly registry: Registry;
	readonly artifacts: ArtifactStore;
	readonly driverRegistry: DriverRegistry;
	readonly ingressRegistry: IngressRegistry;
	readonly webhooks: WebhookRouter;
	readonly ingressManager: InternalInstanceIngressManager;
	readonly closeController: AbortController;
	readonly pendingStarts: Set<Promise<unknown>>;
	readonly shutdownRollbackErrors: unknown[];
	readonly policy: SelectionPolicy;
	readonly clock: Clock;
	readonly nonce: NonceSource;
	readonly defaultStartLimit: number;
	readonly agentPort?: AgentPort;
	readonly shellRunner?: ShellRunner;
};

type WakeScheduler = {
	readonly onWake: (wake: Wake) => void;
	readonly bindHarness: (harness: Harness) => void;
	readonly armCurrent: () => void;
	readonly stop: () => void;
	readonly waiters: Set<() => void>;
};

const EMPTY_CATALOG: WorkflowCatalogState = { versions: {}, latest: {}, instances: {} };
const DEFAULT_CHECK_MAX_STATES = 10_000;

/**
 * Opens a `PetrusHost`, recompiling and registering every workflow version that has active instances
 * or live tasks **before** calling `harness.resume()` so restart/crash recovery has zero `missing_task`.
 */
export async function openPetrusHost(
	options: OpenPetrusHostOptions,
	context: Context = BACKGROUND_CONTEXT,
): Promise<PetrusHost> {
	validateDocumentRetentionMs(options.documentRetentionMs);
	const opened = await resolveHostStorage(options, context);
	try {
		return await bootHostWithStorage(options, opened, context);
	} catch (error) {
		try {
			await opened.close(withoutAbortSignal(context));
		} catch (rollbackError) {
			throw new AggregateError([error, rollbackError], "host open and storage rollback failed", {
				cause: rollbackError,
			});
		}
		throw error;
	}
}

function validateDocumentRetentionMs(value: number | undefined): void {
	if (value === undefined) {
		return;
	}
	if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
		throw new RangeError(`documentRetentionMs must be a nonnegative safe integer, got ${String(value)}`);
	}
}

function throwIfAborted(context: Context): void {
	if (context.abortSignal?.aborted === true) {
		throw abortReasonError(context.abortSignal.reason);
	}
}

async function resolveHostStorage(
	options: OpenPetrusHostOptions,
	context: Context,
): Promise<{
	readonly storage: Storage;
	readonly store: Store | undefined;
	readonly close: (ctx: Context) => Promise<void>;
}> {
	if (options.storage !== undefined && options.sqlitePath !== undefined) {
		throw new Error("openPetrusHost accepts either sqlitePath or storage, not both");
	}
	if (options.sqlitePath !== undefined) {
		const opened: OpenedHostStorage = await openHostStorage(sqliteOptions(options, options.sqlitePath), context);
		return { storage: opened.storage, store: opened.store, close: opened.close };
	}
	if (options.storage !== undefined) {
		return { storage: options.storage, store: options.store, close: () => Promise.resolve() };
	}
	throw new Error("openPetrusHost requires either sqlitePath or storage");
}

function sqliteOptions(options: OpenPetrusHostOptions, sqlitePath: string): OpenHostStorageOptions {
	return {
		sqlitePath,
		...(options.owner !== undefined ? { owner: options.owner } : {}),
		...(options.lockName !== undefined ? { lockName: options.lockName } : {}),
		...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
		...(options.acquireLock !== undefined ? { acquireLock: options.acquireLock } : {}),
	};
}

function adaptDurableTimer(setTimer: SetTimer): DurableSetTimer {
	return (callback, delayMs, timerOptions) => {
		if (timerOptions.background) {
			return undefined;
		}
		return setTimer(callback, delayMs);
	};
}

function createWakeScheduler(clock: Clock, setTimer: SetTimer): WakeScheduler {
	const waiters = new Set<() => void>();
	let harnessRef: Harness | undefined;
	let wakeTimer: (() => void) | undefined;
	let stopped = false;

	const disarm = (): void => {
		wakeTimer?.();
		wakeTimer = undefined;
	};

	const armForTarget = (targetAt: number): void => {
		const remaining = Math.max(0, targetAt - clock.now());
		const sliceMs = Math.min(remaining, MAX_TIMER_SLICE_MS);
		wakeTimer = setTimer(() => {
			wakeTimer = undefined;
			if (stopped) {
				return;
			}
			if (clock.now() < targetAt) {
				armForTarget(targetAt);
				return;
			}
			harnessRef?.resume();
		}, sliceMs);
	};

	const onWake = (wake: Wake): void => {
		disarm();
		if (!wake.active) {
			flushQuiescentWaiters(waiters);
		}
		if (!stopped && wake.at !== undefined) {
			armForTarget(wake.at);
		}
	};

	return {
		onWake,
		bindHarness: (harness) => {
			harnessRef = harness;
		},
		armCurrent: () => {
			if (harnessRef !== undefined) {
				onWake(harnessRef.wake());
			}
		},
		stop: () => {
			stopped = true;
			disarm();
			flushQuiescentWaiters(waiters);
		},
		waiters,
	};
}

async function bootHostWithStorage(
	options: OpenPetrusHostOptions,
	opened: {
		readonly storage: Storage;
		readonly store: Store | undefined;
		readonly close: (ctx: Context) => Promise<void>;
	},
	context: Context,
): Promise<PetrusHost> {
	const registry = buildInitialRegistry(options.extraExtensions);
	const scheduler = createWakeScheduler(options.clock, options.setTimer);
	const harness = await DurableHarness.open(
		opened.storage,
		buildHarnessOptions(options, registry, scheduler.onWake),
		context,
	);
	scheduler.bindHarness(harness);
	try {
		return await initializeAndResumeHost(options, opened, harness, registry, scheduler, context);
	} catch (error) {
		const rollbackErrors: unknown[] = [];
		runSyncStage(() => {
			scheduler.stop();
		}, rollbackErrors);
		await runAsyncStage(() => harness.close(withoutAbortSignal(context)), rollbackErrors);
		if (rollbackErrors.length > 0) {
			throw new AggregateError([error, ...rollbackErrors], "host boot and rollback failed", { cause: error });
		}
		throw error;
	}
}

function flushQuiescentWaiters(waiters: Set<() => void>): void {
	for (const resolveWaiter of [...waiters]) {
		resolveWaiter();
	}
	waiters.clear();
}

function buildInitialRegistry(extraExtensions: readonly Extension[] | undefined): Registry {
	const registry = createRegistry();
	for (const ext of extraExtensions ?? []) {
		registry.install(ext);
	}
	return registry;
}

function buildHarnessOptions(
	options: OpenPetrusHostOptions,
	registry: Registry,
	onWake: (wake: Wake) => void,
): HarnessOptions {
	return {
		models: options.models ?? createModels(),
		registry,
		now: options.clock.now,
		setTimer: adaptDurableTimer(options.setTimer),
		onWake,
		...(options.onReport !== undefined ? { onReport: options.onReport } : {}),
		...(options.documentRetentionMs !== undefined
			? { settings: { documentRetentionMs: options.documentRetentionMs } }
			: {}),
	};
}

async function initializeAndResumeHost(
	options: OpenPetrusHostOptions,
	opened: { readonly store: Store | undefined; readonly close: (ctx: Context) => Promise<void> },
	harness: Harness,
	registry: Registry,
	scheduler: WakeScheduler,
	context: Context,
): Promise<PetrusHost> {
	const env = buildRuntimeEnvironment(options, harness, registry);
	const compiled = new Map<WorkflowVersionId, CompiledWorkflow>();
	const instancesCache = new Map<string, StoredInstanceRecord>();
	const bootPhase = createAbortPhaseScope(context.abortSignal);
	try {
		// Pre-resume rehydration: read catalog and live tasks BEFORE harness.resume().
		const rehydratedVersions = await rehydrateActiveVersions(env, compiled, instancesCache, context);
		throwIfAborted(context);
		await harness.root(context);
		throwIfAborted(context);
		if (options.autoResume !== false) {
			harness.resume();
			scheduler.armCurrent();
		}
		await activateRehydratedInstances(env, compiled, instancesCache, context, bootPhase.signal);
		throwIfAborted(context);
		return assembleHostApi(options, opened, env, compiled, instancesCache, rehydratedVersions, scheduler);
	} catch (error) {
		await rollbackHostBoot(env.ingressManager, bootPhase, error);
		throw error;
	} finally {
		bootPhase.finish();
	}
}

async function rollbackHostBoot(
	ingressManager: InternalInstanceIngressManager,
	bootPhase: AbortPhaseScope,
	error: unknown,
): Promise<void> {
	try {
		const stopping = ingressManager.stopAll();
		bootPhase.abort(error);
		await stopping;
	} catch (rollbackError) {
		throw new AggregateError([error, rollbackError], "host initialization and sensor rollback failed", {
			cause: rollbackError,
		});
	}
}

type PendingReplayEntry = {
	readonly record: StoredInstanceRecord;
	readonly netInstance: NetInstance;
	readonly flush: () => void;
};

async function activateRehydratedInstances(
	env: RuntimeEnvironment,
	compiled: ReadonlyMap<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	context: Context,
	bootSignal: AbortSignal,
): Promise<void> {
	const pendingReplay: PendingReplayEntry[] = [];
	// Pass 1: activate all active instances' sensors (buffered for uninitialized ones) so any conflict fails boot before admission.
	for (const record of instancesCache.values()) {
		if (record.archivedAt === undefined) {
			const pending = await activateOneRehydratedInstance(env, compiled, record, context, bootSignal);
			if (pending !== undefined) {
				pendingReplay.push(pending);
			}
		}
	}
	// Pass 2: admit pending initial tokens for uninitialized instances, then flush each buffered sensor gate.
	for (const entry of pendingReplay) {
		throwIfAborted(context);
		await admitPendingInitialTokens(env, entry.netInstance, entry.record, instancesCache, context);
		entry.flush();
	}
}

async function activateOneRehydratedInstance(
	env: RuntimeEnvironment,
	compiled: ReadonlyMap<WorkflowVersionId, CompiledWorkflow>,
	record: StoredInstanceRecord,
	context: Context,
	bootSignal: AbortSignal,
): Promise<PendingReplayEntry | undefined> {
	throwIfAborted(context);
	const workflow = compiled.get(record.versionId);
	if (workflow === undefined) {
		return undefined;
	}
	const netInstance = workflow.runtime.instance(env.harness, record.instanceId);
	if (record.initialized === false) {
		const flush = await env.ingressManager.startBufferedForInstance(
			record.instanceId,
			workflow.version.ingress,
			netInstance,
			context.abortSignal,
			bootSignal,
		);
		throwIfAborted(context);
		return { record, netInstance, flush };
	}
	await env.ingressManager.startForInstanceWithSignal(
		record.instanceId,
		workflow.version.ingress,
		netInstance,
		context.abortSignal,
		bootSignal,
	);
	throwIfAborted(context);
	return undefined;
}

const policyThrownErrors = new WeakSet<object>();

function wrapSelectionPolicy(policy: SelectionPolicy): SelectionPolicy {
	return (...args) => {
		try {
			return policy(...args);
		} catch (error) {
			if (typeof error === "object" && error !== null) {
				policyThrownErrors.add(error);
			}
			throw error;
		}
	};
}

function isPolicyThrownError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false;
	}
	if (policyThrownErrors.has(error)) {
		return true;
	}
	return error instanceof AggregateError && error.errors.some((item) => isPolicyThrownError(item));
}

function buildRuntimeEnvironment(
	options: OpenPetrusHostOptions,
	harness: Harness,
	registry: Registry,
): RuntimeEnvironment {
	const ingress = buildIngressEnvironment(options, harness);
	return {
		harness,
		registry,
		artifacts: createArtifactStore(harness),
		driverRegistry: options.driverRegistry ?? createDefaultDriverRegistry(),
		...ingress,
		closeController: new AbortController(),
		pendingStarts: new Set(),
		shutdownRollbackErrors: [],
		policy: wrapSelectionPolicy(options.policy ?? definitionOrder),
		clock: options.clock,
		nonce: options.nonce,
		defaultStartLimit: options.defaultStartLimit ?? DEFAULT_START_LIMIT,
		...optionalRuntimePorts(options),
	};
}

function buildIngressEnvironment(
	options: OpenPetrusHostOptions,
	harness: Harness,
): Pick<RuntimeEnvironment, "ingressRegistry" | "webhooks" | "ingressManager"> {
	const ingressRegistry = options.ingressRegistry ?? createDefaultIngressRegistry();
	const webhooks = options.webhooks ?? createWebhookRouter();
	const ingressManager = createScopedIngressManager({
		harness,
		registry: ingressRegistry,
		webhooks,
		clock: options.clock,
		setTimer: options.setTimer,
		bootId: options.nonce(),
		onError: options.onIngressError ?? (() => undefined),
		...optionalIngressSeams(options),
	});
	return { ingressRegistry, webhooks, ingressManager };
}

function optionalIngressSeams(options: OpenPetrusHostOptions): {
	readonly watchDirectory?: WatchDirectory;
	readonly runCommand?: CommandRunner;
} {
	return {
		...(options.watchDirectory !== undefined ? { watchDirectory: options.watchDirectory } : {}),
		...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
	};
}

function optionalRuntimePorts(options: OpenPetrusHostOptions): Pick<RuntimeEnvironment, "agentPort" | "shellRunner"> {
	return {
		...(options.agentPort !== undefined ? { agentPort: options.agentPort } : {}),
		...(options.shellRunner !== undefined ? { shellRunner: options.shellRunner } : {}),
	};
}

async function rehydrateActiveVersions(
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	context: Context,
): Promise<readonly WorkflowVersionId[]> {
	const catalog = (await env.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, context)) ?? EMPTY_CATALOG;
	const inspection = await env.harness.inspect(context);
	seedInstancesCache(catalog, instancesCache);
	const liveConversations = new Set<string>(inspection.tasks.map((task) => String(task.record.conversationId)));
	const versionIds = collectActiveVersionIds(catalog, liveConversations);
	for (const versionId of versionIds) {
		compileStoredVersionOrThrow(env, catalog, versionId, compiled);
	}
	return versionIds;
}

function seedInstancesCache(catalog: WorkflowCatalogState, cache: Map<string, StoredInstanceRecord>): void {
	for (const record of Object.values(catalog.instances)) {
		cache.set(String(record.instanceId), record);
	}
}

function compileStoredVersionOrThrow(
	env: RuntimeEnvironment,
	catalog: WorkflowCatalogState,
	versionId: WorkflowVersionId,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
): void {
	const stored = Object.hasOwn(catalog.versions, versionId) ? catalog.versions[versionId] : undefined;
	if (stored === undefined) {
		throw new Error(`cannot rehydrate missing workflow version ${versionId}`);
	}
	compileAndRegisterWorkflow(env, stored, compiled);
}

function compileAndRegisterWorkflow(
	env: RuntimeEnvironment,
	version: StoredWorkflowVersion,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
): CompiledWorkflow {
	const existing = compiled.get(version.versionId);
	if (existing !== undefined) {
		return existing;
	}
	const lowered = parseLoweredNet(version.pnetSource, version.subFiles);
	const extensionName = workflowExtensionName(version.versionId);
	const bound = bindLoweredNet(lowered, toHandlerBindings(version.bindings), env.driverRegistry, {
		namespace: extensionName,
		clock: env.clock,
		artifacts: env.artifacts,
		...(env.agentPort !== undefined ? { agentPort: env.agentPort } : {}),
		...(env.shellRunner !== undefined ? { shellRunner: env.shellRunner } : {}),
	});
	const runtime = createRuntime({
		name: version.versionId,
		nonce: env.nonce(),
		net: bound.net,
		executions: bound.executions,
		policy: env.policy,
		clock: env.clock,
		startLimit: version.startLimit ?? env.defaultStartLimit,
	});
	installWorkflowExtensions(env.registry, extensionName, runtime, bound.extensions);
	attachDriverValidators(env.harness, bound.executions);
	const entry: CompiledWorkflow = { version, lowered, runtime, extensionName };
	compiled.set(version.versionId, entry);
	return entry;
}

function installWorkflowExtensions(
	registry: Registry,
	extensionName: string,
	runtime: Runtime,
	driverExtensions: readonly Extension[],
): void {
	registry.install(
		defineExtension({
			name: extensionName,
			tasks: [...(runtime.extension.tasks ?? [])],
		}),
	);
	for (const extension of driverExtensions) {
		registry.install(extension);
	}
}

function toHandlerBindings(
	bindings: Readonly<Record<string, DeclarativeDriverBinding>>,
): Record<string, HandlerBinding> {
	return Object.fromEntries(
		Object.entries(bindings).map(([transition, binding]) => [
			transition,
			{ driver: binding.driver, config: binding.config },
		]),
	);
}

function parseLoweredNet(
	pnetSource: string,
	subFiles?: Readonly<Record<string, string>>,
	netFile = "workflow.pnet",
): LoweredNet {
	const readOptions = buildReadNetOptions(netFile, subFiles);
	const parsed = readNet(pnetSource, readOptions);
	if (!parsed.ok) {
		throw new Error(`invalid workflow net: ${parsed.error.map((diag) => diag.message).join("; ")}`);
	}
	return parsed.value;
}

function buildReadNetOptions(netFile: string, subFiles?: Readonly<Record<string, string>>): ReadNetOptions | undefined {
	if (subFiles === undefined) {
		return undefined;
	}
	const normalized = new Map<string, string>(
		Object.entries(subFiles).map(([file, content]) => [normalizeVirtualPath(file), content]),
	);
	return {
		file: normalizeVirtualPath(netFile),
		readFile: (target) => normalized.get(normalizeVirtualPath(target)),
	};
}

function normalizeVirtualPath(path: string): string {
	const cleaned = posix.normalize(path.replaceAll("\\", "/"));
	return cleaned.startsWith("./") ? cleaned.slice(2) : cleaned;
}

function assembleHostApi(
	options: OpenPetrusHostOptions,
	opened: { readonly store: Store | undefined; readonly close: (ctx: Context) => Promise<void> },
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	rehydratedVersions: readonly WorkflowVersionId[],
	scheduler: WakeScheduler,
): PetrusHost {
	const changeListeners = new Set<() => void>();
	const commitObs = env.harness.observeCommits({
		advance: ({ changes }) => {
			if (changes.some(({ type }) => type === "document" || type === "task")) {
				notifyChangeListeners(changeListeners);
			}
		},
		end: () => undefined,
	});
	const liveManager = buildLiveManager(options, env, compiled, instancesCache);
	const ops = createHostOperations(env, compiled, instancesCache);
	let closePromise: Promise<void> | undefined;
	return {
		harness: env.harness,
		registry: env.registry,
		store: opened.store,
		artifacts: env.artifacts,
		webhooks: env.webhooks,
		rehydratedVersions,
		check: runHostCheck,
		play: runHostPlay,
		...ops,
		liveFrames: (instanceId, listener) => liveManager.subscribe(String(instanceId), listener),
		liveSessionCount: () => liveManager.activeCount(),
		activeIngressCount: () => env.ingressManager.activeCount(),
		watchChanges: (listener) => subscribeListener(changeListeners, listener),
		waitUntilQuiescent: (waitContext = BACKGROUND_CONTEXT) =>
			waitForHostQuiescence(env.harness, scheduler.waiters, waitContext),
		close: (closeContext = BACKGROUND_CONTEXT) => {
			closePromise ??= Promise.resolve().then(() =>
				shutdownHost(scheduler, commitObs, liveManager, env, opened.close, withoutAbortSignal(closeContext)),
			);
			return closePromise;
		},
	};
}

async function shutdownHost(
	scheduler: WakeScheduler,
	commitObs: { readonly detach: () => void },
	liveManager: LiveFrameManager,
	env: RuntimeEnvironment,
	closeStorage: (ctx: Context) => Promise<void>,
	context: Context,
): Promise<void> {
	const errors: unknown[] = [];
	if (!env.closeController.signal.aborted) {
		env.closeController.abort(createIngressStopError("host closed"));
	}
	runSyncStage(() => {
		scheduler.stop();
	}, errors);
	runSyncStage(() => {
		commitObs.detach();
	}, errors);
	runSyncStage(() => {
		liveManager.stopAll();
	}, errors);
	await runAsyncStage(() => env.ingressManager.stopAll(), errors);
	await runAsyncStage(() => awaitPendingStartsSet(env.pendingStarts), errors);
	errors.push(...env.shutdownRollbackErrors.splice(0, env.shutdownRollbackErrors.length));
	await runAsyncStage(() => closeHarnessAndStorage(env.harness, closeStorage, context), errors);
	throwCollectedErrors(errors);
}

async function awaitPendingStartsSet(pendingStarts: Set<Promise<unknown>>): Promise<void> {
	while (pendingStarts.size > 0) {
		await Promise.allSettled([...pendingStarts]);
	}
}

function runSyncStage(stage: () => void, errors: unknown[]): void {
	try {
		stage();
	} catch (error) {
		errors.push(error);
	}
}

async function runAsyncStage(stage: () => Promise<void>, errors: unknown[]): Promise<void> {
	try {
		await stage();
	} catch (error) {
		errors.push(error);
	}
}

function throwCollectedErrors(errors: readonly unknown[]): void {
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		throw new AggregateError(errors, "host close failed");
	}
}

async function waitForHostQuiescence(harness: Harness, waiters: Set<() => void>, context: Context): Promise<void> {
	await Promise.resolve();
	while (harness.wake().active) {
		await waitOneWakeCycle(waiters, context);
		await Promise.resolve();
	}
}

function waitOneWakeCycle(waiters: Set<() => void>, context: Context): Promise<void> {
	if (context.abortSignal?.aborted === true) {
		return Promise.reject(abortReasonError(context.abortSignal.reason));
	}
	return new Promise((resolveWait, rejectWait) => {
		const onAbort = (): void => {
			waiters.delete(done);
			rejectWait(abortReasonError(context.abortSignal?.reason));
		};
		const done = (): void => {
			context.abortSignal?.removeEventListener("abort", onAbort);
			resolveWait();
		};
		waiters.add(done);
		context.abortSignal?.addEventListener("abort", onAbort, { once: true });
	});
}

function abortReasonError(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error("aborted");
}

function buildLiveManager(
	options: OpenPetrusHostOptions,
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
): LiveFrameManager {
	return createLiveFrameManager({
		setTimer: options.setTimer,
		idleMs: options.liveIdleMs ?? DEFAULT_LIVE_IDLE_MS,
		resolveTarget: (instanceId) => resolveLiveTarget(env, compiled, instancesCache, instanceId),
	});
}

function handlerVariantsOf(workflow: CompiledWorkflow): Readonly<Record<string, readonly string[]>> {
	return Object.fromEntries(
		workflow.lowered.handlers.map((handler) => [String(handler.id), Object.keys(handler.variants)]),
	);
}

function resolveLiveTarget(
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: string,
): LiveFollowTarget | undefined {
	const record = instancesCache.get(instanceId);
	if (record === undefined) {
		return undefined;
	}
	const workflow = compiled.get(record.versionId);
	if (workflow === undefined) {
		return undefined;
	}
	const netInstance = workflow.runtime.instance(env.harness, record.instanceId);
	return {
		net: workflow.runtime.net,
		handlerVariants: handlerVariantsOf(workflow),
		instance: String(record.instanceId),
		title: `${record.workflowId} (${record.versionId})`,
		source: workflow.version.pnetSource,
		read: () => netInstance.state(BACKGROUND_CONTEXT),
		subscribe: (wake: () => void) => subscribeDocCommits(env.harness, wake),
	};
}

function subscribeDocCommits(harness: Harness, wake: () => void): () => void {
	const obs = harness.observeCommits({
		advance: ({ changes }) => {
			if (changes.some(({ type }) => type === "document")) {
				wake();
			}
		},
		end: () => undefined,
	});
	return () => {
		obs.detach();
	};
}

function runHostCheck(input: CheckWorkflowInput): CheckReport {
	const netFile = input.netFile ?? "workflow.pnet";
	const read = buildReadNetOptions(netFile, input.subFiles);
	return checkNet(input.pnetSource, {
		maxStates: input.maxStates ?? DEFAULT_CHECK_MAX_STATES,
		netFile,
		...(read !== undefined ? { read } : {}),
	});
}

function runHostPlay(input: PlayWorkflowInput): PlayReport {
	const parsed = parsePlay(input.playSource);
	if (parsed.diagnostics.length > 0) {
		return { passed: false, played: 0, diagnostics: parsed.diagnostics };
	}
	const netResult = readNet(input.pnetSource, buildReadNetOptions(input.netFile ?? "workflow.pnet", input.subFiles));
	if (!netResult.ok) {
		return { passed: false, played: 0, diagnostics: netResult.error };
	}
	return runPlay(parsed.document, netResult.value);
}

type HostOperations = Pick<
	PetrusHost,
	| "deploy"
	| "start"
	| "enqueue"
	| "settle"
	| "decide"
	| "abort"
	| "resolve"
	| "raiseStartLimit"
	| "archive"
	| "listInstances"
	| "listVersions"
	| "inbox"
	| "snapshot"
>;

function createHostOperations(
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
): HostOperations {
	const readCatalog = async (context: Context): Promise<WorkflowCatalogState> =>
		(await env.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, context)) ?? EMPTY_CATALOG;

	const resolveCompiledVersion = async (versionId: WorkflowVersionId, context: Context): Promise<CompiledWorkflow> => {
		const cached = compiled.get(versionId);
		if (cached !== undefined) {
			return cached;
		}
		const catalog = await readCatalog(context);
		const stored = Object.hasOwn(catalog.versions, versionId) ? catalog.versions[versionId] : undefined;
		if (stored === undefined) {
			throw new Error(`unknown workflow version ${versionId}`);
		}
		return compileAndRegisterWorkflow(env, stored, compiled);
	};

	const openInstance = async (
		instanceId: ConversationId,
		context: Context,
		allowArchived = false,
	): Promise<{ readonly record: StoredInstanceRecord; readonly instance: NetInstance }> => {
		const record = await findInstanceRecord(readCatalog, instancesCache, instanceId, context);
		if (record === undefined) {
			throw new Error(`unknown instance ${String(instanceId)}`);
		}
		if (!allowArchived && record.archivedAt !== undefined) {
			throw new Error(`instance ${String(instanceId)} is archived`);
		}
		const workflow = await resolveCompiledVersion(record.versionId, context);
		return { record, instance: workflow.runtime.instance(env.harness, record.instanceId) };
	};

	const withInstanceLock = createInstanceMutex();

	return {
		deploy: (input: DeployWorkflowInput, context: Context = BACKGROUND_CONTEXT) =>
			deployWorkflow(env, compiled, input, context),
		start: (input: StartInstanceInput, context: Context = BACKGROUND_CONTEXT) =>
			startInstance(env, readCatalog, resolveCompiledVersion, instancesCache, input, context),
		enqueue: (input: EnqueueInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, async () => {
				const { instance } = await openInstance(input.instanceId, context);
				const batch: Batch = { requestId: input.requestId, tokens: input.tokens };
				return instance.enqueue(batch, context);
			}),
		settle: (input: SettleInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, () =>
				deliverAgentResult(env.harness, input.instanceId, operationId(input.operationId), input.result, context),
			),
		decide: (input: DecideInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, () =>
				deliverHumanDecision(
					env.harness,
					input.instanceId,
					operationId(input.operationId),
					input.decision,
					context,
				),
			),
		abort: (input: AbortInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, async () => {
				const { instance } = await openInstance(input.instanceId, context, true);
				return instance.abort(input.operationId, context);
			}),
		resolve: (input: ResolveInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, async () => {
				const { instance } = await openInstance(input.instanceId, context, true);
				return instance.resolve(input.operationId, input.result, context);
			}),
		raiseStartLimit: (input: RaiseStartLimitInput, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(input.instanceId, async () => {
				const { instance } = await openInstance(input.instanceId, context);
				return instance.raiseStartLimit(input.ceiling, context);
			}),
		archive: (instanceId: ConversationId, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(instanceId, () =>
				archiveInstance(env, openInstance, compiled, instancesCache, instanceId, context),
			),
		listInstances: (options: ListInstancesOptions = {}, context: Context = BACKGROUND_CONTEXT) =>
			listAllInstances(env, readCatalog, openInstance, options, context),
		listVersions: async (context: Context = BACKGROUND_CONTEXT) =>
			Object.values((await readCatalog(context)).versions).sort((left, right) => left.deployedAt - right.deployedAt),
		inbox: (context: Context = BACKGROUND_CONTEXT) => collectInbox(env, readCatalog, openInstance, context),
		snapshot: (instanceId: ConversationId, context: Context = BACKGROUND_CONTEXT) =>
			readInstanceSnapshot(env, readCatalog, instancesCache, openInstance, instanceId, context),
	};
}

function createInstanceMutex(): <T>(instanceId: ConversationId, run: () => Promise<T>) => Promise<T> {
	const tails = new Map<string, Promise<void>>();
	return async <T>(instanceId: ConversationId, run: () => Promise<T>): Promise<T> => {
		const key = String(instanceId);
		const prev = tails.get(key) ?? Promise.resolve();
		let release: (() => void) | undefined;
		const next = new Promise<void>((resolveLock) => {
			release = resolveLock;
		});
		const tail = prev.then(() => next);
		tails.set(key, tail);
		await prev;
		try {
			return await run();
		} finally {
			release?.();
			if (tails.get(key) === tail) {
				tails.delete(key);
			}
		}
	};
}

async function deployWorkflow(
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	input: DeployWorkflowInput,
	context: Context,
): Promise<DeployWorkflowResult> {
	// Validate full compilation (net, driver bindings, ingress kinds, and runtime startLimit) BEFORE committing catalog.
	validateWorkflowCandidate(env, input);
	const deployedAt = env.clock.now();
	const { version, created } = await env.harness.commit((tx) => upsertWorkflowVersion(tx, input, deployedAt), context);
	compileAndRegisterWorkflow(env, version, compiled);
	return {
		workflowId: version.workflowId,
		versionId: version.versionId,
		hash: version.hash,
		created,
		deployedAt: version.deployedAt,
	};
}

function validateWorkflowCandidate(env: RuntimeEnvironment, input: DeployWorkflowInput): void {
	if (input.workflowId.trim() === "") {
		throw new Error("workflowId must be non-empty");
	}
	const lowered = parseLoweredNet(input.pnetSource, input.subFiles);
	const bound = bindLoweredNet(lowered, toHandlerBindings(input.bindings), env.driverRegistry, {
		namespace: `validate:${input.workflowId}`,
		clock: env.clock,
		artifacts: env.artifacts,
		...(env.agentPort !== undefined ? { agentPort: env.agentPort } : {}),
		...(env.shellRunner !== undefined ? { shellRunner: env.shellRunner } : {}),
	});
	createRuntime({
		name: `validate:${input.workflowId}`,
		nonce: env.nonce(),
		net: bound.net,
		executions: bound.executions,
		policy: env.policy,
		clock: env.clock,
		startLimit: input.startLimit ?? env.defaultStartLimit,
	});
	validateDeclaredIngress(env.ingressRegistry, bound.net, lowered, input.ingress);
}

function validateDeclaredIngress(
	registry: IngressRegistry,
	net: Net,
	lowered: LoweredNet,
	ingress: readonly DeclarativeIngressBinding[] | undefined,
): void {
	const placeIds = new Set(net.places.map((p) => p.id));
	const reserved = buildReservedPlaceSet(lowered);
	const seenIds = new Set<string>();
	const webhookPaths = new Set<string>();
	for (const binding of ingress ?? []) {
		assertUniqueSensorId(seenIds, binding.id);
		validateOneIngressBinding(registry, placeIds, reserved, webhookPaths, binding);
	}
}

function assertUniqueSensorId(seenIds: Set<string>, id: string): void {
	if (seenIds.has(id)) {
		throw new Error(`duplicate ingress sensor id in workflow manifest: ${id}`);
	}
	seenIds.add(id);
}

function validateOneIngressBinding(
	registry: IngressRegistry,
	placeIds: ReadonlySet<ReturnType<typeof placeId>>,
	reserved: ReadonlySet<ReturnType<typeof placeId>>,
	webhookPaths: Set<string>,
	binding: DeclarativeIngressBinding,
): void {
	const sensor = registry.get(binding.kind);
	if (sensor === undefined) {
		throw new Error(`unknown ingress sensor kind: ${binding.kind}`);
	}
	const targetPlace = placeId(binding.place);
	if (reserved.has(targetPlace) || !placeIds.has(targetPlace)) {
		throw new Error(`ingress "${binding.id}" targets invalid or reserved place "${binding.place}"`);
	}
	sensor.validateConfig({ ...binding.config, place: binding.place });
	checkDuplicateWebhookPath(binding, webhookPaths);
}

function checkDuplicateWebhookPath(binding: DeclarativeIngressBinding, webhookPaths: Set<string>): void {
	if (binding.kind !== "webhook.http" || typeof binding.config.path !== "string") {
		return;
	}
	const normalized = normalizeWebhookPath(binding.config.path);
	if (webhookPaths.has(normalized)) {
		throw new Error(`duplicate webhook.http path in workflow manifest: ${normalized}`);
	}
	webhookPaths.add(normalized);
}

function startInstance(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	resolveCompiledVersion: (versionId: WorkflowVersionId, context: Context) => Promise<CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	input: StartInstanceInput,
	context: Context,
): Promise<StartInstanceResult> {
	const startContext = withHostCloseSignal(context, env.closeController.signal);
	const started = runStartInstance(env, readCatalog, resolveCompiledVersion, instancesCache, input, startContext);
	env.pendingStarts.add(started);
	return started.finally(() => {
		env.pendingStarts.delete(started);
	});
}

async function runStartInstance(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	resolveCompiledVersion: (versionId: WorkflowVersionId, context: Context) => Promise<CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	input: StartInstanceInput,
	startContext: Context,
): Promise<StartInstanceResult> {
	throwIfAborted(startContext);
	const catalog = await readCatalog(startContext);
	const versionId = resolveStartVersionId(catalog, input);
	const workflow = await resolveCompiledVersion(versionId, startContext);
	if (workflow.version.workflowId !== input.workflowId) {
		throw new Error(
			`version ${versionId} belongs to workflow ${workflow.version.workflowId}, not ${input.workflowId}`,
		);
	}
	const mergedInitial = mergeMarkings(workflow.lowered.initial, input.initialTokens);
	validateInitialTokens(workflow.runtime.net, workflow.lowered, mergedInitial);
	return createAndInitializeInstance(env, workflow, mergedInitial, instancesCache, input, startContext);
}

async function createAndInitializeInstance(
	env: RuntimeEnvironment,
	workflow: CompiledWorkflow,
	mergedInitial: Marking,
	instancesCache: Map<string, StoredInstanceRecord>,
	input: StartInstanceInput,
	startContext: Context,
): Promise<StartInstanceResult> {
	throwIfAborted(startContext);
	const conversation = await env.harness.createConversation({ ownership: { kind: "ownerless" } }, startContext);
	throwIfAborted(startContext);
	const createdAt = env.clock.now();
	const record = buildInitialInstanceRecord(conversation.id, workflow, createdAt, mergedInitial, input);
	await env.harness.commit((tx) => recordInstanceInTx(tx, record), startContext);
	instancesCache.set(String(record.instanceId), record);
	const netInstance = workflow.runtime.instance(env.harness, record.instanceId);
	let admissionStarted = false;
	let admissionCommitted = false;
	try {
		throwIfAborted(startContext);
		// Activate manifest ingress sensors with buffered emissions, admit initial tokens before flushing, then mark initialized.
		await env.ingressManager.startForInstanceWithSignal(
			record.instanceId,
			workflow.version.ingress,
			netInstance,
			startContext.abortSignal,
			undefined,
			record.initialized === false
				? async () => {
						admissionStarted = true;
						admissionCommitted = await enqueuePendingInitialTokens(netInstance, record, startContext);
					}
				: undefined,
		);
		if (record.initialized === false) {
			await markInstanceInitialized(env, record.instanceId, instancesCache, startContext);
		}
		return {
			instanceId: record.instanceId,
			workflowId: record.workflowId,
			versionId: record.versionId,
			createdAt,
		};
	} catch (error) {
		await rollbackIfUncommitted(
			env,
			instancesCache,
			record,
			netInstance,
			admissionStarted,
			admissionCommitted,
			error,
			startContext,
		);
		throw error;
	}
}

function withHostCloseSignal(context: Context, closeSignal: AbortSignal): Context {
	const combined =
		context.abortSignal === undefined ? closeSignal : AbortSignal.any([context.abortSignal, closeSignal]);
	return withAbortSignal(combined, context);
}

function buildInitialInstanceRecord(
	instanceId: ConversationId,
	workflow: CompiledWorkflow,
	createdAt: number,
	mergedInitial: Marking,
	input: StartInstanceInput,
): StoredInstanceRecord {
	const hasInitial = Object.keys(mergedInitial).length > 0;
	const initRequestId = input.requestId ?? `init:${String(instanceId)}`;
	return {
		instanceId,
		workflowId: workflow.version.workflowId,
		versionId: workflow.version.versionId,
		createdAt,
		initialized: !hasInitial,
		...(hasInitial ? { initRequestId, pendingInitialTokens: markingToJsonRecord(mergedInitial) } : {}),
		...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
	};
}

async function admitPendingInitialTokens(
	env: RuntimeEnvironment,
	netInstance: NetInstance,
	record: StoredInstanceRecord,
	instancesCache: Map<string, StoredInstanceRecord>,
	context: Context,
): Promise<void> {
	await enqueuePendingInitialTokens(netInstance, record, context);
	await markInstanceInitialized(env, record.instanceId, instancesCache, context);
}

function resolveInitialBatch(record: StoredInstanceRecord): Batch | undefined {
	const pending = record.pendingInitialTokens;
	if (pending === undefined || Object.keys(pending).length === 0) {
		return undefined;
	}
	return {
		requestId: record.initRequestId ?? `init:${String(record.instanceId)}`,
		tokens: jsonRecordToMarking(pending),
	};
}

async function enqueuePendingInitialTokens(
	netInstance: NetInstance,
	record: StoredInstanceRecord,
	context: Context,
): Promise<boolean> {
	const batch = resolveInitialBatch(record);
	if (batch === undefined) {
		return false;
	}
	await netInstance.enqueue(batch, context);
	return true;
}

async function markInstanceInitialized(
	env: RuntimeEnvironment,
	instanceId: ConversationId,
	instancesCache: Map<string, StoredInstanceRecord>,
	context: Context,
): Promise<void> {
	const updated = await env.harness.commit((tx) => markInstanceInitializedInTx(tx, instanceId), context);
	if (updated !== undefined) {
		instancesCache.set(String(updated.instanceId), updated);
	}
}

function markingToJsonRecord(marking: Marking): Record<string, JsonValue[]> {
	return Object.fromEntries(
		Object.entries(marking).map(([place, tokens]) => [place, tokens.map((token) => tokenToJsonValue(token))]),
	);
}

function jsonRecordToMarking(record: Readonly<Record<string, readonly JsonValue[]>>): Marking {
	return Object.fromEntries(Object.entries(record).map(([place, tokens]) => [placeId(place), tokens]));
}

function tokenToJsonValue(token: Token): JsonValue {
	if (token === null || typeof token !== "object") {
		return token;
	}
	if (Array.isArray(token)) {
		const items: readonly Token[] = token;
		return items.map((item) => tokenToJsonValue(item));
	}
	return Object.fromEntries(Object.entries(token).map(([k, v]) => [k, tokenToJsonValue(v)]));
}

async function rollbackIfUncommitted(
	env: RuntimeEnvironment,
	instancesCache: Map<string, StoredInstanceRecord>,
	record: StoredInstanceRecord,
	netInstance: NetInstance,
	admissionStarted: boolean,
	admissionCommitted: boolean,
	startError: unknown,
	context: Context,
): Promise<void> {
	if (admissionCommitted) {
		return;
	}
	if (admissionStarted && (await shouldPreserveAdmissionRecord(env, netInstance, record, startError, context))) {
		return;
	}
	await rollbackFailedStart(env, instancesCache, record.instanceId, startError, context);
}

async function shouldPreserveAdmissionRecord(
	env: RuntimeEnvironment,
	netInstance: NetInstance,
	record: StoredInstanceRecord,
	startError: unknown,
	context: Context,
): Promise<boolean> {
	if (isPolicyThrownError(startError)) {
		return false;
	}
	const batch = resolveInitialBatch(record);
	if (batch === undefined) {
		return false;
	}
	const expectedKey = tokenKey(batch.tokens);
	const readContext = withAbortSignal(env.closeController.signal, withoutAbortSignal(context));
	try {
		const state = await netInstance.state(readContext);
		return hasMatchingIngress(state.log, batch.requestId, expectedKey);
	} catch (readError) {
		return isSessionFailedError(readError);
	}
}

function isSessionFailedError(error: unknown): boolean {
	return error instanceof Error && error.name === "SessionFailed";
}

function hasMatchingIngress(
	log: readonly { readonly kind: string; readonly requestId?: string; readonly tokens?: Marking }[],
	requestId: string,
	expectedKey: string,
): boolean {
	const entry = log.find((item) => item.kind === "ingress" && item.requestId === requestId);
	return entry?.tokens !== undefined && tokenKey(entry.tokens) === expectedKey;
}

async function rollbackFailedStart(
	env: RuntimeEnvironment,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	startError: unknown,
	context: Context,
): Promise<void> {
	const rollbackErrors: unknown[] = [];
	await runAsyncStage(() => env.ingressManager.stopForInstance(instanceId), rollbackErrors);
	instancesCache.delete(String(instanceId));
	await runAsyncStage(
		() => env.harness.commit((tx) => removeInstanceInTx(tx, instanceId), withoutAbortSignal(context)),
		rollbackErrors,
	);
	if (rollbackErrors.length > 0) {
		const aggregate = new AggregateError([startError, ...rollbackErrors], "instance start and rollback failed", {
			cause: startError,
		});
		if (env.closeController.signal.aborted) {
			env.shutdownRollbackErrors.push(aggregate);
		}
		throw aggregate;
	}
}

function validateInitialTokens(net: Net, lowered: LoweredNet, marking: Marking): void {
	const places = new Map(net.places.map((p) => [p.id, p]));
	const reserved = buildReservedPlaceSet(lowered);
	for (const [rawPlace, tokens] of Object.entries(marking)) {
		const id = placeId(rawPlace);
		validatePlaceTokens(places.get(id), reserved.has(id), id, tokens);
	}
}

function buildReservedPlaceSet(lowered: LoweredNet): ReadonlySet<ReturnType<typeof placeId>> {
	const reserved = new Set<ReturnType<typeof placeId>>();
	for (const handler of lowered.handlers) {
		reserved.add(busyPlaceId(handler.id));
		reserved.add(resultPlaceId(handler.id));
	}
	return reserved;
}

function validatePlaceTokens(
	place: Net["places"][number] | undefined,
	isReserved: boolean,
	id: ReturnType<typeof placeId>,
	tokens: readonly Token[],
): void {
	if (isReserved) {
		throw new Error(`initial tokens cannot target reserved place ${id}`);
	}
	if (place === undefined) {
		throw new Error(`initial tokens reference unknown place ${id}`);
	}
	for (const token of tokens) {
		if (!place.colourSet.contains(token)) {
			throw new Error(`token ${JSON.stringify(token)} is not valid for place ${id} (${place.colourSet.name})`);
		}
	}
}

function resolveStartVersionId(catalog: WorkflowCatalogState, input: StartInstanceInput): WorkflowVersionId {
	if (input.versionId !== undefined) {
		return input.versionId;
	}
	const latest = Object.hasOwn(catalog.latest, input.workflowId) ? catalog.latest[input.workflowId] : undefined;
	if (latest === undefined) {
		throw new Error(`workflow ${input.workflowId} is not deployed`);
	}
	return workflowVersionId(latest);
}

function mergeMarkings(base: Marking, extra: Marking | undefined): Marking {
	if (extra === undefined) {
		return base;
	}
	const combined: Record<string, Token[]> = {};
	appendMarkingEntries(combined, base);
	appendMarkingEntries(combined, extra);
	return combined;
}

function appendMarkingEntries(target: Record<string, Token[]>, source: Marking): void {
	for (const [place, tokens] of Object.entries(source)) {
		const id = placeId(place);
		const list = target[id] ?? [];
		list.push(...tokens);
		target[id] = list;
	}
}

async function archiveInstance(
	env: RuntimeEnvironment,
	openInstance: OpenInstanceFn,
	compiled: ReadonlyMap<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	context: Context,
): Promise<StoredInstanceRecord> {
	const { record, instance } = await openInstance(instanceId, context, true);
	if (record.archivedAt !== undefined) {
		return record;
	}
	await assertArchivable(env.harness, instance, instanceId, context);
	await env.ingressManager.stopForInstance(instanceId);
	try {
		await assertArchivable(env.harness, instance, instanceId, context);
	} catch (error) {
		const workflow = compiled.get(record.versionId);
		await env.ingressManager.startForInstance(instanceId, workflow?.version.ingress, instance).catch(() => undefined);
		throw error;
	}
	const archivedAt = env.clock.now();
	const updated = await env.harness.commit((tx) => archiveInstanceInTx(tx, instanceId, archivedAt), context);
	if (updated === undefined) {
		throw new Error(`unknown instance ${String(instanceId)}`);
	}
	instancesCache.set(String(updated.instanceId), updated);
	return updated;
}

async function assertArchivable(
	harness: Harness,
	instance: NetInstance,
	instanceId: ConversationId,
	context: Context,
): Promise<void> {
	const [budget, inFlight, pending, inspection] = await Promise.all([
		instance.budget(context),
		instance.inFlight(context),
		listPendingOps(harness, instanceId, context),
		harness.inspect(context),
	]);
	if (budget.paused) {
		throw new Error(
			`cannot archive paused instance ${String(instanceId)} (start limit ${String(budget.ceiling)} reached); raiseStartLimit first`,
		);
	}
	const hasLiveTasks = inspection.tasks.some((task) => task.record.conversationId === instanceId);
	if (inFlight.length > 0 || pending.length > 0 || hasLiveTasks) {
		throw new Error(
			`cannot archive active instance ${String(instanceId)} with in-flight or pending operations; settle or abort/resolve first`,
		);
	}
}

async function findInstanceRecord(
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	context: Context,
): Promise<StoredInstanceRecord | undefined> {
	const catalog = await readCatalog(context);
	const key = String(instanceId);
	const stored = Object.hasOwn(catalog.instances, key) ? catalog.instances[key] : undefined;
	if (stored !== undefined) {
		instancesCache.set(key, stored);
	}
	return stored;
}

type OpenInstanceFn = (
	instanceId: ConversationId,
	context: Context,
	allowArchived?: boolean,
) => Promise<{ readonly record: StoredInstanceRecord; readonly instance: NetInstance }>;

async function listAllInstances(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	openInstance: OpenInstanceFn,
	options: ListInstancesOptions,
	context: Context,
): Promise<readonly InstanceSummary[]> {
	const catalog = await readCatalog(context);
	const matching = Object.values(catalog.instances).filter((record) => matchesInstanceFilter(record, options));
	const summaries: InstanceSummary[] = [];
	for (const record of matching) {
		const { instance } = await openInstance(record.instanceId, context, true);
		summaries.push(await summarizeInstance(env.harness, record, instance, context));
	}
	return summaries.sort((left, right) => left.createdAt - right.createdAt);
}

function matchesInstanceFilter(record: StoredInstanceRecord, options: ListInstancesOptions): boolean {
	if (options.includeArchived !== true && record.archivedAt !== undefined) {
		return false;
	}
	return options.workflowId === undefined || record.workflowId === options.workflowId;
}

async function summarizeInstance(
	harness: Harness,
	record: StoredInstanceRecord,
	instance: NetInstance,
	context: Context,
): Promise<InstanceSummary> {
	const [budget, inFlight, pending] = await Promise.all([
		instance.budget(context),
		instance.inFlight(context),
		listPendingOps(harness, record.instanceId, context),
	]);
	return {
		instanceId: record.instanceId,
		workflowId: record.workflowId,
		versionId: record.versionId,
		createdAt: record.createdAt,
		...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
		budget,
		inFlightCount: inFlight.length,
		pendingCount: pending.length,
	};
}

async function collectInbox(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	openInstance: OpenInstanceFn,
	context: Context,
): Promise<InboxSnapshot> {
	const catalog = await readCatalog(context);
	const inspection = await env.harness.inspect(context);
	const liveOpsByConversation = groupLiveOpsByConversation(inspection.tasks);
	const active = Object.values(catalog.instances).filter((record) => record.archivedAt === undefined);
	const pendingOps: InboxPendingItem[] = [];
	const faultedOps: FaultedOperationItem[] = [];
	const pausedBudgets: PausedBudgetItem[] = [];
	for (const record of active) {
		await collectInstanceInbox(
			env.harness,
			openInstance,
			record,
			liveOpsByConversation,
			{ pendingOps, faultedOps, pausedBudgets },
			context,
		);
	}
	return { pendingOps, faultedOps, pausedBudgets };
}

function groupLiveOpsByConversation(
	tasks: readonly {
		readonly record: { readonly conversationId: ConversationId; readonly input: JsonValue };
		readonly state: { readonly kind: string };
	}[],
): ReadonlyMap<string, ReadonlySet<string>> {
	const map = new Map<string, Set<string>>();
	for (const task of tasks) {
		const opId = extractTaskOperationId(task.record.input);
		const convKey = String(task.record.conversationId);
		if (task.state.kind !== "blocked" && opId !== undefined) {
			const set = map.get(convKey) ?? new Set<string>();
			set.add(opId);
			map.set(convKey, set);
		}
	}
	return map;
}

function extractTaskOperationId(input: JsonValue): string | undefined {
	if (!isJsonObject(input)) {
		return undefined;
	}
	return typeof input.id === "string" && input.id !== "" ? input.id : undefined;
}

function isJsonObject(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function collectInstanceInbox(
	harness: Harness,
	openInstance: OpenInstanceFn,
	record: StoredInstanceRecord,
	liveOpsByConversation: ReadonlyMap<string, ReadonlySet<string>>,
	acc: {
		readonly pendingOps: InboxPendingItem[];
		readonly faultedOps: FaultedOperationItem[];
		readonly pausedBudgets: PausedBudgetItem[];
	},
	context: Context,
): Promise<void> {
	const { instance } = await openInstance(record.instanceId, context);
	const [pending, inFlight, budget] = await Promise.all([
		listPendingOps(harness, record.instanceId, context),
		instance.inFlight(context),
		instance.budget(context),
	]);
	for (const op of pending) {
		acc.pendingOps.push({ ...op, workflowId: record.workflowId, versionId: record.versionId });
	}
	if (budget.paused) {
		acc.pausedBudgets.push({
			instanceId: record.instanceId,
			workflowId: record.workflowId,
			versionId: record.versionId,
			budget,
		});
	}
	const liveOpIds = liveOpsByConversation.get(String(record.instanceId));
	appendFaultedOps(record, inFlight, pending, liveOpIds, acc.faultedOps);
}

function appendFaultedOps(
	record: StoredInstanceRecord,
	inFlight: readonly Operation[],
	pending: readonly PendingOp[],
	liveOpIds: ReadonlySet<string> | undefined,
	target: FaultedOperationItem[],
): void {
	const pendingIds = new Set<string>(pending.map((op) => op.operationId));
	for (const op of inFlight) {
		if (!pendingIds.has(op.id) && liveOpIds?.has(op.id) !== true) {
			target.push({
				instanceId: record.instanceId,
				workflowId: record.workflowId,
				versionId: record.versionId,
				operationId: op.id,
				transition: op.transition,
				binding: op.binding,
			});
		}
	}
}

async function readInstanceSnapshot(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	instancesCache: Map<string, StoredInstanceRecord>,
	openInstance: OpenInstanceFn,
	instanceId: ConversationId,
	context: Context,
): Promise<InstanceSnapshot | undefined> {
	const record = await findInstanceRecord(readCatalog, instancesCache, instanceId, context);
	if (record === undefined) {
		return undefined;
	}
	const { instance } = await openInstance(instanceId, context, true);
	const [state, budget, inFlight, pendingOps] = await Promise.all([
		instance.state(context),
		instance.budget(context),
		instance.inFlight(context),
		listPendingOps(env.harness, instanceId, context),
	]);
	return {
		instanceId: record.instanceId,
		workflowId: record.workflowId,
		versionId: record.versionId,
		createdAt: record.createdAt,
		...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
		state,
		budget,
		inFlight,
		pendingOps,
	};
}

function subscribeListener(set: Set<() => void>, listener: () => void): () => void {
	set.add(listener);
	return () => {
		set.delete(listener);
	};
}

function notifyChangeListeners(listeners: ReadonlySet<() => void>): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			// Isolate host commit observers from listener errors.
		}
	}
}

async function closeHarnessAndStorage(
	harness: Harness,
	closeStorage: (ctx: Context) => Promise<void>,
	context: Context,
): Promise<void> {
	try {
		await harness.close(context);
	} finally {
		await closeStorage(context);
	}
}
