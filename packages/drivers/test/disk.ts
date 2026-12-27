import type { ChildProcess } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type {
	CommitResult,
	ConversationDocToken,
	DocumentAddress,
	DocumentPoint,
	DocumentRecord,
	Extension,
	Seq,
	SetTimer,
	Storage,
	StorageWrite,
	TaskId,
	Wake,
} from "@earendil-works/pi-durable";
import { createRegistry, defineDoc, Harness, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import type { HandlerTransition, Marking, Net, Place } from "@petrus/petri-net";
import { transitionId } from "@petrus/petri-net";
import type { Clock, NetInstance, Runtime, RuntimeOptions, SourceEvent } from "@petrus/runtime";
import { createRuntime, netInstanceRecord } from "@petrus/runtime";
import type { ResourceLifecycle, TestScope } from "../../../test/test-scope.ts";
import {
	createResourceLifecycle,
	currentTestScope,
	raceWithAbort,
	readRetentionEnv,
	retentionSettings,
	throwIfAborted,
} from "../../../test/test-scope.ts";

export { readRetentionEnv };

/** Creates a temp dir owned by the active test teardown scope (deleted after resources and children close). */
export function makeTempDir(prefix = "petrus-drivers-"): string {
	return currentTestScope().makeTempDir(prefix);
}

/** Registers a spawned child process with the active test teardown scope so it exits before temp dirs are removed. */
export function registerTestChild(child: ChildProcess, options?: { readonly detached?: boolean }): void {
	currentTestScope().registerChild(child, options);
}

/** Shared context for durable driver tests. */
export const context: Context = BACKGROUND_CONTEXT;

/** Optional crash injection boundaries by 0-based storage commit count. */
export type Faults = { readonly crashAtCommit?: number };

/** Deterministic clock and timer scheduler shared by Harness and drivers in tests. */
export type TestClock = Clock & {
	readonly moveTo: (at: number) => void;
	readonly setTimer: SetTimer;
};

/** One simulated process opened against shared memory storage. */
export type Process = ResourceLifecycle & {
	readonly harness: Harness;
	readonly runReady: () => Promise<void>;
	readonly settle: () => Promise<void>;
};

/** Persistent in-memory test disk allowing crash and reopen cycles. */
export type Disk = {
	readonly clock: TestClock;
	readonly open: (faults?: Faults) => Promise<Process>;
	readonly reports: () => readonly unknown[];
};

class SimulatedCrash extends Error {
	constructor(commitIndex: number) {
		super(`simulated crash before commit ${String(commitIndex)}`);
		this.name = "SimulatedCrash";
	}
}

type ArmedTimer = { readonly dueAt: number; readonly fire: () => void; cancelled: boolean };

/** Creates a deterministic clock that fires non-background timers when moved forward. */
export function createClock(initialMs = 0): TestClock {
	let currentMs = initialMs;
	const queue: ArmedTimer[] = [];

	const runDueTimers = (): void => {
		for (const entry of queue) {
			if (!entry.cancelled && entry.dueAt <= currentMs) {
				entry.cancelled = true;
				entry.fire();
			}
		}
	};

	return {
		now: () => currentMs,
		moveTo: (targetMs) => {
			if (targetMs > currentMs) {
				currentMs = targetMs;
			}
			runDueTimers();
		},
		setTimer: (callback, delayMs, options) => {
			if (options.background) {
				return undefined;
			}
			const timer: ArmedTimer = { dueAt: currentMs + Math.max(0, delayMs), fire: callback, cancelled: false };
			queue.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
	};
}

/** Creates a reusable durable disk with `extensions` (or a per-open extension factory) installed on every process. */
export function createDisk(
	extensions: readonly Extension[] | ((openCount: number) => readonly Extension[]),
	clock: TestClock = createClock(),
	backing: Storage = new MemoryStorage(),
): Disk {
	const scope = currentTestScope();
	const capturedReports: unknown[] = [];
	let openCount = 0;

	return {
		clock,
		reports: () => capturedReports,
		open: (faults = {}) =>
			scope.trackOpen(() => {
				openCount += 1;
				const resolved = typeof extensions === "function" ? extensions(openCount) : extensions;
				return openProcess(backing, resolved, clock, faults, capturedReports, scope);
			}),
	};
}

/** Creates a durable disk that constructs a fresh `Runtime` with a unique `nonce` (cold cache) on every `open()`. */
export function createRuntimeDisk<R extends Runtime = Runtime>(
	makeRuntime: (nonce: string) => R,
	clock: TestClock = createClock(),
	backing: Storage = new MemoryStorage(),
): { readonly disk: Disk; readonly runtime: () => R } {
	let current: R | undefined;
	const disk = createDisk(
		(openCount) => {
			current = makeRuntime(`open-${String(openCount)}`);
			return [current.extension];
		},
		clock,
		backing,
	);
	return {
		disk,
		runtime: () => {
			if (current === undefined) {
				throw new Error("disk has not been opened yet");
			}
			return current;
		},
	};
}

/** Runs `body` inside a fresh process and catches simulated storage crashes. */
export async function inProcess(
	disk: Disk,
	faults: Faults,
	body: (proc: Process) => Promise<void>,
): Promise<"done" | "crashed"> {
	const scope = currentTestScope();
	const proc = await disk.open(faults);
	try {
		await body(proc);
		return "done";
	} catch (error: unknown) {
		if (matchesSimulatedCrash(error)) {
			return "crashed";
		}
		scope.recordFailureWaits();
		throw error;
	} finally {
		if (scope.isTearingDown()) {
			await scope.teardownPromise();
		} else {
			await proc.close();
		}
	}
}

async function openProcess(
	backing: Storage,
	extensions: readonly Extension[],
	clock: TestClock,
	faults: Faults,
	capturedReports: unknown[],
	scope: TestScope,
): Promise<Process> {
	const retentionMs = readRetentionEnv();
	const registry = createRegistry();
	extensions.forEach((ext) => {
		registry.install(ext);
	});
	const idleWaiters = new Set<() => void>();
	const notifyWake = (wake: Wake): void => {
		if (!wake.active) {
			for (const done of idleWaiters) {
				done();
			}
			idleWaiters.clear();
		}
	};
	const harness = await Harness.open(
		crashableStorage(backing, faults.crashAtCommit),
		{
			models: createModels(),
			registry,
			now: clock.now,
			setTimer: clock.setTimer,
			onWake: notifyWake,
			onReport: ({ error }) => {
				capturedReports.push(error);
			},
			...retentionSettings(retentionMs),
		},
		withAbortSignal(scope.signal, context),
	);
	const lifecycle = createResourceLifecycle(scope, () => harness.close(context));
	const closedFailure = trackUnexpectedClose(harness);
	const runReady = (): Promise<void> =>
		scope.trackWait("drivers.runReady", (signal) => drainActiveWork(harness, idleWaiters, closedFailure, signal));
	const settle = (): Promise<void> =>
		scope.trackWait("drivers.settle", (signal) => advanceUntilQuiescent(harness, clock, runReady, signal));
	return { ...lifecycle, harness, runReady, settle };
}

function trackUnexpectedClose(harness: Harness): Promise<never> {
	const promise = harness.closed.then((end) => {
		if (end.kind === "closed") {
			throw new Error("Harness closed unexpectedly during wait");
		}
		throw end.error instanceof Error ? end.error : new Error(String(end.error));
	});
	promise.catch(() => undefined);
	return promise;
}

async function drainActiveWork(
	harness: Harness,
	idleWaiters: Set<() => void>,
	closedFailure: Promise<never>,
	signal: AbortSignal,
): Promise<void> {
	harness.resume();
	if (harness.wake().active) {
		const waitForIdle = new Promise<void>((resolve) => {
			idleWaiters.add(resolve);
		});
		await raceWithAbort(Promise.race([waitForIdle, closedFailure]), signal);
	}
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
}

async function advanceUntilQuiescent(
	harness: Harness,
	clock: TestClock,
	runReady: () => Promise<void>,
	signal: AbortSignal,
): Promise<void> {
	for (let step = 0; step < 500; step += 1) {
		throwIfAborted(signal);
		await runReady();
		const nextWakeAt = harness.wake().at;
		if (nextWakeAt === undefined) {
			return;
		}
		clock.moveTo(nextWakeAt);
	}
	throw new Error("drivers test tasks did not settle within 500 clock advances");
}

function crashableStorage(backing: Storage, crashAtCommit: number | undefined): Storage {
	let commitSeq = 0;
	let crashed = false;

	const commitBatch = async (
		batches: readonly (readonly StorageWrite[])[],
		receive: (index: number, seq: Seq) => void,
		callContext: Context,
	): Promise<CommitResult> => {
		let storedCount = 0;
		for (const batch of batches) {
			if (crashed || commitSeq === crashAtCommit) {
				crashed = true;
				throw new SimulatedCrash(commitSeq);
			}
			commitSeq += 1;
			const single = await backing.commit(
				[batch],
				(_, seq) => {
					receive(storedCount, seq);
				},
				callContext,
			);
			if (single.kind === "refused") {
				return { ...single, stored: storedCount };
			}
			storedCount += 1;
		}
		return { kind: "stored", stored: storedCount };
	};

	return new Proxy(backing, {
		get: (target, key): unknown => {
			if (key === "commit") {
				return commitBatch;
			}
			if (key === "close") {
				return (): Promise<void> => Promise.resolve();
			}
			const member: unknown = Reflect.get(target, key, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
}

function matchesSimulatedCrash(error: unknown): boolean {
	return error instanceof SimulatedCrash || (error instanceof SessionFailed && error.cause instanceof SimulatedCrash);
}

function wrapStorageMethodProxy(backing: Storage, methodName: keyof Storage, override: unknown): Storage {
	return new Proxy(backing, {
		get: (target, prop): unknown => {
			if (prop === methodName) {
				return override;
			}
			const member: unknown = Reflect.get(target, prop, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
}

/** Wraps `backing` so the next `failures` `findDocument` calls for `docKind` reject with `makeError()`. */
export function wrapDocReadFaults(
	backing: Storage,
	docKind: string,
	failures: number,
	makeError: () => Error,
): { readonly storage: Storage; readonly remaining: () => number; readonly injected: () => number } {
	let left = failures;
	let count = 0;
	const findDocument = (
		address: DocumentAddress,
		at: DocumentPoint,
		callContext: Context,
	): Promise<DocumentRecord | undefined> => {
		if (left > 0 && address.kind === docKind) {
			left -= 1;
			count += 1;
			return Promise.reject(makeError());
		}
		return backing.findDocument(address, at, callContext);
	};
	return {
		storage: wrapStorageMethodProxy(backing, "findDocument", findDocument),
		remaining: () => left,
		injected: () => count,
	};
}

/** Wraps `backing` so the next `failures` `task(targetTaskId)` reads reject with `makeError()`. */
export function wrapTaskReadFaults(
	backing: Storage,
	targetTaskId: TaskId,
	failures: number,
	makeError: () => Error,
): { readonly storage: Storage; readonly remaining: () => number; readonly injected: () => number } {
	let left = failures;
	let count = 0;
	const task = (id: TaskId, callContext: Context): ReturnType<Storage["task"]> => {
		if (left > 0 && id === targetTaskId) {
			left -= 1;
			count += 1;
			return Promise.reject(makeError());
		}
		return backing.task(id, callContext);
	};
	return {
		storage: wrapStorageMethodProxy(backing, "task", task),
		remaining: () => left,
		injected: () => count,
	};
}

const seedReceiptsDoc: ConversationDocToken<{ receipts: Record<string, string> }> = defineDoc({
	kind: "test.driver-seed-receipts",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ receipts: {} }),
	checkpointWhen: () => false,
});

function seedSourceId(placeName: string): ReturnType<typeof transitionId> {
	return transitionId(`__seed:${placeName}`);
}

function seedSourceFor(place: Place): HandlerTransition<never> {
	return {
		id: seedSourceId(place.id),
		variables: {},
		guard: () => true,
		inputs: [],
		variants: {
			ok: {
				value: place.colourSet,
				outputs: [{ place, expression: (_b, value) => [value] }],
			},
		},
	};
}

function withSeedSources(net: Net, executions: RuntimeOptions["executions"]): Net {
	const transitions = [...net.transitions];
	const existing = new Set<string>(transitions.map(({ id }) => id));
	for (const registered of executions ?? []) {
		if (!existing.has(registered.transition.id)) {
			transitions.push(registered.transition);
			existing.add(registered.transition.id);
		}
	}
	const added = net.places.map(seedSourceFor).filter((src) => !existing.has(src.id));
	return { places: net.places, transitions: [...transitions, ...added] };
}

function tokensToSourceEvents(tokens: Marking): readonly SourceEvent[] {
	const events: SourceEvent[] = [];
	for (const [place, list] of Object.entries(tokens)) {
		const id = seedSourceId(place);
		for (const value of list) {
			events.push({ transition: id, result: { variant: "ok", value } });
		}
	}
	return events;
}

/** Test-only batch helper matching the legacy driver test shape while exercising real source delivery + deduplication. */
type DriverTestInstance = NetInstance & {
	readonly enqueue: (batch: { readonly requestId: string; readonly tokens: Marking }, ctx: Context) => Promise<void>;
};

export type DriverTestRuntime = Omit<Runtime, "instance"> & {
	readonly instance: (
		host: Parameters<Runtime["instance"]>[0],
		conversationId: Parameters<Runtime["instance"]>[1],
	) => DriverTestInstance;
};

/** Wraps `createRuntime` with per-place seed sources so driver tests can deliver token batches via real `deliverInTx`. */
export function createDriverTestRuntime(options: RuntimeOptions): DriverTestRuntime {
	const runtime = createRuntime({ ...options, net: withSeedSources(options.net, options.executions) });
	return {
		...runtime,
		instance: (host, conversationId) => {
			const base = runtime.instance(host, conversationId);
			return {
				...base,
				enqueue: async ({ requestId, tokens }, ctx) => {
					const events = tokensToSourceEvents(tokens);
					const fingerprint = JSON.stringify(events);
					await host.commit(async (tx) => {
						const doc = await tx.doc(seedReceiptsDoc, conversationId);
						const existing = Object.hasOwn(doc.receipts, requestId) ? doc.receipts[requestId] : undefined;
						if (existing !== undefined) {
							if (existing !== fingerprint) {
								throw new Error(`conflicting delivery for ${requestId}`);
							}
							return;
						}
						doc.receipts[requestId] = fingerprint;
						const record = await tx.doc(netInstanceRecord, conversationId);
						if (!record.initialized) {
							await base.initializeInTx(tx, tokens);
						} else {
							await base.deliverInTx(tx, events);
						}
					}, ctx);
				},
			};
		},
	};
}
