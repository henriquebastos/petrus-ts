import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, kill as killProcess, stderr } from "node:process";
import { aroundEach, expect, onTestFinished } from "vitest";

/**
 * Parses `PI_DURABLE_DOCUMENT_RETENTION_MS` strictly:
 * unset or empty returns `undefined`; a nonnegative safe integer returns its numeric value;
 * any other value throws a `RangeError`.
 */
export function readRetentionEnv(...args: readonly [raw?: string | undefined]): number | undefined {
	const value = args.length === 0 ? env.PI_DURABLE_DOCUMENT_RETENTION_MS : args[0];
	if (value === undefined || value === "") {
		return undefined;
	}
	return parseNonNegativeSafeInt(value);
}

/** Returns optional Pi Durable `settings` entry when `retentionMs` is set, or `{}` when omitted. */
export function retentionSettings(retentionMs: number | undefined): {
	readonly settings?: { readonly documentRetentionMs: number };
} {
	return retentionMs === undefined ? {} : { settings: { documentRetentionMs: retentionMs } };
}

function parseNonNegativeSafeInt(value: string): number {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) {
		throw new RangeError(`invalid PI_DURABLE_DOCUMENT_RETENTION_MS: ${JSON.stringify(value)}`);
	}
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed)) {
		throw new RangeError(`PI_DURABLE_DOCUMENT_RETENTION_MS exceeds safe integer: ${value}`);
	}
	return parsed;
}

/** Combines an optional caller `AbortSignal` with a teardown `AbortSignal`. */
export function combineSignals(callerSignal: AbortSignal | undefined, scopeSignal: AbortSignal): AbortSignal {
	return callerSignal === undefined ? scopeSignal : AbortSignal.any([callerSignal, scopeSignal]);
}

/** Throws the signal's abort reason when `signal` is already aborted. */
export function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) {
		throw abortReason(signal.reason);
	}
}

/** Races `promise` against `signal`, cleaning up the abort listener when `promise` settles. */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		return Promise.reject(abortReason(signal.reason));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			reject(abortReason(signal.reason));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(toError(error));
			},
		);
	});
}

function abortReason(reason: unknown): Error {
	return reason instanceof Error ? reason : new Error("test teardown aborted");
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

type TrackedChildEntry = { readonly child: ChildProcess; readonly detached: boolean };

/** Unified per-test teardown scope and active-wait tracker shared across runtime, drivers, and host tests. */
export type TestScope = {
	readonly signal: AbortSignal;
	readonly isTearingDown: () => boolean;
	readonly teardownPromise: () => Promise<void> | undefined;
	readonly setDiagnosticSink: (sink: ((message: string) => void) | undefined) => void;
	readonly onBeforeClose: (fn: () => void | Promise<void>) => void;
	readonly trackOpen: <T>(open: () => Promise<T>) => Promise<T>;
	readonly registerServer: (close: () => Promise<void>) => void;
	readonly registerResource: (close: () => Promise<void>) => void;
	readonly registerChild: (child: ChildProcess, options?: { readonly detached?: boolean }) => void;
	readonly registerProcessGroup: (pid: number) => void;
	readonly makeTempDir: (prefix: string) => string;
	readonly trackWait: <T>(label: string, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;
	readonly recordFailureWaits: () => void;
	readonly activeWaitLabels: () => readonly string[];
	readonly teardown: (failed: boolean) => Promise<void>;
};

const scopes = new Map<string, TestScope>();
const scopeStorage = new AsyncLocalStorage<TestScope>();

type TaskSuiteRef = {
	readonly name: string;
	readonly suite?: TaskSuiteRef | undefined;
};

type TaskRef = {
	readonly name: string;
	readonly file: { readonly filepath: string };
	readonly suite?: TaskSuiteRef | undefined;
};

function formatTaskKey(task: TaskRef): string {
	const parts = [task.name];
	let parent = task.suite;
	while (parent !== undefined && parent.name !== "") {
		parts.unshift(parent.name);
		parent = parent.suite;
	}
	return `${task.file.filepath}::${parts.join(" > ")}`;
}

/**
 * Registers a per-test `aroundEach` hook binding a fresh `TestScope` in `AsyncLocalStorage`
 * before each test attempt (including retries, repeats, and duplicate test names) and tearing it down
 * after all hooks finish.
 */
export function registerTestScopeHooks(): void {
	aroundEach(async (runTest, { task }) => {
		const scope = createScope(formatTaskKey(task), undefined);
		await scopeStorage.run(scope, async () => {
			try {
				await runTest();
			} finally {
				await scope.teardown(task.result?.state === "fail");
			}
		});
	});
}

function currentTestKey(): string | undefined {
	const state = expect.getState();
	if (state.currentTestName === undefined) {
		return undefined;
	}
	return `${state.testPath ?? ""}::${state.currentTestName}`;
}

/** Returns the active per-test teardown scope (from `aroundEach` when loaded, or lazily registered via `onTestFinished`). */
export function currentTestScope(): TestScope {
	const asyncScope = scopeStorage.getStore();
	if (asyncScope !== undefined) {
		return asyncScope;
	}
	const key = currentTestKey();
	if (key === undefined) {
		return createScope("<outside-test>", undefined);
	}
	const existing = scopes.get(key);
	if (existing !== undefined) {
		scopeStorage.enterWith(existing);
		return existing;
	}
	const created = createScope(key, () => {
		if (scopes.get(key) === created) {
			scopes.delete(key);
		}
	});
	scopes.set(key, created);
	scopeStorage.enterWith(created);
	onTestFinished(async (taskContext) => {
		await created.teardown(taskContext.task.result?.state === "fail");
	});
	return created;
}

/** Returns active wait labels tracked for the current test (or `[]` when none exist). */
export function activeWaitLabels(): readonly string[] {
	const asyncScope = scopeStorage.getStore();
	if (asyncScope !== undefined) {
		return asyncScope.activeWaitLabels();
	}
	const key = currentTestKey();
	if (key === undefined) {
		return [];
	}
	return scopes.get(key)?.activeWaitLabels() ?? [];
}

/** Creates an isolated teardown scope (used internally per Vitest test and directly in teardown regression tests). */
export function createIsolatedScope(key: string): TestScope {
	return createScope(key, undefined);
}

/** Shared `onBeforeClose` + memoized `close` lifecycle wired into a `TestScope`. */
export type ResourceLifecycle = {
	readonly onBeforeClose: (fn: () => void | Promise<void>) => void;
	readonly close: () => Promise<void>;
};

/**
 * Attaches idempotent `beforeClose` gate release (with shared in-flight barrier) and memoized close
 * to `scope` for one opened resource.
 */
export function createResourceLifecycle(scope: TestScope, closeResource: () => Promise<void>): ResourceLifecycle {
	const runner = createHookRunner();
	let closing = false;
	let directClosePromise: Promise<void> | undefined;
	const closeDirect = (): Promise<void> => {
		closing = true;
		directClosePromise ??= invokeClose(closeResource);
		return directClosePromise;
	};
	let closePromise: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing = true;
		if (scope.isTearingDown()) {
			return scope.teardownPromise() ?? closeDirect();
		}
		closePromise ??= Promise.resolve().then(() => runExplicitClose(scope, runner, closeDirect));
		return closePromise;
	};
	scope.onBeforeClose(runner.drain);
	scope.registerResource(() => closeWithBeforeHooks(runner.drain, closeDirect));
	return {
		onBeforeClose: (fn) => {
			const runNow = scope.isTearingDown() || closing;
			runner.add(fn, runNow);
			if (runNow) {
				scope.onBeforeClose(runner.drain);
			}
		},
		close,
	};
}

function invokeClose(closeResource: () => Promise<void>): Promise<void> {
	try {
		return closeResource();
	} catch (error) {
		return Promise.reject(toError(error));
	}
}

async function closeWithBeforeHooks(runHooks: () => Promise<void>, closeDirect: () => Promise<void>): Promise<void> {
	const errors: unknown[] = [];
	try {
		await runHooks();
	} catch (error) {
		errors.push(error);
	}
	try {
		await closeDirect();
	} catch (error) {
		errors.push(error);
	}
	rethrowErrors(errors, "resource teardown failed");
}

type HookRunner = {
	readonly add: (fn: () => void | Promise<void>, runNow: boolean) => void;
	readonly hasPending: () => boolean;
	readonly drain: () => Promise<void>;
};

async function runExplicitClose(scope: TestScope, runner: HookRunner, closeDirect: () => Promise<void>): Promise<void> {
	const errors: unknown[] = [];
	try {
		await runner.drain();
	} catch (error) {
		errors.push(error);
	}
	await finishExplicitClose(scope, runner, closeDirect, errors);
	rethrowErrors(errors, "resource close failed");
}

async function finishExplicitClose(
	scope: TestScope,
	runner: HookRunner,
	closeDirect: () => Promise<void>,
	errors: unknown[],
): Promise<void> {
	while (runner.hasPending()) {
		if (scope.isTearingDown()) {
			await scope.teardownPromise();
			return;
		}
		await drainIntoErrors(runner.drain, errors);
	}
	if (scope.isTearingDown()) {
		await scope.teardownPromise();
		return;
	}
	await drainIntoErrors(closeDirect, errors);
}

async function drainIntoErrors(step: () => Promise<void>, errors: unknown[]): Promise<void> {
	try {
		await step();
	} catch (error) {
		errors.push(error);
	}
}

function createHookRunner(): HookRunner {
	const queued: (() => void | Promise<void>)[] = [];
	const inFlight = new Set<Promise<void>>();
	let activeDrain: Promise<void> | undefined;
	let errors: unknown[] = [];

	const startHook = (fn: () => void | Promise<void>): void => {
		const run = Promise.resolve()
			.then(fn)
			.catch((error: unknown) => {
				errors.push(error);
			})
			.finally(() => {
				inFlight.delete(run);
			});
		inFlight.add(run);
	};

	const runWave = async (): Promise<void> => {
		while (queued.length > 0 || inFlight.size > 0) {
			for (const fn of queued.splice(0, queued.length)) {
				startHook(fn);
			}
			if (inFlight.size > 0) {
				await Promise.all([...inFlight]);
			}
		}
		const waveErrors = errors;
		errors = [];
		rethrowErrors(waveErrors, "beforeClose hooks failed");
	};

	const hasPending = (): boolean => queued.length > 0 || inFlight.size > 0 || errors.length > 0;

	return {
		add: (fn, runNow) => {
			if (runNow) {
				startHook(fn);
				return;
			}
			queued.push(fn);
		},
		hasPending,
		drain: () => {
			if (activeDrain !== undefined) {
				return activeDrain;
			}
			if (!hasPending()) {
				return Promise.resolve();
			}
			const wave = runWave();
			activeDrain = wave;
			return wave.finally(() => {
				if (activeDrain === wave) {
					activeDrain = undefined;
				}
			});
		},
	};
}

type ScopeState = {
	tearingDown: boolean;
	teardownPromise: Promise<void> | undefined;
	diagnosticSink: ((message: string) => void) | undefined;
	waitSeq: number;
	readonly controller: AbortController;
	readonly activeWaits: Map<number, string>;
	readonly capturedFailureWaits: string[];
	readonly beforeCloseHooks: (() => void | Promise<void>)[];
	readonly inFlightHooks: Set<Promise<void>>;
	readonly lateHookErrors: unknown[];
	readonly inFlightOpens: Set<Promise<unknown>>;
	readonly servers: (() => Promise<void>)[];
	readonly resources: (() => Promise<void>)[];
	readonly children: TrackedChildEntry[];
	readonly processGroups: Set<number>;
	readonly tempDirs: string[];
};

function newScopeState(): ScopeState {
	return {
		tearingDown: false,
		teardownPromise: undefined,
		diagnosticSink: undefined,
		waitSeq: 0,
		controller: new AbortController(),
		activeWaits: new Map(),
		capturedFailureWaits: [],
		beforeCloseHooks: [],
		inFlightHooks: new Set(),
		lateHookErrors: [],
		inFlightOpens: new Set(),
		servers: [],
		resources: [],
		children: [],
		processGroups: new Set(),
		tempDirs: [],
	};
}

function createScope(key: string, onDisposed: (() => void) | undefined): TestScope {
	const state = newScopeState();
	return {
		signal: state.controller.signal,
		isTearingDown: () => state.tearingDown,
		teardownPromise: () => state.teardownPromise,
		setDiagnosticSink: (sink) => {
			state.diagnosticSink = sink;
		},
		onBeforeClose: (fn) => {
			if (state.tearingDown) {
				runLateBeforeCloseHook(state, fn);
				return;
			}
			state.beforeCloseHooks.push(fn);
		},
		trackOpen: (open) => trackScopeOpen(state, open),
		registerServer: (close) => {
			state.servers.push(close);
		},
		registerResource: (close) => {
			state.resources.push(close);
		},
		registerChild: (child, options) => {
			const entry: TrackedChildEntry = { child, detached: options?.detached === true };
			if (state.tearingDown) {
				killChild(entry);
				throw new Error("cannot register child process after test teardown started");
			}
			state.children.push(entry);
		},
		registerProcessGroup: (pid) => {
			if (pid <= 0) {
				return;
			}
			if (state.tearingDown) {
				killGroupBestEffort(pid);
				throw new Error("cannot register process group after test teardown started");
			}
			state.processGroups.add(pid);
		},
		makeTempDir: (prefix) => createScopedTempDir(state, prefix),
		trackWait: (label, fn) => {
			const promise = runTrackedWait(state, label, fn);
			promise.catch(() => undefined);
			return promise;
		},
		recordFailureWaits: () => {
			for (const label of state.activeWaits.values()) {
				state.capturedFailureWaits.push(label);
			}
		},
		activeWaitLabels: () => [...state.activeWaits.values()],
		teardown: (failed) => {
			state.tearingDown = true;
			state.teardownPromise ??= Promise.resolve().then(() => runTeardown(key, state, failed, onDisposed));
			return state.teardownPromise;
		},
	};
}

function trackScopeOpen<T>(state: ScopeState, open: () => Promise<T>): Promise<T> {
	if (state.tearingDown) {
		return Promise.reject(new Error("cannot open resource after test teardown started"));
	}
	const promise = open();
	const tracked = promise.finally(() => {
		state.inFlightOpens.delete(tracked);
	});
	state.inFlightOpens.add(tracked);
	return tracked;
}

function createScopedTempDir(state: ScopeState, prefix: string): string {
	assertNotTearingDown(state, "cannot create temp dir after test teardown started");
	const dir = mkdtempSync(join(tmpdir(), prefix));
	state.tempDirs.push(dir);
	return dir;
}

function assertNotTearingDown(state: ScopeState, message: string): void {
	if (state.tearingDown) {
		throw new Error(message);
	}
}

async function runTrackedWait<T>(
	state: ScopeState,
	label: string,
	fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	assertNotTearingDown(state, `cannot start wait "${label}" after test teardown started`);
	const id = state.waitSeq;
	state.waitSeq += 1;
	state.activeWaits.set(id, label);
	try {
		return await fn(state.controller.signal);
	} finally {
		state.activeWaits.delete(id);
	}
}

async function runTeardown(
	key: string,
	state: ScopeState,
	failed: boolean,
	onDisposed: (() => void) | undefined,
): Promise<void> {
	const errors: unknown[] = [];
	try {
		try {
			dumpActiveWaitsIfFailed(key, state, failed);
		} catch (error) {
			errors.push(error);
		}
		state.tearingDown = true;
		const pendingOpens = [...state.inFlightOpens];
		for (const open of pendingOpens) {
			void open.catch(() => undefined);
		}
		state.controller.abort(new Error("test teardown"));
		await drainHooks(state, errors);
		await settleInFlightOpens(pendingOpens, state.inFlightOpens, errors);
		await drainHooks(state, errors);
		await closeAllLifo(state.servers, errors);
		await drainHooks(state, errors);
		await closeAllLifo(state.resources, errors);
		await drainHooks(state, errors);
		await terminateChildren(state.children, state.processGroups, errors);
		await drainHooks(state, errors);
		removeTempDirs(state.tempDirs, errors);
	} finally {
		state.diagnosticSink = undefined;
		state.activeWaits.clear();
		state.capturedFailureWaits.length = 0;
		onDisposed?.();
	}
	rethrowErrors(errors, "test teardown failed");
}

async function settleInFlightOpens(
	initial: readonly Promise<unknown>[],
	remaining: ReadonlySet<Promise<unknown>>,
	errors: unknown[],
): Promise<void> {
	const unique = new Set<Promise<unknown>>([...initial, ...remaining]);
	const results = await Promise.allSettled([...unique]);
	for (const result of results) {
		if (result.status === "rejected" && result.reason instanceof AggregateError) {
			errors.push(result.reason);
		}
	}
}

function rethrowErrors(errors: readonly unknown[], summary: string): void {
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		throw new AggregateError(errors, summary);
	}
}

function dumpActiveWaitsIfFailed(key: string, state: ScopeState, failed: boolean): void {
	if (!failed) {
		return;
	}
	const labels = [...new Set([...state.activeWaits.values(), ...state.capturedFailureWaits])];
	if (labels.length === 0) {
		return;
	}
	const message = `[petrus-test-wait] ${key} failed with active waits: ${labels.join(", ")}`;
	if (state.diagnosticSink !== undefined) {
		state.diagnosticSink(message);
		return;
	}
	stderr.write(`${message}\n`);
}

function runLateBeforeCloseHook(state: ScopeState, fn: () => void | Promise<void>): void {
	const run = Promise.resolve()
		.then(fn)
		.catch((error: unknown) => {
			state.lateHookErrors.push(error);
		});
	state.inFlightHooks.add(run);
	void run.finally(() => {
		state.inFlightHooks.delete(run);
	});
}

async function drainHooks(state: ScopeState, errors: unknown[]): Promise<void> {
	while (state.beforeCloseHooks.length > 0 || state.inFlightHooks.size > 0) {
		const snapshot = state.beforeCloseHooks.splice(0, state.beforeCloseHooks.length);
		const results = await Promise.allSettled(snapshot.map((hook) => Promise.resolve().then(hook)));
		for (const result of results) {
			if (result.status === "rejected") {
				errors.push(result.reason);
			}
		}
		await Promise.allSettled([...state.inFlightHooks]);
	}
	errors.push(...state.lateHookErrors.splice(0, state.lateHookErrors.length));
}

async function closeAllLifo(closers: (() => Promise<void>)[], errors: unknown[]): Promise<void> {
	const snapshot = closers.splice(0, closers.length).reverse();
	for (const close of snapshot) {
		try {
			await close();
		} catch (error) {
			errors.push(error);
		}
	}
}

async function terminateChildren(entries: TrackedChildEntry[], groups: Set<number>, errors: unknown[]): Promise<void> {
	while (entries.length > 0 || groups.size > 0) {
		const snapshot = entries.splice(0, entries.length).reverse();
		const groupPids = [...groups];
		groups.clear();
		const results = await Promise.allSettled([
			...snapshot.map((entry) => killAndWaitChild(entry)),
			...groupPids.map((pid) => killAndWaitGroup(pid)),
		]);
		for (const result of results) {
			if (result.status === "rejected") {
				errors.push(result.reason);
			}
		}
	}
}

function isChildAlive(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function isGroupAlive(pid: number): boolean {
	try {
		killProcess(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

function killGroupBestEffort(pid: number): void {
	try {
		killProcess(-pid, "SIGKILL");
	} catch {
		// Process group already exited.
	}
}

function killChild(entry: TrackedChildEntry): void {
	const pid = entry.child.pid;
	if (entry.detached && pid !== undefined) {
		killGroupBestEffort(pid);
	}
	try {
		entry.child.kill("SIGKILL");
	} catch {
		// Child already exited.
	}
}

async function killAndWaitGroup(pid: number): Promise<void> {
	if (!isGroupAlive(pid)) {
		return;
	}
	killGroupBestEffort(pid);
	for (let attempt = 0; attempt < 40; attempt += 1) {
		if (!isGroupAlive(pid)) {
			return;
		}
		await delayMs(50);
	}
	throw new Error(`process group -${String(pid)} remained alive after SIGKILL deadline`);
}

function delayMs(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

async function killAndWaitChild(entry: TrackedChildEntry): Promise<void> {
	if (isChildAlive(entry.child)) {
		await waitChildKill(entry);
	}
	if (entry.detached && entry.child.pid !== undefined) {
		await killAndWaitGroup(entry.child.pid);
	}
}

function waitChildKill(entry: TrackedChildEntry): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onExit = (): void => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			entry.child.off("exit", onExit);
			reject(new Error(`child process ${String(entry.child.pid)} remained alive after SIGKILL deadline`));
		}, 2_000);
		entry.child.once("exit", onExit);
		killChild(entry);
	});
}

function removeTempDirs(dirs: string[], errors: unknown[]): void {
	const snapshot = dirs.splice(0, dirs.length).reverse();
	for (const dir of snapshot) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch (error) {
			errors.push(error);
		}
	}
}
