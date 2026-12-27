import { posix } from "node:path";
import type { Store } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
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
	cloneJsonIterative,
	createArtifactStore,
	createDefaultDriverRegistry,
	deliverAgentResult,
	deliverHumanDecision,
	listPendingOps,
	operationId,
	withdrawQueuedAgent,
} from "@petrus/drivers";
import type { CheckReport } from "@petrus/net-check";
import { checkNet } from "@petrus/net-check";
import type { PlayReport } from "@petrus/net-play";
import { parsePlay, runPlay } from "@petrus/net-play";
import type { LoweredNet, ReadNetOptions } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import type { Marking, Net, SelectionPolicy, Token } from "@petrus/petri-net";
import { definitionOrder, isSourceTransition, markingProblems, placeId, transitionId } from "@petrus/petri-net";
import type {
	ActiveFiring,
	Clock,
	CompletedFiring,
	HandlerResult,
	NetInstance,
	NetInstanceSnapshot,
	Runtime,
	SchedulingStatus,
	SourceEvent,
	StartBudget,
} from "@petrus/runtime";
import { BrokenNetInstance, createRuntime, readStableInstance } from "@petrus/runtime";
import type { ScopedDeliveryResult } from "./delivery.ts";
import {
	assertAllowedKeys,
	isPlainObject,
	commitScopedDelivery,
	detachScopedDeliveryRequest,
	hostIntegrationScope,
	lookupArchivedDeliveryReceipt,
} from "./delivery.ts";
import type { MaterializedRevision, RevisionPage, RevisionStore } from "./revision-store.ts";
import type { StoredInstanceRecord, StoredWorkflowVersion, WorkflowCatalogState } from "./catalog.ts";
import {
	archiveInstanceInTx,
	cloneStoredVersion,
	collectActiveVersionIds,
	DeliveryReceiptsDoc,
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
	/** Injected timer seam for `followInstance` idle teardown, ingress sensors, and Durable sleeps. */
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
	readonly agentPort?: AgentPort & { readonly attach?: (harness: Harness) => void };
	/** Optional `ShellRunner` injected into `shell` drivers. */
	readonly shellRunner?: ShellRunner;
	/** Extra Pi Durable extensions installed before `harness.resume()` (e.g. Pi agent bridge). */
	readonly extraExtensions?: readonly Extension[];
	/** Default authored start limit per instance (defaults to 500). */
	readonly defaultStartLimit?: number;
	/** Idle delay (ms) before stopping an unobserved `followInstance` session (defaults to 30000). */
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

/** Input for delivering ordered host source events into a running instance with scoped deduplication. */
export type DeliverInput = {
	readonly instanceId: ConversationId;
	readonly integration?: string | undefined;
	readonly deliveryKey: string;
	readonly events: readonly SourceEvent[];
	readonly contentKey?: JsonValue | undefined;
};

/** Input for replacing a missing or terminal scheduling task fenced by expected task ID. */
export type RetrySchedulingInput = {
	readonly instanceId: ConversationId;
	readonly expectedTaskId: number;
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
	readonly transition: ActiveFiring["transition"];
	readonly binding: ActiveFiring["binding"];
};

/** One active instance paused at its authored start ceiling. */
export type PausedBudgetItem = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly budget: StartBudget;
};

/** One active instance whose durable scheduler task is faulted or registry-blocked. */
export type SchedulingFaultItem = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly status: Extract<SchedulingStatus, { readonly status: "faulted" | "blocked" }>;
};

/** One active instance whose persisted runtime/scheduler state failed invariant validation during inbox inspection. */
export type BrokenInstanceItem = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly message: string;
};

/** Aggregated operator inbox across active instances (`PendingOpsDoc` + faulted ops + scheduling faults + paused budgets + broken instances). */
export type InboxSnapshot = {
	readonly pendingOps: readonly InboxPendingItem[];
	readonly faultedOps: readonly FaultedOperationItem[];
	readonly pausedBudgets: readonly PausedBudgetItem[];
	readonly schedulingFaults: readonly SchedulingFaultItem[];
	readonly brokenInstances: readonly BrokenInstanceItem[];
};

/** Complete committed snapshot of one workflow instance. */
export type InstanceSnapshot = {
	readonly instanceId: ConversationId;
	readonly workflowId: string;
	readonly versionId: WorkflowVersionId;
	readonly createdAt: number;
	readonly archivedAt?: number;
	readonly state: NetInstanceSnapshot;
	readonly budget: StartBudget;
	readonly inFlight: readonly ActiveFiring[];
	readonly pendingOps: readonly PendingOp[];
	readonly scheduling: SchedulingStatus;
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
	readonly deliver: (input: DeliverInput, context?: Context) => Promise<ScopedDeliveryResult>;
	readonly retryScheduling: (input: RetrySchedulingInput, context?: Context) => Promise<number>;
	readonly listRevisions: (
		instanceId: ConversationId,
		options?: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
		context?: Context,
	) => Promise<RevisionPage>;
	readonly readRevision: (instanceId: ConversationId, seq: number, context?: Context) => Promise<MaterializedRevision>;
	readonly settle: (input: SettleInput, context?: Context) => Promise<SignalDelivery>;
	readonly decide: (input: DecideInput, context?: Context) => Promise<SignalDelivery>;
	readonly abort: (input: AbortInput, context?: Context) => Promise<"marked" | "terminal">;
	readonly resolve: (input: ResolveInput, context?: Context) => Promise<CompletedFiring>;
	readonly raiseStartLimit: (input: RaiseStartLimitInput, context?: Context) => Promise<StartBudget>;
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
	readonly revisionStore: RevisionStore | undefined;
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
	readonly revisionStore: RevisionStore | undefined;
	readonly close: (ctx: Context) => Promise<void>;
}> {
	if (options.storage !== undefined && options.sqlitePath !== undefined) {
		throw new Error("openPetrusHost accepts either sqlitePath or storage, not both");
	}
	if (options.sqlitePath !== undefined) {
		const opened: OpenedHostStorage = await openHostStorage(sqliteOptions(options, options.sqlitePath), context);
		return {
			storage: opened.storage,
			store: opened.store,
			revisionStore: opened.revisionStore,
			close: opened.close,
		};
	}
	if (options.storage !== undefined) {
		return {
			storage: options.storage,
			store: options.store,
			revisionStore: undefined,
			close: () => Promise.resolve(),
		};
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

function createWakeScheduler(clock: Clock, setTimer: SetTimer, initiallyPaused: boolean): WakeScheduler {
	const waiters = new Set<() => void>();
	let harnessRef: Harness | undefined;
	let wakeTimer: (() => void) | undefined;
	let stopped = false;

	const disarm = (): void => {
		wakeTimer?.();
		wakeTimer = undefined;
	};

	const wakeIfRunning = async (harness: Harness): Promise<void> => {
		if (initiallyPaused && (await harness.inspect(BACKGROUND_CONTEXT)).scheduling !== "running") return;
		if (!stopped) harness.resume();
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
			if (harnessRef !== undefined) void wakeIfRunning(harnessRef).catch(() => undefined);
		}, sliceMs);
	};

	const onWake = (wake: Wake): void => {
		disarm();
		if (!wake.active) {
			flushQuiescentWaiters(waiters);
		}
		if (harnessRef !== undefined && !stopped && wake.at !== undefined) {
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
		readonly revisionStore: RevisionStore | undefined;
		readonly close: (ctx: Context) => Promise<void>;
	},
	context: Context,
): Promise<PetrusHost> {
	const registry = buildInitialRegistry(options.extraExtensions);
	const scheduler = createWakeScheduler(options.clock, options.setTimer, options.autoResume === false);
	const harness = await DurableHarness.open(
		opened.storage,
		buildHarnessOptions(options, registry, scheduler.onWake),
		context,
	);
	try {
		options.agentPort?.attach?.(harness);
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
	opened: {
		readonly store: Store | undefined;
		readonly revisionStore: RevisionStore | undefined;
		readonly close: (ctx: Context) => Promise<void>;
	},
	harness: Harness,
	registry: Registry,
	scheduler: WakeScheduler,
	context: Context,
): Promise<PetrusHost> {
	const env = buildRuntimeEnvironment(options, harness, registry, opened.revisionStore);
	const compiled = new Map<WorkflowVersionId, CompiledWorkflow>();
	const instancesCache = new Map<string, StoredInstanceRecord>();
	const bootPhase = createAbortPhaseScope(context.abortSignal);
	try {
		// Pre-resume rehydration: read catalog and live tasks BEFORE harness.resume().
		const rehydratedVersions = await rehydrateActiveVersions(env, compiled, instancesCache, context);
		throwIfAborted(context);
		await harness.root(context);
		throwIfAborted(context);
		// A recovered deadline must not run a bridge before its workflow validators are installed.
		scheduler.bindHarness(harness);
		if (options.autoResume !== false) harness.resume();
		scheduler.armCurrent();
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
	const netInstance = managedInstance(workflow.runtime, env.harness, record.instanceId);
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

function buildRuntimeEnvironment(
	options: OpenPetrusHostOptions,
	harness: Harness,
	registry: Registry,
	revisionStore: RevisionStore | undefined,
): RuntimeEnvironment {
	const ingress = buildIngressEnvironment(options, harness);
	return {
		harness,
		registry,
		revisionStore,
		artifacts: createArtifactStore(harness),
		driverRegistry: options.driverRegistry ?? createDefaultDriverRegistry(),
		...ingress,
		closeController: new AbortController(),
		pendingStarts: new Set(),
		shutdownRollbackErrors: [],
		policy: options.policy ?? definitionOrder,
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
	await checkReopenedSchedulers(env, compiled, instancesCache, context);
	return versionIds;
}

async function checkReopenedSchedulers(
	env: RuntimeEnvironment,
	compiled: ReadonlyMap<WorkflowVersionId, CompiledWorkflow>,
	instances: ReadonlyMap<string, StoredInstanceRecord>,
	context: Context,
): Promise<void> {
	for (const record of instances.values()) {
		if (!matchesInstanceFilter(record, {})) continue;
		throwIfAborted(context);
		const workflow = compiled.get(record.versionId);
		if (workflow === undefined) continue;
		try {
			await managedInstance(workflow.runtime, env.harness, record.instanceId).scheduling(context);
		} catch (error) {
			// A broken instance stays visible in the inbox. Storage failures must still stop host startup.
			throwIfAborted(context);
			requireLocalInstanceError(error);
		}
	}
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
		requireInitialization: true,
		graphVersion: version.versionId,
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
	// Changing the registry can block or unblock a task without a commit.
	const unsubscribeRegistry = env.registry.subscribe(() => {
		notifyChangeListeners(changeListeners);
	});
	const detach = (): void => {
		unsubscribeRegistry();
		commitObs.detach();
	};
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
				shutdownHost(scheduler, detach, liveManager, env, opened.close, withoutAbortSignal(closeContext)),
			);
			return closePromise;
		},
	};
}

async function shutdownHost(
	scheduler: WakeScheduler,
	detachObservers: () => void,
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
	runSyncStage(detachObservers, errors);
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

function findLiveRecordAndWorkflow(
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: string,
): { readonly record: StoredInstanceRecord; readonly workflow: CompiledWorkflow } | undefined {
	const record = instancesCache.get(instanceId);
	if (record === undefined || record.initialized === false || String(record.instanceId) !== instanceId) {
		return undefined;
	}
	const workflow = compiled.get(record.versionId);
	return workflow === undefined ? undefined : { record, workflow };
}

function resolveLiveTarget(
	env: RuntimeEnvironment,
	compiled: Map<WorkflowVersionId, CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: string,
): LiveFollowTarget | undefined {
	const found = findLiveRecordAndWorkflow(compiled, instancesCache, instanceId);
	if (found === undefined) {
		return undefined;
	}
	const { record, workflow } = found;
	const netInstance = managedInstance(workflow.runtime, env.harness, record.instanceId);
	const fallbackBudget: StartBudget = {
		ceiling: workflow.version.startLimit ?? env.defaultStartLimit,
		used: 0,
		paused: false,
	};
	const revisionStore = env.revisionStore;
	return {
		net: workflow.runtime.net,
		instance: String(record.instanceId),
		title: `${record.workflowId} (${record.versionId})`,
		source: workflow.version.pnetSource,
		graphVersion: record.versionId,
		read: async () => ({ snapshot: await netInstance.state(BACKGROUND_CONTEXT) }),
		...(revisionStore !== undefined
			? {
					readSince: (afterSeq) =>
						revisionStore.readRevisionsSince(
							record.instanceId,
							afterSeq,
							200,
							fallbackBudget,
							BACKGROUND_CONTEXT,
						),
				}
			: {}),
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
	| "deliver"
	| "retryScheduling"
	| "listRevisions"
	| "readRevision"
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
		allowUninitialized = false,
	): Promise<{
		readonly record: StoredInstanceRecord;
		readonly instance: NetInstance;
		readonly workflow: CompiledWorkflow;
	}> => {
		const record = assertOpenableInstance(
			await findInstanceRecord(readCatalog, instancesCache, instanceId, context),
			instanceId,
			allowArchived,
			allowUninitialized,
		);
		const workflow = await resolveCompiledVersion(record.versionId, context);
		return { record, instance: managedInstance(workflow.runtime, env.harness, record.instanceId), workflow };
	};

	const withInstanceLock = createInstanceMutex();

	return {
		deploy: async (input: DeployWorkflowInput, context: Context = BACKGROUND_CONTEXT) =>
			deployWorkflow(env, compiled, detachDeployInput(input), context),
		start: async (input: StartInstanceInput, context: Context = BACKGROUND_CONTEXT) =>
			startInstance(
				env,
				readCatalog,
				resolveCompiledVersion,
				instancesCache,
				withInstanceLock,
				detachStartInput(input),
				context,
			),
		deliver: async (input: DeliverInput, context: Context = BACKGROUND_CONTEXT) => {
			assertValidDeliverInputShape(input);
			const instanceId = input.instanceId;
			const rawIntegration = resolveHostIntegrationName(input.integration);
			const detached = detachScopedDeliveryRequest({
				integration: hostIntegrationScope(rawIntegration),
				deliveryKey: input.deliveryKey,
				events: input.events,
				contentKey: input.contentKey,
			});
			return withInstanceLock(instanceId, async () => {
				const record = await findInstanceRecord(readCatalog, instancesCache, instanceId, context);
				if (record !== undefined && record.initialized !== false && record.archivedAt !== undefined) {
					return lookupArchivedDeliveryReceipt(env.harness, instanceId, detached, context);
				}
				const { instance } = await openInstance(instanceId, context);
				return commitScopedDelivery(env.harness, instanceId, instance, detached, context);
			});
		},
		retryScheduling: (input: RetrySchedulingInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const expectedTaskId = input.expectedTaskId;
			return withInstanceLock(instanceId, async () => {
				assertPositiveSafeTaskId(expectedTaskId);
				const { instance } = await openInstance(instanceId, context, false);
				// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- validated positive safe integer TaskId.
				return instance.retryScheduling(expectedTaskId as Parameters<NetInstance["retryScheduling"]>[0], context);
			});
		},
		listRevisions: (
			instanceId: ConversationId,
			options: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined } = {},
			context: Context = BACKGROUND_CONTEXT,
		) => listInstanceRevisions(env, readCatalog, instancesCache, instanceId, options, context),
		readRevision: (instanceId: ConversationId, seq: number, context: Context = BACKGROUND_CONTEXT) =>
			readInstanceRevision(env, readCatalog, instancesCache, instanceId, seq, context),
		settle: (input: SettleInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const opId = operationId(input.operationId);
			const result = detachAgentResult(input.result);
			return withInstanceLock(instanceId, async () => {
				await openInstance(instanceId, context, true);
				return deliverAgentResult(env.harness, instanceId, opId, result, context);
			});
		},
		decide: (input: DecideInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const opId = operationId(input.operationId);
			const decision = detachHumanDecision(input.decision);
			return withInstanceLock(instanceId, async () => {
				await openInstance(instanceId, context, true);
				return deliverHumanDecision(env.harness, instanceId, opId, decision, context);
			});
		},
		abort: (input: AbortInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const opId = input.operationId;
			return withInstanceLock(instanceId, async () => {
				const { instance } = await openInstance(instanceId, context, true);
				const status = await instance.abort(opId, context);
				// A missing worker definition can orphan the task without calling its abort handler.
				await withdrawQueuedAgent(env.agentPort, instanceId, operationId(opId));
				return status;
			});
		},
		resolve: async (input: ResolveInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const opId = input.operationId;
			const result = detachHandlerResultSafe(input.result);
			return withInstanceLock(instanceId, async () => {
				const { instance } = await openInstance(instanceId, context, true);
				await withdrawEndedAgent(env, instance, opId, context);
				return instance.resolve(opId, result, context);
			});
		},
		raiseStartLimit: (input: RaiseStartLimitInput, context: Context = BACKGROUND_CONTEXT) => {
			const instanceId = input.instanceId;
			const ceiling = input.ceiling;
			return withInstanceLock(instanceId, async () => {
				const { instance } = await openInstance(instanceId, context);
				return instance.raiseStartLimit(ceiling, context);
			});
		},
		archive: (instanceId: ConversationId, context: Context = BACKGROUND_CONTEXT) =>
			withInstanceLock(instanceId, () =>
				archiveInstance(env, openInstance, compiled, instancesCache, instanceId, context),
			),
		listInstances: (options: ListInstancesOptions = {}, context: Context = BACKGROUND_CONTEXT) =>
			listAllInstances(env, readCatalog, openInstance, options, context),
		listVersions: async (context: Context = BACKGROUND_CONTEXT) =>
			Object.values((await readCatalog(context)).versions)
				.map(cloneStoredVersion)
				.sort((left, right) => left.deployedAt - right.deployedAt),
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

const DELIVER_INPUT_KEYS = new Set(["instanceId", "integration", "deliveryKey", "events", "contentKey"]);

function assertValidDeliverInputShape(input: DeliverInput): void {
	if (!isPlainObject(input)) {
		throw new RangeError("deliver input must be a plain object");
	}
	assertAllowedKeys(input, DELIVER_INPUT_KEYS, "deliver input");
}

function resolveHostIntegrationName(integration: string | undefined): string {
	if (integration === undefined) {
		return "host";
	}
	if (typeof integration !== "string" || integration.length === 0) {
		throw new RangeError("delivery integration must be a non-empty string");
	}
	return integration;
}

function detachTokenSafe(token: unknown): Token {
	if (token === undefined) {
		throw new RangeError("invalid token value: undefined is not valid JSON");
	}
	const cloned = cloneJsonIterative(token);
	if (!cloned.ok) {
		throw new RangeError(`invalid token value: ${cloned.reason}`);
	}
	return cloned.value;
}

function detachSignalPayload<T>(raw: T): T {
	const cloned = raw === undefined ? { ok: false as const, reason: "missing" } : cloneJsonIterative(raw);
	// Preserve unknown fields for closed-schema driver validation; pass null sentinel on malformed/over-deep input so driver returns "invalid".
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- validated by driver's closed pi-schema.
	return (cloned.ok ? cloned.value : null) as T;
}

function assertResultKeys(result: Readonly<Record<string, unknown>>): void {
	for (const key of Object.keys(result)) {
		if (key !== "variant" && key !== "value") {
			throw new RangeError(`unexpected property "${key}" on resolve result`);
		}
	}
}

function detachHandlerResultSafe(result: HandlerResult): HandlerResult {
	if (!isPlainObject(result) || typeof result.variant !== "string" || result.variant.length === 0) {
		throw new RangeError("resolve result must be a plain object with a non-empty string variant");
	}
	assertResultKeys(result);
	return { variant: result.variant, value: detachTokenSafe(result.value) };
}

function detachAgentResult(result: AgentResult): AgentResult {
	return detachSignalPayload(result);
}

function detachHumanDecision(decision: HumanDecision): HumanDecision {
	return detachSignalPayload(decision);
}

function detachJsonRecord(record: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
	return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, copyJson(v)]));
}

function detachDeployBindings(
	bindings: Readonly<Record<string, DeclarativeDriverBinding>>,
): Record<string, DeclarativeDriverBinding> {
	return Object.fromEntries(
		Object.entries(bindings).map(([name, binding]) => [
			name,
			{ driver: binding.driver, config: detachJsonRecord(binding.config) },
		]),
	);
}

function detachDeployIngress(
	ingress: readonly DeclarativeIngressBinding[] | undefined,
): readonly DeclarativeIngressBinding[] | undefined {
	if (ingress === undefined) {
		return undefined;
	}
	return ingress.map((item) => ({
		id: item.id,
		kind: item.kind,
		source: item.source,
		config: detachJsonRecord(item.config),
		...(item.instanceId !== undefined ? { instanceId: item.instanceId } : {}),
	}));
}

function detachDeployInput(input: DeployWorkflowInput): DeployWorkflowInput {
	const ingress = detachDeployIngress(input.ingress);
	return {
		workflowId: input.workflowId,
		pnetSource: input.pnetSource,
		bindings: detachDeployBindings(input.bindings),
		...(input.subFiles !== undefined ? { subFiles: { ...input.subFiles } } : {}),
		...(ingress !== undefined ? { ingress } : {}),
		...(input.startLimit !== undefined ? { startLimit: input.startLimit } : {}),
	};
}

function detachPlaceTokenList(place: string, tokens: unknown): readonly Token[] {
	if (!Array.isArray(tokens) || tokens.length === 0) {
		throw new RangeError(`initialTokens for place "${place}" must be a non-empty array`);
	}
	const out: Token[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		if (!Object.hasOwn(tokens, i)) {
			throw new RangeError(`initialTokens for place "${place}" contains a sparse array hole`);
		}
		out.push(detachTokenSafe(tokens[i]));
	}
	return out;
}

function detachInitialMarking(initialTokens: Marking | undefined): Marking | undefined {
	if (initialTokens === undefined) {
		return undefined;
	}
	if (!isPlainObject(initialTokens)) {
		throw new RangeError("initialTokens must be a plain object mapping places to non-empty token arrays");
	}
	const entries = new Map<ReturnType<typeof placeId>, readonly Token[]>();
	for (const [place, tokens] of Object.entries(initialTokens)) {
		entries.set(placeId(place), detachPlaceTokenList(place, tokens));
	}
	return materializeMarking(entries);
}

function detachStartInput(input: StartInstanceInput): StartInstanceInput {
	const initialTokens = detachInitialMarking(input.initialTokens);
	return {
		workflowId: input.workflowId,
		...(input.versionId !== undefined ? { versionId: input.versionId } : {}),
		...(initialTokens !== undefined ? { initialTokens } : {}),
		...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
		...(input.metadata !== undefined ? { metadata: detachJsonRecord(input.metadata) } : {}),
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
	validateDeclaredIngress(env.ingressRegistry, bound.net, input.ingress);
}

function validateDeclaredIngress(
	registry: IngressRegistry,
	net: Net,
	ingress: readonly DeclarativeIngressBinding[] | undefined,
): void {
	const sourceIds = new Set(net.transitions.filter(isSourceTransition).map((transition) => transition.id));
	const seenIds = new Set<string>();
	const webhookPaths = new Set<string>();
	for (const binding of ingress ?? []) {
		assertUniqueSensorId(seenIds, binding.id);
		validateOneIngressBinding(registry, sourceIds, webhookPaths, binding);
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
	sourceIds: ReadonlySet<ReturnType<typeof transitionId>>,
	webhookPaths: Set<string>,
	binding: DeclarativeIngressBinding,
): void {
	const sensor = registry.get(binding.kind);
	if (sensor === undefined) {
		throw new Error(`unknown ingress sensor kind: ${binding.kind}`);
	}
	const targetSource = transitionId(binding.source);
	if (!sourceIds.has(targetSource)) {
		throw new Error(`ingress "${binding.id}" targets unknown or non-source transition "${binding.source}"`);
	}
	sensor.validateConfig({ ...binding.config, source: binding.source });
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

type InstanceLockFn = <T>(instanceId: ConversationId, fn: () => Promise<T>) => Promise<T>;

function startInstance(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	resolveCompiledVersion: (versionId: WorkflowVersionId, context: Context) => Promise<CompiledWorkflow>,
	instancesCache: Map<string, StoredInstanceRecord>,
	withInstanceLock: InstanceLockFn,
	input: StartInstanceInput,
	context: Context,
): Promise<StartInstanceResult> {
	const startContext = withHostCloseSignal(context, env.closeController.signal);
	const started = runStartInstance(
		env,
		readCatalog,
		resolveCompiledVersion,
		instancesCache,
		withInstanceLock,
		input,
		startContext,
	);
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
	withInstanceLock: InstanceLockFn,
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
	validateInitialTokens(workflow.runtime.net, mergedInitial);
	return createAndInitializeInstance(
		env,
		workflow,
		mergedInitial,
		instancesCache,
		withInstanceLock,
		input,
		startContext,
	);
}

async function createAndInitializeInstance(
	env: RuntimeEnvironment,
	workflow: CompiledWorkflow,
	mergedInitial: Marking,
	instancesCache: Map<string, StoredInstanceRecord>,
	withInstanceLock: InstanceLockFn,
	input: StartInstanceInput,
	startContext: Context,
): Promise<StartInstanceResult> {
	throwIfAborted(startContext);
	const conversation = await env.harness.createConversation({ ownership: { kind: "ownerless" } }, startContext);
	return withInstanceLock(conversation.id, async () => {
		throwIfAborted(startContext);
		const createdAt = env.clock.now();
		const record = buildInitialInstanceRecord(conversation.id, workflow, createdAt, mergedInitial, input);
		await env.harness.commit((tx) => recordInstanceInTx(tx, record), startContext);
		instancesCache.set(String(record.instanceId), record);
		const netInstance = managedInstance(workflow.runtime, env.harness, record.instanceId);
		let admissionStarted = false;
		let admissionCommitted = false;
		try {
			throwIfAborted(startContext);
			await env.ingressManager.startForInstanceWithSignal(
				record.instanceId,
				workflow.version.ingress,
				netInstance,
				startContext.abortSignal,
				undefined,
				async () => {
					admissionStarted = true;
					await admitPendingInitialTokens(env, netInstance, record, instancesCache, startContext);
					admissionCommitted = true;
				},
			);
			// Once admission commits, sensors stay active & flushed even if caller canceled right after commit.
			throwIfAborted(startContext);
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
	});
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
	const initRequestId = input.requestId ?? `init:${String(instanceId)}`;
	return {
		instanceId,
		workflowId: workflow.version.workflowId,
		versionId: workflow.version.versionId,
		createdAt,
		initialized: false,
		initRequestId,
		pendingInitialTokens: markingToJsonRecord(mergedInitial),
		...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
	};
}

function checkReceiptsInitialized(initialized: unknown): void {
	if (initialized !== true) throw new BrokenNetInstance("missing delivery receipts for initialized instance");
}

/** The host creates the receipts document at admission. A fresh draft later means that receipts were lost. */
function managedInstance(runtime: Runtime, harness: Harness, instanceId: ConversationId): NetInstance {
	const instance = runtime.instance(harness, instanceId);
	return {
		...instance,
		deliverInTx: async (tx, events, at) => {
			const receipts = await tx.doc(DeliveryReceiptsDoc, instanceId);
			checkReceiptsInitialized(receipts.initialized);
			return instance.deliverInTx(tx, events, at);
		},
	};
}

async function admitPendingInitialTokens(
	env: RuntimeEnvironment,
	netInstance: NetInstance,
	record: StoredInstanceRecord,
	instancesCache: Map<string, StoredInstanceRecord>,
	context: Context,
): Promise<void> {
	const initialMarking = resolveInitialMarking(record);
	const updated = await env.harness.commit(async (tx) => {
		const result = await netInstance.initializeInTx(tx, initialMarking);
		const receipts = await tx.doc(DeliveryReceiptsDoc, record.instanceId);
		if (result.kind === "initialized") receipts.initialized = true;
		checkReceiptsInitialized(receipts.initialized);
		return markInstanceInitializedInTx(tx, record.instanceId);
	}, context);
	if (updated !== undefined) {
		instancesCache.set(String(updated.instanceId), updated);
	}
}

function resolveInitialMarking(record: StoredInstanceRecord): Marking {
	const pending = record.pendingInitialTokens;
	return pending === undefined ? {} : jsonRecordToMarking(pending);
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
	if (admissionStarted && (await shouldPreserveAdmissionRecord(env, netInstance, record, context))) {
		return;
	}
	await rollbackFailedStart(env, instancesCache, record.instanceId, startError, context);
}

async function shouldPreserveAdmissionRecord(
	env: RuntimeEnvironment,
	netInstance: NetInstance,
	_record: StoredInstanceRecord,
	context: Context,
): Promise<boolean> {
	const readContext = withAbortSignal(env.closeController.signal, withoutAbortSignal(context));
	try {
		const state = await netInstance.state(readContext);
		return state.initialized;
	} catch (readError) {
		return isSessionFailedError(readError);
	}
}

function isSessionFailedError(error: unknown): boolean {
	return error instanceof Error && error.name === "SessionFailed";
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

function validateInitialTokens(net: Net, marking: Marking): void {
	const problems = markingProblems(net, marking);
	if (problems.length > 0) {
		throw new Error(`invalid initialTokens: ${problems.join("; ")}`);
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
	const combined = new Map<ReturnType<typeof placeId>, Token[]>();
	appendMarkingEntries(combined, base);
	appendMarkingEntries(combined, extra);
	return materializeMarking(combined);
}

function appendMarkingEntries(target: Map<ReturnType<typeof placeId>, Token[]>, source: Marking): void {
	for (const [place, tokens] of Object.entries(source)) {
		const id = placeId(place);
		const list = target.get(id) ?? [];
		for (const token of tokens) {
			list.push(token);
		}
		target.set(id, list);
	}
}

function materializeMarking(entries: ReadonlyMap<ReturnType<typeof placeId>, readonly Token[]>): Marking {
	const result: Record<string, readonly Token[]> = {};
	for (const [id, tokens] of entries) {
		Object.defineProperty(result, id, { value: tokens, enumerable: true, configurable: true, writable: true });
	}
	return result;
}

function assertOpenableInstance(
	record: StoredInstanceRecord | undefined,
	instanceId: ConversationId,
	allowArchived: boolean,
	allowUninitialized: boolean,
): StoredInstanceRecord {
	if (record === undefined) {
		throw new Error(`unknown instance ${String(instanceId)}`);
	}
	checkInstanceStateFlags(record, instanceId, allowArchived, allowUninitialized);
	return record;
}

function checkInstanceStateFlags(
	record: StoredInstanceRecord,
	instanceId: ConversationId,
	allowArchived: boolean,
	allowUninitialized: boolean,
): void {
	if (!allowArchived && record.archivedAt !== undefined) {
		throw new Error(`instance ${String(instanceId)} is archived`);
	}
	if (!allowUninitialized && record.initialized === false) {
		throw new Error(`instance ${String(instanceId)} is still starting`);
	}
}

function cloneInstanceRecord(record: StoredInstanceRecord): StoredInstanceRecord {
	return {
		...record,
		...(record.metadata !== undefined ? { metadata: detachJsonRecord(record.metadata) } : {}),
		...(record.pendingInitialTokens !== undefined
			? {
					pendingInitialTokens: Object.fromEntries(
						Object.entries(record.pendingInitialTokens).map(([k, v]) => [k, v.map((item) => copyJson(item))]),
					),
				}
			: {}),
	};
}

function assertPositiveSafeTaskId(expectedTaskId: number): void {
	if (!Number.isSafeInteger(expectedTaskId) || expectedTaskId <= 0) {
		throw new RangeError(`expectedTaskId must be a positive safe integer, got ${String(expectedTaskId)}`);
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
		return cloneInstanceRecord(record);
	}
	throwIfAborted(context);
	await assertArchivable(env.harness, instance, instanceId, context);
	throwIfAborted(context);
	let archivedCommitted = false;
	try {
		await env.ingressManager.stopForInstance(instanceId);
		await assertArchivable(env.harness, instance, instanceId, context);
		const archivedAt = env.clock.now();
		const updated = await env.harness.commit((tx) => archiveInstanceInTx(tx, instanceId, archivedAt), context);
		if (updated === undefined) {
			throw new Error(`unknown instance ${String(instanceId)}`);
		}
		archivedCommitted = true;
		instancesCache.set(String(updated.instanceId), cloneInstanceRecord(updated));
		return cloneInstanceRecord(updated);
	} catch (error) {
		await restoreSensorsAfterFailedArchive(env, compiled, record, instance, archivedCommitted, error);
		throw error;
	}
}

async function restoreSensorsAfterFailedArchive(
	env: RuntimeEnvironment,
	compiled: ReadonlyMap<WorkflowVersionId, CompiledWorkflow>,
	record: StoredInstanceRecord,
	instance: NetInstance,
	archivedCommitted: boolean,
	originalError: unknown,
): Promise<void> {
	if (archivedCommitted || env.closeController.signal.aborted) {
		return;
	}
	const workflow = compiled.get(record.versionId);
	try {
		await env.ingressManager.startForInstance(record.instanceId, workflow?.version.ingress, instance, true);
	} catch (restoreError) {
		throw new AggregateError([originalError, restoreError], "archive failed and restoring ingress sensors failed", {
			cause: restoreError,
		});
	}
}

async function findStoredInstanceAndVersion(
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	context: Context,
): Promise<{ readonly record: StoredInstanceRecord; readonly version: StoredWorkflowVersion }> {
	const record = await findInstanceRecord(readCatalog, instancesCache, instanceId, context);
	if (record === undefined) {
		throw new Error(`unknown instance ${String(instanceId)}`);
	}
	if (record.initialized === false) {
		throw new Error(`instance ${String(instanceId)} is still starting`);
	}
	const catalog = await readCatalog(context);
	const version = Object.hasOwn(catalog.versions, record.versionId) ? catalog.versions[record.versionId] : undefined;
	if (version === undefined) {
		throw new Error(`unknown workflow version ${record.versionId}`);
	}
	return { record, version };
}

async function listInstanceRevisions(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	options: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
	context: Context,
): Promise<RevisionPage> {
	if (env.revisionStore === undefined) {
		throw new Error("historical revision paging requires SQLite-backed host storage");
	}
	await findStoredInstanceAndVersion(readCatalog, instancesCache, instanceId, context);
	return env.revisionStore.listRevisions(instanceId, options, context);
}

async function readInstanceRevision(
	env: RuntimeEnvironment,
	readCatalog: (context: Context) => Promise<WorkflowCatalogState>,
	instancesCache: Map<string, StoredInstanceRecord>,
	instanceId: ConversationId,
	seq: number,
	context: Context,
): Promise<MaterializedRevision> {
	if (env.revisionStore === undefined) {
		throw new Error("historical revision playback requires SQLite-backed host storage");
	}
	const { record, version } = await findStoredInstanceAndVersion(readCatalog, instancesCache, instanceId, context);
	const fallbackBudget: StartBudget = {
		ceiling: version.startLimit ?? env.defaultStartLimit,
		used: 0,
		paused: false,
	};
	const materialized = await env.revisionStore.readRevision(instanceId, seq, fallbackBudget, context);
	assertRevisionGraphVersion(materialized, record.versionId);
	return materialized;
}

function assertRevisionGraphVersion(materialized: MaterializedRevision, versionId: WorkflowVersionId): void {
	const actual = materialized.snapshot.graphVersion;
	if (actual !== versionId) {
		throw new Error(
			`revision ${String(materialized.seq)} graphVersion "${actual}" does not match instance version "${versionId}"`,
		);
	}
}

function checkSchedulingArchivable(instanceId: ConversationId, scheduling: SchedulingStatus): void {
	if (scheduling.status === "scheduled" || scheduling.status === "faulted" || scheduling.status === "blocked") {
		throw new Error(
			`cannot archive instance ${String(instanceId)} while scheduling is ${scheduling.status}; settle or retryScheduling first`,
		);
	}
}

async function assertArchivable(
	harness: Harness,
	instance: NetInstance,
	instanceId: ConversationId,
	context: Context,
): Promise<void> {
	const [{ state, scheduling }, pending, inspection] = await readStableInstance(harness, instanceId, () =>
		Promise.all([instance.inspect(context), listPendingOps(harness, instanceId, context), harness.inspect(context)]),
	);
	const { budget } = state;
	const inFlight = Object.values(state.activeFirings);
	if (budget.paused) {
		throw new Error(
			`cannot archive paused instance ${String(instanceId)} (start limit ${String(budget.ceiling)} reached); raiseStartLimit first`,
		);
	}
	checkSchedulingArchivable(instanceId, scheduling);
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
) => Promise<{
	readonly record: StoredInstanceRecord;
	readonly instance: NetInstance;
	readonly workflow: CompiledWorkflow;
}>;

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
	if (record.initialized === false) {
		return false;
	}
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
	const [state, pending] = await readStableInstance(harness, record.instanceId, () =>
		Promise.all([instance.state(context), listPendingOps(harness, record.instanceId, context)]),
	);
	return {
		instanceId: record.instanceId,
		workflowId: record.workflowId,
		versionId: record.versionId,
		createdAt: record.createdAt,
		...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
		budget: state.budget,
		inFlightCount: Object.keys(state.activeFirings).length,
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
	const active = Object.values(catalog.instances).filter(
		(record) => record.archivedAt === undefined && record.initialized !== false,
	);
	const pendingOps: InboxPendingItem[] = [];
	const faultedOps: FaultedOperationItem[] = [];
	const pausedBudgets: PausedBudgetItem[] = [];
	const schedulingFaults: SchedulingFaultItem[] = [];
	const brokenInstances: BrokenInstanceItem[] = [];
	for (const record of active) {
		await collectInstanceInbox(
			env.harness,
			openInstance,
			record,
			{ pendingOps, faultedOps, pausedBudgets, schedulingFaults, brokenInstances },
			context,
		);
	}
	return { pendingOps, faultedOps, pausedBudgets, schedulingFaults, brokenInstances };
}

type InboxAccumulator = {
	readonly pendingOps: InboxPendingItem[];
	readonly faultedOps: FaultedOperationItem[];
	readonly pausedBudgets: PausedBudgetItem[];
	readonly schedulingFaults: SchedulingFaultItem[];
	readonly brokenInstances: BrokenInstanceItem[];
};

async function collectInstanceInbox(
	harness: Harness,
	openInstance: OpenInstanceFn,
	record: StoredInstanceRecord,
	acc: InboxAccumulator,
	context: Context,
): Promise<void> {
	try {
		const { record: currentRecord, instance } = await openInstance(record.instanceId, context, true);
		if (currentRecord.archivedAt !== undefined) {
			return;
		}
		await readActiveInstanceInbox(harness, instance, currentRecord, acc, context);
	} catch (error) {
		throwIfAborted(context);
		const local = requireLocalInstanceError(error);
		acc.brokenInstances.push({
			instanceId: record.instanceId,
			workflowId: record.workflowId,
			versionId: record.versionId,
			message: local.message,
		});
	}
}

// Durable 1.11 reports incompatible definitions as ordinary errors. Only these instance documents are local to the inbox row.
const incompatibleDocument =
	/^Document \d+ \(petrus\.(?:net-instance|scheduler|pending-ops)\) (?:has newer version \d+ than \d+|requires migration from version \d+|does not match the supplied definition semantics)$/;

function requireLocalInstanceError(error: unknown): Error {
	if (error instanceof BrokenNetInstance || (error instanceof Error && incompatibleDocument.test(error.message))) {
		return error;
	}
	throw error;
}

async function readActiveInstanceInbox(
	harness: Harness,
	instance: NetInstance,
	record: StoredInstanceRecord,
	acc: InboxAccumulator,
	context: Context,
): Promise<void> {
	const { pending, scheduling, budget, faulted } = await readStableInstance(harness, record.instanceId, async () => {
		const [ops, inspection] = await Promise.all([
			listPendingOps(harness, record.instanceId, context),
			instance.inspect(context),
		]);
		const faults = await faultedFirings(harness, record, Object.values(inspection.state.activeFirings), ops, context);
		return { pending: ops, scheduling: inspection.scheduling, budget: inspection.state.budget, faulted: faults };
	});
	acc.faultedOps.push(...faulted);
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
	if (scheduling.status === "faulted" || scheduling.status === "blocked") {
		acc.schedulingFaults.push({
			instanceId: record.instanceId,
			workflowId: record.workflowId,
			versionId: record.versionId,
			status: scheduling,
		});
	}
}

async function withdrawEndedAgent(
	env: RuntimeEnvironment,
	instance: NetInstance,
	opId: string,
	context: Context,
): Promise<void> {
	if (env.agentPort?.withdrawQueued === undefined) return;
	const firing = (await instance.inFlight(context)).find((op) => op.id === opId);
	if (firing === undefined) throw new BrokenNetInstance(`no active firing ${opId}`);
	// Do not skip withdrawal if the coordinator ends between this read and the resolution transaction.
	if ((await coordinatorStatus(env.harness, firing, context)) !== "terminal")
		throw new Error(`the coordinator of firing ${opId} has not ended`);
	await withdrawQueuedAgent(env.agentPort, instance.conversationId, operationId(opId));
}

async function coordinatorStatus(harness: Harness, op: ActiveFiring, context: Context): Promise<string | undefined> {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- stored coordinatorTaskId is a Durable TaskId.
	const task = await harness.getTask(op.coordinatorTaskId as Parameters<Harness["getTask"]>[0], context);
	return task?.state.status;
}

async function faultedFirings(
	harness: Harness,
	record: StoredInstanceRecord,
	inFlight: readonly ActiveFiring[],
	pending: readonly PendingOp[],
	context: Context,
): Promise<FaultedOperationItem[]> {
	const target: FaultedOperationItem[] = [];
	const pendingIds = new Set<string>(pending.map((op) => op.operationId));
	const candidates = inFlight.filter((op) => !pendingIds.has(op.id));
	for (const op of candidates) {
		const status = await coordinatorStatus(harness, op, context);
		if (status === undefined || status === "terminal") {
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
	return target;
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
	if (record === undefined || record.initialized === false) {
		return undefined;
	}
	const { instance } = await openInstance(instanceId, context, true);
	const [{ state, scheduling }, pendingOps] = await readStableInstance(env.harness, instanceId, () =>
		Promise.all([instance.inspect(context), listPendingOps(env.harness, instanceId, context)]),
	);
	return {
		instanceId: record.instanceId,
		workflowId: record.workflowId,
		versionId: record.versionId,
		createdAt: record.createdAt,
		...(record.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
		state,
		budget: state.budget,
		inFlight: Object.values(state.activeFirings),
		pendingOps,
		scheduling,
	};
}

function subscribeListener(set: Set<() => void>, listener: () => void): () => void {
	set.add(listener);
	return () => {
		set.delete(listener);
	};
}

function invokeVoidListenerRaw(listener: () => unknown): unknown {
	return listener();
}

function notifyChangeListeners(listeners: ReadonlySet<() => void>): void {
	for (const listener of [...listeners]) {
		try {
			const outcome = invokeVoidListenerRaw(listener);
			if (outcome !== undefined) {
				Promise.resolve(outcome).then(
					() => undefined,
					() => undefined,
				);
			}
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
