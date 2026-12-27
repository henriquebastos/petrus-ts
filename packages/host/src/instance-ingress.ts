import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { Clock, NetInstance } from "@petrus/runtime";
import { SensorCursorsDoc } from "./catalog.ts";
import {
	assertAllowedKeys,
	isPlainObject,
	commitScopedDelivery,
	detachScopedDeliveryRequest,
	scopedCursorKey,
	sensorIntegrationScope,
} from "./delivery.ts";
import type {
	CommandRunner,
	IngressEmit,
	IngressEnv,
	IngressEvent,
	IngressHandle,
	IngressRegistry,
	WatchDirectory,
	WebhookRouter,
} from "./ingress.ts";
import type { DeclarativeIngressBinding } from "./manifest.ts";
import type { SetTimer } from "./seams.ts";

/** Options for constructing the host's per-instance ingress sensor lifecycle manager. */
export type InstanceIngressManagerOptions = {
	readonly harness: Harness;
	readonly registry: IngressRegistry;
	readonly webhooks: WebhookRouter;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly bootId: string;
	readonly watchDirectory?: WatchDirectory;
	readonly runCommand?: CommandRunner;
	readonly onError: (error: unknown) => void;
};

/** Tracks running manifest-declared ingress sensors per active workflow instance. */
export type InstanceIngressManager = {
	/** Starts all declared ingress sensors for `instanceId`; rolls back any started handle if one fails. */
	readonly startForInstance: (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		restoring?: boolean,
	) => Promise<void>;
	/** Stops all running ingress sensors belonging to `instanceId`. */
	readonly stopForInstance: (instanceId: ConversationId) => Promise<void>;
	/** Stops all running ingress sensors across every instance on host shutdown. */
	readonly stopAll: () => Promise<void>;
	/** Returns the total number of currently running ingress sensor handles. */
	readonly activeCount: () => number;
};

/** Creates a lifecycle manager activating manifest ingress sensors on start/rehydration and stopping on archive/close. */
export function createInstanceIngressManager(options: InstanceIngressManagerOptions): InstanceIngressManager {
	return createScopedIngressManager(options);
}

/** Internal abort phase forwarded from a parent signal until `finish()` disconnects it. */
export type AbortPhaseScope = {
	readonly signal: AbortSignal;
	readonly abort: (reason: unknown) => void;
	readonly finish: () => void;
};

/** Creates a cancellable phase scope mirroring `parentSignal` until `finish()` disconnects it. */
export function createAbortPhaseScope(parentSignal: AbortSignal | undefined): AbortPhaseScope {
	const controller = new AbortController();
	const onAbort = (): void => {
		controller.abort(parentSignal?.reason);
	};
	if (parentSignal?.aborted === true) {
		controller.abort(parentSignal.reason);
	} else {
		parentSignal?.addEventListener("abort", onAbort, { once: true });
	}
	return {
		signal: controller.signal,
		abort: (reason) => {
			if (!controller.signal.aborted) {
				controller.abort(reason);
			}
		},
		finish: () => {
			parentSignal?.removeEventListener("abort", onAbort);
		},
	};
}

/** Internal manager with optional per-call abort signal checked between sensor activations during host boot. */
export type InternalInstanceIngressManager = InstanceIngressManager & {
	readonly startForInstanceWithSignal: (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		signal: AbortSignal | undefined,
		bootSignal?: AbortSignal,
		beforeFlush?: () => Promise<void>,
	) => Promise<void>;
	readonly startBufferedForInstance: (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		signal: AbortSignal | undefined,
		bootSignal?: AbortSignal,
	) => Promise<() => void>;
};

type InstanceIngressEntry = {
	readonly handles: IngressHandle[];
	readonly abortPreStop: () => void;
	readonly abortReads: () => void;
	readonly abortPostStop: () => void;
};

const ingressStopErrors = new WeakSet<object>();

/** Creates an internal stop cancellation error recognized by built-in sensors (`git.local`). */
export function createIngressStopError(message = "ingress manager stopped"): Error {
	const error = new Error(message);
	ingressStopErrors.add(error);
	return error;
}

/** Returns true only for stop cancellation errors minted by `createScopedIngressManager`. */
export function isIngressStopError(error: unknown): boolean {
	return typeof error === "object" && error !== null && ingressStopErrors.has(error);
}

/** Internal constructor used by `host-engine.ts` so boot-time sensor activation honors the opening abort signal. */
export function createScopedIngressManager(options: InstanceIngressManagerOptions): InternalInstanceIngressManager {
	const handlesByInstance = new Map<string, InstanceIngressEntry>();
	const instanceChains = new Map<string, Promise<void>>();
	const pendingStarts = new Set<Promise<void>>();
	const pendingStops = new Set<Promise<void>>();

	const serializeForInstance = <T>(
		key: string,
		bucket: Set<Promise<void>>,
		preserveRejection: boolean,
		op: () => Promise<T>,
	): Promise<T> => {
		const prev = instanceChains.get(key) ?? Promise.resolve();
		const run = prev.then(op);
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		const tracked = preserveRejection ? run.then(() => undefined) : settled;
		if (preserveRejection) {
			tracked.catch(() => undefined);
		}
		instanceChains.set(key, settled);
		bucket.add(tracked);
		return run.finally(() => {
			bucket.delete(tracked);
			if (instanceChains.get(key) === settled) {
				instanceChains.delete(key);
			}
		});
	};
	const pendingRollbackErrors: unknown[] = [];
	const preStopController = new AbortController();
	const stopController = new AbortController();
	const stopAbortReason = createIngressStopError();
	let stopAllPromise: Promise<void> | undefined;
	let stopped = false;

	const recordRollbackError = (error: unknown): void => {
		if (stopped) {
			pendingRollbackErrors.push(error);
		}
	};

	const startInternal = (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		signal: AbortSignal | undefined,
		bootSignal: AbortSignal | undefined,
		beforeFlush: (() => Promise<void>) | undefined,
		deferFlush: boolean,
		restoring = false,
	): Promise<() => void> => {
		if (stopped) {
			return Promise.reject(stopAbortReason);
		}
		if (instance.conversationId !== instanceId) {
			return Promise.reject(
				new RangeError(
					`ingress target conversation ${String(instanceId)} does not match instance conversation ${String(instance.conversationId)}`,
				),
			);
		}
		const key = String(instanceId);
		return serializeForInstance(key, pendingStarts, false, () => {
			if (stopped) {
				return Promise.reject(stopAbortReason);
			}
			const activeBindings = resolvePendingBindings(bindings, handlesByInstance, key);
			if (activeBindings === undefined) {
				return runBeforeFlush(beforeFlush).then(() => () => undefined);
			}
			const combinedSignal = mergeAbortSignal(signal, stopController.signal);
			return activateInstanceBindings(
				options,
				handlesByInstance,
				() => stopped,
				instanceId,
				key,
				activeBindings,
				instance,
				combinedSignal,
				preStopController.signal,
				stopController.signal,
				stopAbortReason,
				bootSignal,
				beforeFlush,
				deferFlush,
				restoring,
				recordRollbackError,
			);
		});
	};

	const startWithSignal = (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		signal: AbortSignal | undefined,
		bootSignal?: AbortSignal,
		beforeFlush?: () => Promise<void>,
	): Promise<void> =>
		startInternal(instanceId, bindings, instance, signal, bootSignal, beforeFlush, false).then(() => undefined);

	const startBuffered = (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
		signal: AbortSignal | undefined,
		bootSignal?: AbortSignal,
	): Promise<() => void> => startInternal(instanceId, bindings, instance, signal, bootSignal, undefined, true);

	const runStopAll = async (): Promise<void> => {
		stopped = true;
		const snapshotPending = [...pendingStarts];
		const snapshotStops = [...pendingStops];
		const errors: unknown[] = [];
		preStopController.abort(stopAbortReason);
		const stopRegistered = stopRegisteredHandles(handlesByInstance, errors);
		stopController.abort(stopAbortReason);
		await stopRegistered;
		await awaitPendingStarts(snapshotPending);
		await awaitPendingStops(snapshotStops, errors);
		while (pendingStarts.size > 0 || pendingStops.size > 0) {
			await awaitPendingStarts([...pendingStarts]);
			await awaitPendingStops([...pendingStops], errors);
			await stopRegisteredHandles(handlesByInstance, errors);
		}
		errors.push(...pendingRollbackErrors.splice(0, pendingRollbackErrors.length));
		rethrowCollected(errors, "failed to stop ingress sensors");
	};

	return {
		startForInstance: (instanceId, bindings, instance, restoring = false) =>
			startInternal(instanceId, bindings, instance, undefined, undefined, undefined, false, restoring).then(
				() => undefined,
			),
		startForInstanceWithSignal: startWithSignal,
		startBufferedForInstance: startBuffered,
		stopForInstance: (instanceId) => {
			const key = String(instanceId);
			return serializeForInstance(key, pendingStops, true, () => {
				const entry = handlesByInstance.get(key);
				handlesByInstance.delete(key);
				return entry === undefined ? Promise.resolve() : stopInstanceEntry(entry);
			});
		},
		stopAll: () => {
			stopAllPromise ??= Promise.resolve().then(runStopAll);
			return stopAllPromise;
		},
		activeCount: () => {
			let count = 0;
			for (const entry of handlesByInstance.values()) {
				count += entry.handles.length;
			}
			return count;
		},
	};
}

function resolvePendingBindings(
	bindings: readonly DeclarativeIngressBinding[] | undefined,
	handlesByInstance: ReadonlyMap<string, InstanceIngressEntry>,
	key: string,
): readonly DeclarativeIngressBinding[] | undefined {
	if (bindings === undefined || bindings.length === 0 || handlesByInstance.has(key)) {
		return undefined;
	}
	return bindings;
}

function runBeforeFlush(beforeFlush: (() => Promise<void>) | undefined): Promise<void> {
	return beforeFlush === undefined ? Promise.resolve() : beforeFlush();
}

async function stopInstanceEntry(entry: InstanceIngressEntry): Promise<void> {
	entry.abortPreStop();
	const stopping = stopHandles(entry.handles);
	entry.abortReads();
	try {
		await stopping;
	} finally {
		entry.abortPostStop();
	}
}

async function awaitPendingStops(pendingStops: readonly Promise<void>[], errors: unknown[]): Promise<void> {
	const results = await Promise.allSettled(pendingStops);
	for (const result of results) {
		if (result.status === "rejected") {
			errors.push(result.reason);
		}
	}
}

async function awaitPendingStarts(pendingStarts: readonly Promise<void>[]): Promise<void> {
	await Promise.allSettled(pendingStarts);
}

function mergeAbortSignal(caller: AbortSignal | undefined, manager: AbortSignal): AbortSignal {
	return caller === undefined ? manager : AbortSignal.any([caller, manager]);
}

async function activateInstanceBindings(
	options: InstanceIngressManagerOptions,
	handlesByInstance: Map<string, InstanceIngressEntry>,
	isStopped: () => boolean,
	instanceId: ConversationId,
	key: string,
	bindings: readonly DeclarativeIngressBinding[],
	instance: NetInstance,
	signal: AbortSignal,
	managerPreStopSignal: AbortSignal,
	stopSignal: AbortSignal,
	stopAbortReason: Error,
	bootSignal: AbortSignal | undefined,
	beforeFlush: (() => Promise<void>) | undefined,
	deferFlush: boolean,
	restoring: boolean,
	onRollbackError: (error: unknown) => void,
): Promise<() => void> {
	const instancePreStop = new AbortController();
	const instanceStop = new AbortController();
	const instancePostStop = new AbortController();
	const preStopSignal = mergeAbortSignal(instancePreStop.signal, managerPreStopSignal);
	const readStopSignal = mergeAbortSignal(instanceStop.signal, stopSignal);
	const { handles: started, gate } = await startBindingsList(
		options,
		instanceId,
		bindings,
		instance,
		signal,
		preStopSignal,
		readStopSignal,
		instancePostStop.signal,
		bootSignal,
		beforeFlush,
		deferFlush,
		restoring,
		onRollbackError,
	);
	if (isStopped()) {
		gate.abort(stopAbortReason);
		instancePreStop.abort(stopAbortReason);
		const stopping = stopHandles(started);
		instanceStop.abort(stopAbortReason);
		try {
			await stopping;
		} catch (rollbackError) {
			onRollbackError(rollbackError);
			throw rollbackError;
		} finally {
			instancePostStop.abort(stopAbortReason);
		}
		throw stopAbortReason;
	}
	handlesByInstance.set(key, {
		handles: started,
		abortPreStop: () => {
			gate.abort(stopAbortReason);
			instancePreStop.abort(stopAbortReason);
		},
		abortReads: () => {
			instanceStop.abort(stopAbortReason);
		},
		abortPostStop: () => {
			instancePostStop.abort(stopAbortReason);
		},
	});
	const safeOnError = wrapSafeReporter(options.onError);
	if (!deferFlush) {
		notifyActivated(started, safeOnError);
	}
	return () => {
		if (!isStopped()) {
			gate.flush();
			notifyActivated(started, safeOnError);
		}
	};
}

async function stopRegisteredHandles(
	handlesByInstance: Map<string, InstanceIngressEntry>,
	errors: unknown[],
): Promise<void> {
	const entries = [...handlesByInstance.values()];
	const all = entries.flatMap((entry) => entry.handles);
	handlesByInstance.clear();
	for (const entry of entries) {
		entry.abortPreStop();
	}
	try {
		await stopHandles(all);
	} catch (error) {
		errors.push(error);
	} finally {
		for (const entry of entries) {
			entry.abortPostStop();
		}
	}
}

type BufferedEmission = {
	readonly integration: string;
	readonly event: IngressEvent;
	readonly resolve: (value: Awaited<ReturnType<IngressEmit>>) => void;
	readonly reject: (error: unknown) => void;
};

type GatedEmitter = {
	readonly emitFor: (integration: string) => IngressEmit;
	readonly flush: () => void;
	readonly abort: (reason: unknown) => void;
};

function createGatedEmitter(
	harness: Harness,
	instanceId: ConversationId,
	instance: NetInstance,
	deliverySignal: AbortSignal,
): GatedEmitter {
	let state: "buffering" | "open" | "aborted" = "buffering";
	const buffered: BufferedEmission[] = [];

	const forward = (integration: string, event: IngressEvent): ReturnType<IngressEmit> =>
		commitScopedDelivery(
			harness,
			instanceId,
			instance,
			{
				integration,
				deliveryKey: event.requestId,
				events: event.events,
				contentKey: event.contentKey,
				cursor: event.cursor,
				metadata: event.metadata,
			},
			withAbortSignal(deliverySignal, BACKGROUND_CONTEXT),
		);

	return {
		emitFor: (integration) => (rawEvent) => {
			const event = detachIngressEvent(integration, rawEvent);
			if (state === "open") {
				return forward(integration, event);
			}
			if (state === "aborted") {
				return Promise.reject(new Error("ingress activation aborted"));
			}
			return new Promise((resolveEmit, rejectEmit) => {
				buffered.push({ integration, event, resolve: resolveEmit, reject: rejectEmit });
			});
		},
		flush: () => {
			state = "open";
			const pending = buffered.splice(0, buffered.length);
			for (const item of pending) {
				forward(item.integration, item.event).then(item.resolve, item.reject);
			}
		},
		abort: (reason) => {
			state = "aborted";
			const pending = buffered.splice(0, buffered.length);
			for (const item of pending) {
				item.reject(reason);
			}
		},
	};
}

async function startBindingsList(
	options: InstanceIngressManagerOptions,
	instanceId: ConversationId,
	bindings: readonly DeclarativeIngressBinding[],
	instance: NetInstance,
	signal: AbortSignal,
	preStopSignal: AbortSignal,
	readStopSignal: AbortSignal,
	postStopSignal: AbortSignal,
	bootSignal: AbortSignal | undefined,
	beforeFlush: (() => Promise<void>) | undefined,
	deferFlush: boolean,
	restoring: boolean,
	onRollbackError: (error: unknown) => void,
): Promise<{ readonly handles: IngressHandle[]; readonly gate: GatedEmitter }> {
	const started: IngressHandle[] = [];
	const startPhase = createAbortPhaseScope(signal);
	const writeSignal = mergeAbortSignal(bootSignal, startPhase.signal);
	const readSignal = mergeAbortSignal(writeSignal, readStopSignal);
	const gate = createGatedEmitter(options.harness, instanceId, instance, readSignal);
	const onPreCommitAbort = (): void => {
		gate.abort(signal.reason ?? new Error("aborted"));
	};
	signal.addEventListener("abort", onPreCommitAbort, { once: true });
	try {
		for (const binding of bindings) {
			throwIfSignalAborted(signal);
			const integration = sensorIntegrationScope(binding.kind, binding.id);
			const env = buildInstanceIngressEnv(
				options,
				instanceId,
				binding.id,
				integration,
				readSignal,
				writeSignal,
				preStopSignal,
				postStopSignal,
				restoring,
			);
			started.push(await startOneBinding(options.registry, binding, gate.emitFor(integration), env));
			throwIfSignalAborted(signal);
		}
		// Detach caller's startup abort BEFORE admission commits so post-commit caller abort cannot poison long-lived
		// sensor signals; if beforeFlush() itself throws, rollbackStartedBindings explicitly aborts startPhase and gate.
		startPhase.finish();
		signal.removeEventListener("abort", onPreCommitAbort);
		if (beforeFlush !== undefined) {
			await beforeFlush();
		}
		if (!deferFlush) {
			gate.flush();
		}
		return { handles: started, gate };
	} catch (error) {
		await rollbackStartedBindings(gate, startPhase, started, error, onRollbackError);
		throw error;
	} finally {
		startPhase.finish();
		signal.removeEventListener("abort", onPreCommitAbort);
	}
}

async function rollbackStartedBindings(
	gate: GatedEmitter,
	startPhase: AbortPhaseScope,
	started: readonly IngressHandle[],
	error: unknown,
	onRollbackError: (error: unknown) => void,
): Promise<void> {
	gate.abort(error);
	try {
		const stopping = stopHandles(started);
		startPhase.abort(error);
		await stopping;
	} catch (rollbackError) {
		onRollbackError(rollbackError);
		throw new AggregateError([error, rollbackError], "ingress activation and rollback failed", {
			cause: rollbackError,
		});
	}
}

function throwIfSignalAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted === true) {
		throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
	}
}

async function startOneBinding(
	registry: IngressRegistry,
	binding: DeclarativeIngressBinding,
	emit: IngressEmit,
	env: IngressEnv,
): Promise<IngressHandle> {
	const sensor = registry.get(binding.kind);
	if (sensor === undefined) {
		throw new Error(`unknown ingress sensor kind: ${binding.kind}`);
	}
	const config = { ...binding.config, source: binding.source };
	return sensor.start(config, emit, env);
}

const INGRESS_EVENT_KEYS = new Set(["requestId", "events", "contentKey", "cursor", "metadata"]);

function notifyActivated(handles: readonly IngressHandle[], onError: (error: unknown) => void): void {
	for (const handle of handles) {
		invokeOneOnActivated(handle, onError);
	}
}

function observeMaybeThenable(value: unknown, onReject: (error: unknown) => void): void {
	if (value !== undefined) {
		Promise.resolve(value).then(() => undefined, onReject);
	}
}

function wrapSafeReporter(onError: (error: unknown) => unknown): (error: unknown) => void {
	return (error: unknown): void => {
		try {
			observeMaybeThenable(onError(error), () => undefined);
		} catch {
			// Reporter failures must never cause unhandled rejections or abort committed startup.
		}
	};
}

function invokeOneOnActivated(handle: IngressHandle, reportError: (error: unknown) => void): void {
	try {
		const hook = handle.onActivated;
		if (hook === undefined) {
			return;
		}
		observeMaybeThenable(Reflect.apply(hook, handle, []), reportError);
	} catch (error) {
		reportError(error);
	}
}

function assertIngressEventShape(event: unknown): void {
	if (!isPlainObject(event)) {
		throw new RangeError("ingress event must be a plain object");
	}
	assertAllowedKeys(event, INGRESS_EVENT_KEYS, "ingress event");
}

function optionalIngressExtras(
	source: Pick<IngressEvent, "contentKey" | "cursor" | "metadata">,
): Pick<IngressEvent, "contentKey" | "cursor" | "metadata"> {
	return {
		...(source.contentKey !== undefined ? { contentKey: source.contentKey } : {}),
		...(source.cursor !== undefined ? { cursor: source.cursor } : {}),
		...(source.metadata !== undefined ? { metadata: source.metadata } : {}),
	};
}

function detachIngressEvent(integration: string, event: IngressEvent): IngressEvent {
	assertIngressEventShape(event);
	const validated = detachScopedDeliveryRequest({
		integration,
		deliveryKey: event.requestId,
		events: event.events,
		...optionalIngressExtras(event),
	});
	return {
		requestId: validated.deliveryKey,
		events: validated.events,
		...optionalIngressExtras(validated),
	};
}

function buildInstanceIngressEnv(
	options: InstanceIngressManagerOptions,
	instanceId: ConversationId,
	sensorId: string,
	integration: string,
	readSignal: AbortSignal,
	writeSignal: AbortSignal,
	preStopSignal: AbortSignal,
	postStopSignal: AbortSignal,
	restoring: boolean,
): IngressEnv {
	return {
		clock: options.clock,
		setTimer: options.setTimer,
		bootId: options.bootId,
		sensorId,
		...(restoring ? { restoring: true } : {}),
		registerWebhook: options.webhooks.register,
		readCursor: (key) =>
			readDurableCursor(
				options.harness,
				instanceId,
				scopedCursorKey(integration, key),
				withAbortSignal(readSignal, BACKGROUND_CONTEXT),
			),
		writeCursor: (key, value) => {
			if (postStopSignal.aborted) {
				return Promise.reject(new Error("ingress sensor is stopped"));
			}
			// Writes started BEFORE stop() cancel on shutdown; writes initiated DURING stop() flush final checkpoints;
			// writes attempted AFTER stop() finishes are permanently revoked by postStopSignal.
			const baseWriteSignal = mergeAbortSignal(writeSignal, postStopSignal);
			const cursorWriteSignal = preStopSignal.aborted
				? baseWriteSignal
				: mergeAbortSignal(baseWriteSignal, preStopSignal);
			return writeDurableCursor(
				options.harness,
				instanceId,
				scopedCursorKey(integration, key),
				copyJson(value),
				withAbortSignal(cursorWriteSignal, BACKGROUND_CONTEXT),
			);
		},
		onError: wrapSafeReporter(options.onError),
		...(options.watchDirectory !== undefined ? { watchDirectory: options.watchDirectory } : {}),
		...(options.runCommand !== undefined ? { runCommand: wrapCommandRunner(options.runCommand, readSignal) } : {}),
	};
}

function wrapCommandRunner(runner: CommandRunner, lifecycleSignal: AbortSignal): CommandRunner {
	return (command, args, cmdOptions) =>
		runner(command, args, {
			...cmdOptions,
			signal: mergeAbortSignal(cmdOptions.signal, lifecycleSignal),
		});
}

async function readDurableCursor(
	harness: Harness,
	instanceId: ConversationId,
	key: string,
	context: Context,
): Promise<JsonValue | undefined> {
	const doc = await harness.snapshot(SensorCursorsDoc, instanceId, context);
	if (doc === undefined || !Object.hasOwn(doc.cursors, key)) {
		return undefined;
	}
	const stored = doc.cursors[key];
	return stored === undefined ? undefined : copyJson(stored);
}

async function writeDurableCursor(
	harness: Harness,
	instanceId: ConversationId,
	key: string,
	value: JsonValue,
	context: Context,
): Promise<void> {
	await harness.commit(async (tx) => {
		const draft = await tx.doc(SensorCursorsDoc, instanceId);
		draft.cursors[key] = copyJson(value);
	}, context);
}

async function stopHandles(handles: readonly IngressHandle[]): Promise<void> {
	const pending = handles.map((handle) => stopOneHandle(handle));
	const results = await Promise.allSettled(pending);
	const errors: unknown[] = [];
	for (const result of results) {
		if (result.status === "rejected") {
			errors.push(result.reason);
		}
	}
	rethrowCollected(errors, "failed to stop ingress sensors");
}

async function stopOneHandle(handle: IngressHandle): Promise<void> {
	await handle.stop();
}

function rethrowCollected(errors: readonly unknown[], message: string): void {
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		throw new AggregateError(errors, message);
	}
}
