import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withAbortSignal } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { TestScope } from "../../../test/test-scope.ts";
import { activeWaitLabels, createIsolatedScope, currentTestScope } from "../../../test/test-scope.ts";
import type { AcquireLock, CommandRunner } from "../src/index.ts";
import {
	asConversationId,
	createIngressRegistry,
	createInstanceIngressManager,
	createWebhookRouter,
	defineIngress,
	gitLocalIngress,
	nodeCommandRunner,
	openHostStorage,
	openPetrusHost,
	runCli,
} from "../src/index.ts";
import { createNodeCommandRunner } from "../src/sensors/git-local.ts";
import {
	createNonceSource,
	createTestCliEnv,
	createTestClock,
	ctx,
	makeTempDir,
	openTestHost,
	openTestServer,
	pureOrderPnet,
	readRetentionEnv,
	waitQuiescent,
} from "./helpers.ts";

class GatedCursorStorage extends MemoryStorage {
	blockCursorRead = false;
	blockedKind = "petrus.host.sensor-cursors";
	failNextFindKind: string | undefined;
	failNextFindError: (() => Error) | undefined;
	failNextCommit = false;
	sawCursorAbort = false;
	onBlockedRead: () => void = () => undefined;
	onCommitComplete: (() => void) | undefined;

	private rejectConfiguredFind(): Promise<never> {
		this.failNextFindKind = undefined;
		const makeError = this.failNextFindError;
		this.failNextFindError = undefined;
		return Promise.reject(makeError ? makeError() : new Error("rollback net read failed"));
	}

	override close(): Promise<void> {
		return Promise.resolve();
	}

	override commit(...args: Parameters<MemoryStorage["commit"]>): ReturnType<MemoryStorage["commit"]> {
		if (this.failNextCommit) {
			this.failNextCommit = false;
			return Promise.reject(new Error("simulated-commit-crash"));
		}
		return super.commit(...args).then((committed) => {
			this.onCommitComplete?.();
			return committed;
		});
	}

	override findDocument(
		address: Parameters<MemoryStorage["findDocument"]>[0],
		at: Parameters<MemoryStorage["findDocument"]>[1],
		callCtx: Parameters<MemoryStorage["findDocument"]>[2],
	): ReturnType<MemoryStorage["findDocument"]> {
		if (this.failNextFindKind !== undefined && address.kind === this.failNextFindKind) {
			return this.rejectConfiguredFind();
		}
		if (this.blockCursorRead && address.kind === this.blockedKind) {
			return new Promise((_resolve, reject) => {
				const onAbort = (): void => {
					this.sawCursorAbort = true;
					const reason: unknown = callCtx.abortSignal?.reason;
					reject(reason instanceof Error ? reason : new Error("cursor-read-aborted"));
				};
				if (callCtx.abortSignal?.aborted === true) {
					this.onBlockedRead();
					onAbort();
					return;
				}
				callCtx.abortSignal?.addEventListener("abort", onAbort, { once: true });
				this.onBlockedRead();
			});
		}
		return super.findDocument(address, at, callCtx);
	}
}

async function openScopedStorage(
	sqlitePath: string,
	scope: TestScope,
): Promise<Awaited<ReturnType<typeof openHostStorage>>> {
	const opened = await scope.trackOpen(() => openHostStorage({ sqlitePath }, withAbortSignal(scope.signal, ctx)));
	scope.registerResource(() => opened.close(ctx));
	return opened;
}

function expectAggregateIncludes(err: unknown, message: string): void {
	expect(err).toBeInstanceOf(AggregateError);
	const items = err instanceof AggregateError ? err.errors : [];
	expect(items.some((item) => item instanceof Error && item.message === message)).toBe(true);
}

function createInitFailClock(
	base: ReturnType<typeof createTestClock>,
	makeError: () => Error,
): {
	readonly now: () => number;
	armNext: () => void;
} {
	let armed = false;
	return {
		armNext: () => {
			armed = true;
		},
		now: () => {
			if (armed) {
				armed = false;
				throw makeError();
			}
			return base.now();
		},
	};
}

async function waitForActiveWait(label: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!activeWaitLabels().includes(label)) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for active wait label "${label}"`);
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 5);
		});
	}
}

async function waitForPidFile(pidFile: string, timeoutMs = 5_000): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") {
		if (Date.now() > deadline) {
			throw new Error("timed out waiting for SIGTERM-ignoring child pid file");
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
	}
	return Number(readFileSync(pidFile, "utf8").trim());
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function killProcessIfAlive(pid: number | undefined): void {
	if (pid === undefined) {
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Process already exited.
	}
}

describe("host teardown scope, abort rollback, retention validation, and memoized close", () => {
	test("openPetrusHost rejects invalid documentRetentionMs (including -0) before acquiring storage locks", async () => {
		const dir = makeTempDir("petrus-ret-invalid-");
		let lockAcquired = false;
		const acquireLock: AcquireLock = () => {
			lockAcquired = true;
			return Promise.resolve({ release: () => Promise.resolve() });
		};
		const clock = createTestClock(1_000);
		for (const bad of [-0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(
				openPetrusHost(
					{
						sqlitePath: join(dir, "bad.sqlite"),
						acquireLock,
						clock,
						setTimer: clock.setTimer,
						nonce: createNonceSource("bad-ret"),
						documentRetentionMs: bad,
					},
					ctx,
				),
			).rejects.toThrow(RangeError);
		}
		expect(lockAcquired).toBe(false);
	});

	test("aborts a real locked SQLite open promptly without hanging and allows reopen after holder closes", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-lock-abort-");
		const sqlitePath = join(dir, "locked.sqlite");
		const holder = await openScopedStorage(sqlitePath, scope);
		const controller = new AbortController();
		const clock = createTestClock(1_000);
		try {
			const opening = openTestHost(
				{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("lock-abort") },
				withAbortSignal(controller.signal, ctx),
				scope,
			);
			await new Promise((resolve) => {
				setTimeout(resolve, 25);
			});
			controller.abort(new Error("lock-wait-aborted"));
			await expect(opening).rejects.toThrow();
		} finally {
			await holder.close(ctx);
		}
		const reopened = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("lock-reopen") },
			ctx,
			scope,
		);
		await waitQuiescent(reopened, ctx);
		await reopened.close(ctx);
	});

	test("rolls back mid-open abort after SQLite open and during sensor rehydration so locks and sensors are released", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-mid-abort-");
		const sqlitePath = join(dir, "mid-abort.sqlite");
		const clock = createTestClock(1_000);

		const sensorStarts: string[] = [];
		const sensorStops: string[] = [];
		let abortOnFirstStart: (() => void) | undefined;
		const makeRegistry = (): ReturnType<typeof createIngressRegistry> =>
			createIngressRegistry([
				defineIngress({
					kind: "test.abort-sensor",
					configSchema: obj({ source: str() }),
					start: (_cfg, _emit, env) => {
						const id = env.sensorId ?? "unknown";
						sensorStarts.push(id);
						abortOnFirstStart?.();
						return Promise.resolve({
							stop: () => {
								sensorStops.push(id);
								return Promise.resolve();
							},
						});
					},
				}),
			]);

		const seed = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("seed"),
				ingressRegistry: makeRegistry(),
			},
			ctx,
			scope,
		);
		await seed.deploy({
			workflowId: "wf-sensors",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{ id: "s1", kind: "test.abort-sensor", source: "arrive", config: {} },
				{ id: "s2", kind: "test.abort-sensor", source: "arrive", config: {} },
			],
		});
		await seed.start({ workflowId: "wf-sensors" });
		await waitQuiescent(seed, ctx);
		await seed.close(ctx);

		sensorStarts.length = 0;
		sensorStops.length = 0;
		const bootAbort = new AbortController();
		abortOnFirstStart = () => {
			bootAbort.abort(new Error("sensor-boot-aborted"));
		};
		await expect(
			openTestHost(
				{
					sqlitePath,
					clock,
					setTimer: clock.setTimer,
					nonce: createNonceSource("rehydrate-abort"),
					ingressRegistry: makeRegistry(),
				},
				withAbortSignal(bootAbort.signal, ctx),
				scope,
			),
		).rejects.toThrow("sensor-boot-aborted");
		expect(sensorStarts).toHaveLength(1);
		expect(sensorStops).toStrictEqual(sensorStarts);

		abortOnFirstStart = undefined;
		const recovered = await openScopedStorage(sqlitePath, scope);
		const closeAbort = new AbortController();
		closeAbort.abort(new Error("aborted-close"));
		const closeA = recovered.close(withAbortSignal(closeAbort.signal, ctx));
		const closeB = recovered.close(ctx);
		expect(closeA).toBe(closeB);
		await closeA;

		// Propagates cancellation into env.runCommand during sensor rehydration so aborted openPetrusHost never hangs.
		let blockRehydrateCmd = false;
		let sawRehydrateCmdAbort = false;
		let notifyRehydrateCmdStarted = (): void => undefined;
		const rehydrateCmdStarted = new Promise<void>((resolve) => {
			notifyRehydrateCmdStarted = resolve;
		});
		const rehydrateRunner: CommandRunner = (_cmd, _args, options) => {
			if (!blockRehydrateCmd) {
				return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
			}
			notifyRehydrateCmdStarted();
			return new Promise((_resolve, reject) => {
				options.signal?.addEventListener(
					"abort",
					() => {
						sawRehydrateCmdAbort = true;
						reject(new Error("rehydrate-cmd-aborted"));
					},
					{ once: true },
				);
			});
		};
		const cmdSensorRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.cmd-start",
				configSchema: obj({ source: str() }),
				start: async (_cfg, _emit, env) => {
					await env.runCommand?.("git", ["status"], { cwd: dir });
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		const cmdSqlitePath = join(dir, "cmd-rehydrate.sqlite");
		const cmdSeed = await openTestHost(
			{
				sqlitePath: cmdSqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("cmd-seed"),
				ingressRegistry: cmdSensorRegistry,
				runCommand: rehydrateRunner,
			},
			ctx,
			scope,
		);
		await cmdSeed.deploy({
			workflowId: "wf-cmd",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "cmd-s1", kind: "test.cmd-start", source: "arrive", config: {} }],
		});
		await cmdSeed.start({ workflowId: "wf-cmd" });
		await waitQuiescent(cmdSeed, ctx);
		await cmdSeed.close(ctx);

		blockRehydrateCmd = true;
		const cmdAbort = new AbortController();
		const rehydrating = openTestHost(
			{
				sqlitePath: cmdSqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("cmd-rehydrate"),
				ingressRegistry: cmdSensorRegistry,
				runCommand: rehydrateRunner,
			},
			withAbortSignal(cmdAbort.signal, ctx),
			scope,
		);
		await rehydrateCmdStarted;
		cmdAbort.abort(new Error("rehydrate-open-aborted"));
		await expect(rehydrating).rejects.toThrow();
		expect(sawRehydrateCmdAbort).toBe(true);
		const unlocked = await openScopedStorage(cmdSqlitePath, scope);
		await unlocked.close(ctx);

		// Also propagates host.close() into env.runCommand during host.start() so teardown never hangs.
		sawRehydrateCmdAbort = false;
		const closeStartCmd = new Promise<void>((resolve) => {
			notifyRehydrateCmdStarted = resolve;
		});
		const startAbortHost = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("cmd-start-close"),
				ingressRegistry: cmdSensorRegistry,
				runCommand: rehydrateRunner,
			},
			ctx,
			scope,
		);
		await startAbortHost.deploy({
			workflowId: "wf-cmd-start",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "cmd-s2", kind: "test.cmd-start", source: "arrive", config: {} }],
		});
		const startingCmd = startAbortHost.start({ workflowId: "wf-cmd-start" }).then(
			() => undefined,
			(err: unknown) => err,
		);
		await closeStartCmd;
		await startAbortHost.close(ctx);
		expect(await startingCmd).toBeInstanceOf(Error);
		expect(sawRehydrateCmdAbort).toBe(true);

		// Multi-sensor rehydration abort cancels pending cursor reads started by binding #1 while binding #2 is still starting.
		const gatedStorage = new GatedCursorStorage();
		const cursorReadStarted = new Promise<void>((resolve) => {
			gatedStorage.onBlockedRead = resolve;
		});
		const multiRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.cursor-bg",
				configSchema: obj({ source: str() }),
				start: (_cfg, _emit, env) => {
					const pending = Promise.resolve(env.readCursor?.("k")).catch(() => undefined);
					return {
						stop: async () => {
							await pending;
						},
					};
				},
			}),
			defineIngress({
				kind: "test.cmd-second",
				configSchema: obj({ source: str() }),
				start: async (_cfg, _emit, env) => {
					await env.runCommand?.("git", ["status"], { cwd: dir });
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		blockRehydrateCmd = false;
		const multiSeed = await openTestHost(
			{
				storage: gatedStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("multi-seed"),
				ingressRegistry: multiRegistry,
				runCommand: rehydrateRunner,
			},
			ctx,
			scope,
		);
		await multiSeed.deploy({
			workflowId: "wf-multi",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{ id: "m1", kind: "test.cursor-bg", source: "arrive", config: {} },
				{ id: "m2", kind: "test.cmd-second", source: "arrive", config: {} },
			],
		});
		await multiSeed.start({ workflowId: "wf-multi" });
		await waitQuiescent(multiSeed, ctx);
		await multiSeed.close(ctx);

		gatedStorage.blockCursorRead = true;
		blockRehydrateCmd = true;
		const multiCmdStarted = new Promise<void>((resolve) => {
			notifyRehydrateCmdStarted = resolve;
		});
		const multiAbort = new AbortController();
		const multiOpening = openTestHost(
			{
				storage: gatedStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("multi-rehydrate"),
				ingressRegistry: multiRegistry,
				runCommand: rehydrateRunner,
			},
			withAbortSignal(multiAbort.signal, ctx),
			scope,
		).then(
			() => undefined,
			(err: unknown) => err,
		);
		await Promise.all([cursorReadStarted, multiCmdStarted]);
		multiAbort.abort(new Error("multi-rehydrate-aborted"));
		expect(await multiOpening).toBeInstanceOf(Error);
		expect(gatedStorage.sawCursorAbort).toBe(true);

		// Multi-instance rehydration abort cancels pending cursor reads from instance #1 while instance #2 is starting.
		const crossStorage = new GatedCursorStorage();
		const crossCursorStarted = new Promise<void>((resolve) => {
			crossStorage.onBlockedRead = resolve;
		});
		blockRehydrateCmd = false;
		const crossSeed = await openTestHost(
			{
				storage: crossStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("cross-seed"),
				ingressRegistry: multiRegistry,
				runCommand: rehydrateRunner,
			},
			ctx,
			scope,
		);
		await crossSeed.deploy({
			workflowId: "wf-inst-1",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "c1", kind: "test.cursor-bg", source: "arrive", config: {} }],
		});
		await crossSeed.deploy({
			workflowId: "wf-inst-2",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "c2", kind: "test.cmd-second", source: "arrive", config: {} }],
		});
		await crossSeed.start({ workflowId: "wf-inst-1" });
		await crossSeed.start({ workflowId: "wf-inst-2" });
		await waitQuiescent(crossSeed, ctx);
		await crossSeed.close(ctx);

		crossStorage.blockCursorRead = true;
		blockRehydrateCmd = true;
		const crossCmdStarted = new Promise<void>((resolve) => {
			notifyRehydrateCmdStarted = resolve;
		});
		const crossAbort = new AbortController();
		const crossOpening = openTestHost(
			{
				storage: crossStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("cross-rehydrate"),
				ingressRegistry: multiRegistry,
				runCommand: rehydrateRunner,
			},
			withAbortSignal(crossAbort.signal, ctx),
			scope,
		).then(
			() => undefined,
			(err: unknown) => err,
		);
		await Promise.all([crossCursorStarted, crossCmdStarted]);
		crossAbort.abort(new Error("cross-instance-rehydrate-aborted"));
		expect(await crossOpening).toBeInstanceOf(Error);
		expect(crossStorage.sawCursorAbort).toBe(true);

		// Normal host.close() allows sensors to flush final cursor checkpoints via env.writeCursor during stop().
		const flushStorage = new GatedCursorStorage();
		let persistedPosition: unknown;
		const flushRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.flush-on-stop",
				configSchema: obj({ source: str() }),
				start: async (_cfg, _emit, env) => {
					persistedPosition = await env.readCursor?.("position");
					return {
						stop: async () => {
							await env.writeCursor?.("position", 42);
						},
					};
				},
			}),
		]);
		const flushHost1 = await openTestHost(
			{
				storage: flushStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("flush-1"),
				ingressRegistry: flushRegistry,
			},
			ctx,
			scope,
		);
		await flushHost1.deploy({
			workflowId: "wf-flush",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "f1", kind: "test.flush-on-stop", source: "arrive", config: {} }],
		});
		await flushHost1.start({ workflowId: "wf-flush" });
		await waitQuiescent(flushHost1, ctx);
		await flushHost1.close(ctx);

		const flushHost2 = await openTestHost(
			{
				storage: flushStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("flush-2"),
				ingressRegistry: flushRegistry,
			},
			ctx,
			scope,
		);
		expect(persistedPosition).toBe(42);
		await flushHost2.close(ctx);

		// Post-startup git.local pending cursor read cancels cleanly on host.close() with zero onIngressError calls.
		const gitCursorStorage = new GatedCursorStorage();
		const gitCursorStarted = new Promise<void>((resolve) => {
			gitCursorStorage.onBlockedRead = resolve;
		});
		let releaseGitCmd = (): void => undefined;
		const gitCmdGate = new Promise<void>((resolve) => {
			releaseGitCmd = resolve;
		});
		const gitCursorErrors: unknown[] = [];
		const gitCursorHost = await openTestHost(
			{
				storage: gitCursorStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("git-cursor-close"),
				runCommand: async () => {
					await gitCmdGate;
					return { exitCode: 0, stdout: "deadbeef\n", stderr: "" };
				},
				onIngressError: (err) => gitCursorErrors.push(err),
			},
			ctx,
			scope,
		);
		await gitCursorHost.deploy({
			workflowId: "wf-git-cursor",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "gc1", kind: "git.local", source: "arrive", config: { repoPath: dir, pollIntervalMs: 500 } }],
		});
		await gitCursorHost.start({ workflowId: "wf-git-cursor" });
		gitCursorStorage.blockCursorRead = true;
		releaseGitCmd();
		await gitCursorStarted;
		await gitCursorHost.close(ctx);
		expect(gitCursorStorage.sawCursorAbort).toBe(true);
		expect(gitCursorErrors).toStrictEqual([]);

		// Aborting host.start() after initial admission commits preserves the catalog record for restart recovery.
		const commitAbortStorage = new GatedCursorStorage();
		const commitAbortHost = await openTestHost(
			{
				storage: commitAbortStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("commit-abort-1"),
			},
			ctx,
			scope,
		);
		await commitAbortHost.deploy({ workflowId: "wf-admit", pnetSource: pureOrderPnet, bindings: {} });
		const startAbort = new AbortController();
		let commitCount = 0;
		commitAbortStorage.onCommitComplete = () => {
			commitCount += 1;
			// Commit 1 creates conversation; commit 2 records instance; commit 3 admits initial tokens -> abort before markInstanceInitializedInTx.
			if (commitCount === 3) {
				startAbort.abort(new Error("abort-after-admission"));
			}
		};
		await expect(
			commitAbortHost.start(
				{ workflowId: "wf-admit", initialTokens: { [placeId("ready")]: ["a"] } },
				withAbortSignal(startAbort.signal, ctx),
			),
		).rejects.toThrow("abort-after-admission");
		commitAbortStorage.onCommitComplete = undefined;
		await commitAbortHost.close(ctx);

		const recoveredHost = await openTestHost(
			{
				storage: commitAbortStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("commit-abort-2"),
			},
			ctx,
			scope,
		);
		const recoveredInstances = await recoveredHost.listInstances({}, ctx);
		expect(recoveredInstances).toHaveLength(1);
		expect(recoveredHost.rehydratedVersions).toHaveLength(1);
		await recoveredHost.close(ctx);

		// Eager sensor emissions stay buffered until initial admission commits, so sensor conflicts never poison start() or restart.
		const conflictStorage = new GatedCursorStorage();
		let eagerEmitError = "";
		const conflictRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.eager-conflict",
				configSchema: obj({ source: str() }),
				start: (_cfg, emit) => {
					void emit({
						requestId: "req-conflict",
						events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "a" } }],
					})
						.then(() =>
							emit({
								requestId: "req-conflict",
								events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "b" } }],
							}),
						)
						.catch((err: unknown) => {
							eagerEmitError = err instanceof Error ? err.message : String(err);
						});
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		const conflictHost = await openTestHost(
			{
				storage: conflictStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("conflict-1"),
				ingressRegistry: conflictRegistry,
			},
			ctx,
			scope,
		);
		await conflictHost.deploy({
			workflowId: "wf-conflict",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "e1", kind: "test.eager-conflict", source: "arrive", config: {} }],
		});
		const startedConflict = await conflictHost.start({
			workflowId: "wf-conflict",
			requestId: "req-conflict",
			initialTokens: { [placeId("ready")]: ["a", "a"] },
		});
		await waitQuiescent(conflictHost, ctx);
		expect(eagerEmitError).toContain("conflicting delivery payload or order");
		await conflictHost.close(ctx);

		const afterConflict = await openTestHost(
			{
				storage: conflictStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("conflict-2"),
				ingressRegistry: conflictRegistry,
			},
			ctx,
			scope,
		);
		const conflictInstances = await afterConflict.listInstances({}, ctx);
		expect(conflictInstances).toHaveLength(1);
		expect(conflictInstances[0]?.instanceId).toBe(startedConflict.instanceId);
		await afterConflict.close(ctx);

		// Post-commit storage error during initial enqueue verifies state.log and preserves the committed catalog record.
		const postCommitStorage = new GatedCursorStorage();
		const postCommitHost = await openTestHost(
			{
				storage: postCommitStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("post-commit-1"),
			},
			ctx,
			scope,
		);
		await postCommitHost.deploy({ workflowId: "wf-post-commit", pnetSource: pureOrderPnet, bindings: {} });
		let postCommitCount = 0;
		postCommitStorage.onCommitComplete = () => {
			postCommitCount += 1;
			if (postCommitCount === 3) {
				throw new Error("post-commit-ack-lost");
			}
		};
		await expect(postCommitHost.start({ workflowId: "wf-post-commit" })).rejects.toThrow("post-commit-ack-lost");
		postCommitStorage.onCommitComplete = undefined;
		await postCommitHost.close(ctx);

		const afterPostCommit = await openTestHost(
			{
				storage: postCommitStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("post-commit-2"),
			},
			ctx,
			scope,
		);
		expect(await afterPostCommit.listInstances({}, ctx)).toHaveLength(1);
		await afterPostCommit.close(ctx);

		// Genuine git.local cursor write failure after stop() begins is still reported to onIngressError.
		let rejectWrite = (_err: Error): void => undefined;
		let notifyWriteStarted = (): void => undefined;
		const writeStarted = new Promise<void>((resolve) => {
			notifyWriteStarted = resolve;
		});
		const gitWriteErrors: unknown[] = [];
		const gitWriteHandle = gitLocalIngress.start(
			{ repoPath: dir, pollIntervalMs: 500, emitInitial: false },
			() => Promise.reject(new Error("unexpected emit")),
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "git-write-err",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "cafebabe\n", stderr: "" }),
				readCursor: () => Promise.resolve(undefined),
				writeCursor: () => {
					notifyWriteStarted();
					return new Promise((_resolve, reject) => {
						rejectWrite = reject;
					});
				},
				onError: (err) => gitWriteErrors.push(err),
			},
		);
		await writeStarted;
		const stoppingGitWrite = Promise.resolve(gitWriteHandle).then((handle) => handle.stop());
		rejectWrite(new Error("disk-write-failed"));
		await stoppingGitWrite;
		expect(gitWriteErrors).toHaveLength(1);
		expect(gitWriteErrors[0]).toBeInstanceOf(Error);

		// Cursor read resolving AFTER git.local.stop() starts does not emit any new token.
		let resolveDelayedRead = (_value: undefined): void => undefined;
		let notifyDelayedRead = (): void => undefined;
		const delayedReadStarted = new Promise<void>((resolve) => {
			notifyDelayedRead = resolve;
		});
		let postStopEmits = 0;
		const delayedReadHandle = gitLocalIngress.start(
			{ repoPath: dir, pollIntervalMs: 500, emitInitial: true },
			() => {
				postStopEmits += 1;
				return Promise.reject(new Error("should not emit after stop"));
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "git-read-after-stop",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "feedface\n", stderr: "" }),
				readCursor: () => {
					notifyDelayedRead();
					return new Promise((resolve) => {
						resolveDelayedRead = resolve;
					});
				},
				onError: () => undefined,
			},
		);
		await delayedReadStarted;
		const stoppingDelayedRead = Promise.resolve(delayedReadHandle).then((handle) => handle.stop());
		resolveDelayedRead(undefined);
		await stoppingDelayedRead;
		expect(postStopEmits).toBe(0);

		// Rejected sensor stop() during failed start() rollback (broken policy) still removes the uncommitted catalog record.
		const failingStopConflictStorage = new GatedCursorStorage();
		const badStopClock = createInitFailClock(clock, () => new Error("init-failed"));
		const failingStopConflictRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.conflict-bad-stop",
				configSchema: obj({ source: str() }),
				start: () => {
					badStopClock.armNext();
					return { stop: () => Promise.reject(new Error("stop-rejected-on-rollback")) };
				},
			}),
		]);
		const badStopHost = await openTestHost(
			{
				storage: failingStopConflictStorage,
				clock: badStopClock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("bad-stop-1"),
				ingressRegistry: failingStopConflictRegistry,
			},
			ctx,
			scope,
		);
		await badStopHost.deploy({
			workflowId: "wf-bad-stop",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "bs1", kind: "test.conflict-bad-stop", source: "arrive", config: {} }],
		});
		const badStopErr: unknown = await badStopHost
			.start({
				workflowId: "wf-bad-stop",
				requestId: "req-bad-stop",
				initialTokens: { [placeId("ready")]: ["a", "a"] },
			})
			.catch((err: unknown) => err);
		expectAggregateIncludes(badStopErr, "stop-rejected-on-rollback");
		await badStopHost.close(ctx);

		const afterBadStop = await openTestHost(
			{
				storage: failingStopConflictStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("bad-stop-2"),
				ingressRegistry: failingStopConflictRegistry,
			},
			ctx,
			scope,
		);
		expect(await afterBadStop.listInstances({}, ctx)).toStrictEqual([]);
		await afterBadStop.close(ctx);

		// Concurrent host.close() during failed start() rollback waits for catalog deletion before closing harness.
		const raceStorage = new GatedCursorStorage();
		let releaseStopGate = (): void => undefined;
		let notifyStopEntered = (): void => undefined;
		const stopEntered = new Promise<void>((resolve) => {
			notifyStopEntered = resolve;
		});
		scope.onBeforeClose(() => {
			releaseStopGate();
		});
		const raceClock = createInitFailClock(clock, () => new Error("init-failed"));
		const raceRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.conflict-slow-stop",
				configSchema: obj({ source: str() }),
				start: () => {
					raceClock.armNext();
					return {
						stop: async () => {
							notifyStopEntered();
							await new Promise<void>((resolve) => {
								releaseStopGate = resolve;
							});
						},
					};
				},
			}),
		]);
		const raceHost = await openTestHost(
			{
				storage: raceStorage,
				clock: raceClock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("race-1"),
				ingressRegistry: raceRegistry,
			},
			ctx,
			scope,
		);
		await raceHost.deploy({
			workflowId: "wf-race",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "r1", kind: "test.conflict-slow-stop", source: "arrive", config: {} }],
		});
		const racingStart = raceHost
			.start({
				workflowId: "wf-race",
				requestId: "req-race",
				initialTokens: { [placeId("ready")]: ["a", "a"] },
			})
			.catch((err: unknown) => err);
		await stopEntered;
		const racingClose = raceHost.close(ctx);
		releaseStopGate();
		await Promise.all([racingStart, racingClose]);

		const afterRace = await openTestHost(
			{
				storage: raceStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("race-2"),
				ingressRegistry: raceRegistry,
			},
			ctx,
			scope,
		);
		expect(await afterRace.listInstances({}, ctx)).toStrictEqual([]);
		await afterRace.close(ctx);

		// Stopping git.local while a legacy pending cursor is being replayed suppresses any second emission for the newer HEAD.
		let resolvePendingReplay = (): void => undefined;
		let notifyPendingReplay = (): void => undefined;
		const pendingReplayStarted = new Promise<void>((resolve) => {
			notifyPendingReplay = resolve;
		});
		let emitsDuringStop = 0;
		const writeStopHandle = gitLocalIngress.start(
			{ repoPath: dir, pollIntervalMs: 500, emitInitial: true },
			() => {
				emitsDuringStop += 1;
				notifyPendingReplay();
				return new Promise((resolve) => {
					resolvePendingReplay = () => {
						resolve({ kind: "applied", at: 0, firingIds: [] });
					};
				});
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "git-write-stop",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "sha-2\n", stderr: "" }),
				readCursor: () => Promise.resolve({ lastSha: "", seq: 0, pending: { seq: 1, sha: "sha-1", base: "" } }),
				onError: () => undefined,
			},
		);
		await pendingReplayStarted;
		const stoppingWrite = Promise.resolve(writeStopHandle).then((handle) => handle.stop());
		resolvePendingReplay();
		await stoppingWrite;
		expect(emitsDuringStop).toBe(1);

		// Policy aborting caller signal + throwing an independent AbortError rolls back catalog so restart never runs it.
		const policyAbortStorage = new GatedCursorStorage();
		const policyAbort = new AbortController();
		const policyAbortClock = createInitFailClock(clock, () => {
			policyAbort.abort(new Error("caller-aborted"));
			return new DOMException("policy-abort", "AbortError");
		});
		const policyAbortRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.arm-abort",
				configSchema: obj({ source: str() }),
				start: () => {
					policyAbortClock.armNext();
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		const policyAbortHost = await openTestHost(
			{
				storage: policyAbortStorage,
				clock: policyAbortClock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("policy-abort-1"),
				ingressRegistry: policyAbortRegistry,
			},
			ctx,
			scope,
		);
		await policyAbortHost.deploy({
			workflowId: "wf-pa",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "pa1", kind: "test.arm-abort", source: "arrive", config: {} }],
		});
		await expect(
			policyAbortHost.start(
				{ workflowId: "wf-pa", requestId: "req-pa", initialTokens: { [placeId("ready")]: ["a", "a"] } },
				withAbortSignal(policyAbort.signal, ctx),
			),
		).rejects.toThrow("policy-abort");
		await policyAbortHost.close(ctx);
		const afterPolicyAbort = await openTestHost(
			{ storage: policyAbortStorage, clock, setTimer: clock.setTimer, nonce: createNonceSource("policy-abort-2") },
			ctx,
			scope,
		);
		expect(await afterPolicyAbort.listInstances({}, ctx)).toStrictEqual([]);
		await afterPolicyAbort.close(ctx);

		// Policy error mentioning "aborted" during concurrent host.close() is never masked as "ingress manager stopped".
		const maskStorage = new GatedCursorStorage();
		const maskHolder: { current?: Awaited<ReturnType<typeof openPetrusHost>> } = {};
		let concurrentClose: Promise<void> | undefined;
		const maskClock = createInitFailClock(clock, () => {
			concurrentClose = maskHolder.current?.close(ctx);
			return new Error("policy rejected a previously aborted request");
		});
		const maskRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.mask-sensor",
				configSchema: obj({ source: str() }),
				start: () => {
					maskClock.armNext();
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		const maskHost = await openTestHost(
			{
				storage: maskStorage,
				clock: maskClock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("mask-1"),
				ingressRegistry: maskRegistry,
			},
			ctx,
			scope,
		);
		maskHolder.current = maskHost;
		await maskHost.deploy({
			workflowId: "wf-mask",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "m1", kind: "test.mask-sensor", source: "arrive", config: {} }],
		});
		await expect(
			maskHost.start({
				workflowId: "wf-mask",
				requestId: "req-mask",
				initialTokens: { [placeId("ready")]: ["a", "a"] },
			}),
		).rejects.toThrow("policy rejected a previously aborted request");
		await concurrentClose;

		// Independent cursor AbortError and spawn ENOENT preceding handle.stop() in the same turn both reach env.onError.
		let rejectIndepCursor = (_err: Error): void => undefined;
		let notifyIndepCursor = (): void => undefined;
		const indepCursorStarted = new Promise<void>((resolve) => {
			notifyIndepCursor = resolve;
		});
		const indepCursorErrors: unknown[] = [];
		const indepCursorHandle = await gitLocalIngress.start(
			{ repoPath: dir, pollIntervalMs: 500, emitInitial: false },
			() => Promise.reject(new Error("unexpected emit")),
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "git-indep-cursor",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "deadbeef\n", stderr: "" }),
				readCursor: () => {
					notifyIndepCursor();
					return new Promise((_resolve, reject) => {
						rejectIndepCursor = reject;
					});
				},
				onError: (err) => indepCursorErrors.push(err),
			},
		);
		await indepCursorStarted;
		rejectIndepCursor(new DOMException("db-aborted", "AbortError"));
		await indepCursorHandle.stop();
		expect(indepCursorErrors.some((err) => err instanceof Error && err.message === "db-aborted")).toBe(true);

		let resolveEnoent = (_res: {
			readonly exitCode: number | null;
			readonly stdout: string;
			readonly stderr: string;
		}): void => undefined;
		let notifyEnoent = (): void => undefined;
		const enoentStarted = new Promise<void>((resolve) => {
			notifyEnoent = resolve;
		});
		const enoentErrors: unknown[] = [];
		const enoentHandle = await gitLocalIngress.start(
			{ repoPath: dir, pollIntervalMs: 500, emitInitial: false },
			() => Promise.reject(new Error("unexpected emit")),
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "git-enoent",
				runCommand: () => {
					notifyEnoent();
					return new Promise((resolve) => {
						resolveEnoent = resolve;
					});
				},
				onError: (err) => enoentErrors.push(err),
			},
		);
		await enoentStarted;
		resolveEnoent({ exitCode: null, stdout: "", stderr: "spawn git ENOENT" });
		await enoentHandle.stop();
		expect(enoentErrors.some((err) => err instanceof Error && err.message.includes("spawn git ENOENT"))).toBe(true);
	});

	test("stops all sensors, closes harness and storage, handles reentrant close, and cancels in-flight sensors and git polls on close", async () => {
		const dir = makeTempDir("petrus-sensor-stop-");
		const sqlitePath = join(dir, "sensor-stop.sqlite");
		const clock = createTestClock(1_000);
		const retentionMs = readRetentionEnv();
		const stopped: string[] = [];
		const hostHolder: { current?: Awaited<ReturnType<typeof openPetrusHost>> } = {};
		let reentrantPromise: Promise<void> | undefined;
		const registry = createIngressRegistry([
			defineIngress({
				kind: "test.failing-stop",
				configSchema: obj({ source: str() }),
				start: (_cfg, _emit, env) =>
					Promise.resolve({
						stop: () => {
							const id = env.sensorId ?? "unknown";
							stopped.push(id);
							if (id.endsWith("s1") && hostHolder.current !== undefined) {
								reentrantPromise = hostHolder.current.close(ctx);
								return Promise.reject(new Error("s1-stop-failed"));
							}
							return Promise.resolve();
						},
					}),
			}),
		]);
		const scope = currentTestScope();
		const host = await scope.trackOpen(() =>
			openPetrusHost(
				{
					sqlitePath,
					clock,
					setTimer: clock.setTimer,
					nonce: createNonceSource("stop-err"),
					ingressRegistry: registry,
					...(retentionMs !== undefined ? { documentRetentionMs: retentionMs } : {}),
				},
				withAbortSignal(scope.signal, ctx),
			),
		);
		scope.registerResource(() => host.close(ctx).catch(() => undefined));
		hostHolder.current = host;
		try {
			await host.deploy({
				workflowId: "wf-stop",
				pnetSource: pureOrderPnet,
				bindings: {},
				ingress: [
					{ id: "s1", kind: "test.failing-stop", source: "arrive", config: {} },
					{ id: "s2", kind: "test.failing-stop", source: "arrive", config: {} },
				],
			});
			await host.start({ workflowId: "wf-stop" });
			await waitQuiescent(host, ctx);

			const closePromise = host.close(ctx);
			await expect(closePromise).rejects.toThrow("s1-stop-failed");
			expect(reentrantPromise).toBe(closePromise);
			expect(stopped).toHaveLength(2);
		} finally {
			await host.close(ctx).catch(() => undefined);
		}

		// Harness and SQLite lock were still released despite sensor s1 stop rejection.
		const reopened = await openScopedStorage(sqlitePath, scope);
		await reopened.close(ctx);

		// Async sensor resolving AFTER host.close() starts is immediately stopped and never remains active.
		let releaseSlowStart = (): void => undefined;
		const slowStartGate = new Promise<void>((resolve) => {
			releaseSlowStart = resolve;
		});
		let slowStopped = false;
		const slowHost = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("slow-sensor"),
				ingressRegistry: createIngressRegistry([
					defineIngress({
						kind: "test.slow-start",
						configSchema: obj({ source: str() }),
						start: async () => {
							await slowStartGate;
							return {
								stop: () => {
									slowStopped = true;
									return Promise.resolve();
								},
							};
						},
					}),
				]),
			},
			ctx,
		);
		await slowHost.deploy({
			workflowId: "wf-slow",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "slow", kind: "test.slow-start", source: "arrive", config: {} }],
		});
		const starting = slowHost.start({ workflowId: "wf-slow" });
		await new Promise((resolve) => {
			setTimeout(resolve, 10);
		});
		const closingSlow = slowHost.close(ctx);
		releaseSlowStart();
		await Promise.allSettled([starting, closingSlow]);
		await closingSlow;
		expect(slowStopped).toBe(true);
		expect(slowHost.activeIngressCount()).toBe(0);

		// git.local poll receives an AbortSignal that aborts when host closes.
		let sawGitAbort = false;
		let notifyGitStarted = (): void => undefined;
		const gitStarted = new Promise<void>((resolve) => {
			notifyGitStarted = resolve;
		});
		const abortableGitRunner: CommandRunner = (_cmd, _args, options) =>
			new Promise((_resolve, reject) => {
				notifyGitStarted();
				options.signal?.addEventListener(
					"abort",
					() => {
						sawGitAbort = true;
						reject(new Error("git-poll-aborted"));
					},
					{ once: true },
				);
			});
		const gitHost = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("git-abort"),
				runCommand: abortableGitRunner,
			},
			ctx,
		);
		await gitHost.deploy({
			workflowId: "wf-git",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{
					id: "g1",
					kind: "git.local",
					source: "arrive",
					config: { repoPath: "/tmp/repo", repoId: "r", pollIntervalMs: 500 },
				},
			],
		});
		await gitHost.start({ workflowId: "wf-git" });
		await gitStarted;
		await gitHost.close(ctx);
		expect(sawGitAbort).toBe(true);

		// Default nodeCommandRunner git.local immediate shutdown reports zero spurious onIngressError calls.
		const defaultGitErrors: unknown[] = [];
		const defaultGitHost = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("git-default-close"),
				onIngressError: (err) => defaultGitErrors.push(err),
			},
			ctx,
		);
		await defaultGitHost.deploy({
			workflowId: "wf-git-default",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "g-default", kind: "git.local", source: "arrive", config: { repoPath: process.cwd() } }],
		});
		await defaultGitHost.start({ workflowId: "wf-git-default" });
		await defaultGitHost.close(ctx);
		expect(defaultGitErrors).toStrictEqual([]);

		// nodeCommandRunner waits for a SIGTERM-ignoring child to die (via bounded SIGKILL) before settling on abort.
		const pidFile = join(dir, "ignorer.pid");
		const ignorerAbort = new AbortController();
		let childPid: number | undefined;
		currentTestScope().onBeforeClose(() => {
			ignorerAbort.abort(new Error("scope-teardown"));
			killProcessIfAlive(childPid);
		});
		const ignorerRun = nodeCommandRunner(
			process.execPath,
			[
				"-e",
				"const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);",
				pidFile,
			],
			{ cwd: dir, signal: ignorerAbort.signal },
		);
		try {
			childPid = await waitForPidFile(pidFile);
			ignorerAbort.abort(new Error("stop-sigterm-ignorer"));
			await expect(ignorerRun).rejects.toThrow("stop-sigterm-ignorer");
			expect(isProcessAlive(childPid)).toBe(false);
		} finally {
			ignorerAbort.abort(new Error("cleanup"));
			killProcessIfAlive(childPid);
		}

		// Direct createInstanceIngressManager regression: hold sensor 1 stop(), have sensor 2 call manager.stopAll()
		// synchronously inside start() and reject on rollback stop(), then release sensor 1 -> both reject with rollback error.
		let releaseFirstStop = (): void => undefined;
		const firstStopGate = new Promise<void>((resolve) => {
			releaseFirstStop = resolve;
		});
		const managerHolder: { current?: ReturnType<typeof createInstanceIngressManager> } = {};
		let stopAllDuringStart: Promise<void> | undefined;
		const directHost = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("direct-ing") },
			ctx,
		);
		const parsedPure = readNet(pureOrderPnet);
		if (!parsedPure.ok) {
			throw new Error("expected valid pureOrderPnet");
		}
		const directRuntime = createRuntime({
			name: "direct-ingress-rt",
			nonce: "direct-rt-1",
			net: parsedPure.value.net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const directInstance = directRuntime.instance(directHost.harness, asConversationId(1));
		const directRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.hold-stop",
				configSchema: obj({ source: str() }),
				start: () => ({
					stop: () => firstStopGate,
				}),
			}),
			defineIngress({
				kind: "test.reentrant-start",
				configSchema: obj({ source: str() }),
				start: () => {
					stopAllDuringStart = managerHolder.current?.stopAll();
					return {
						stop: () => Promise.reject(new Error("reentrant-rollback-boom")),
					};
				},
			}),
		]);
		const manager = createInstanceIngressManager({
			harness: directHost.harness,
			registry: directRegistry,
			webhooks: createWebhookRouter(),
			clock,
			setTimer: clock.setTimer,
			bootId: "direct-boot",
			onError: () => undefined,
		});
		managerHolder.current = manager;
		await manager.startForInstance(
			asConversationId(1),
			[{ id: "s-hold", kind: "test.hold-stop", source: "arrive", config: {} }],
			directInstance,
		);
		const start2Err: unknown = await manager
			.startForInstance(
				asConversationId(2),
				[{ id: "s-reentrant", kind: "test.reentrant-start", source: "arrive", config: {} }],
				directRuntime.instance(directHost.harness, asConversationId(2)),
			)
			.catch((err: unknown) => err);
		expectAggregateIncludes(start2Err, "reentrant-rollback-boom");
		releaseFirstStop();
		const stopAllErr: unknown = await stopAllDuringStart?.catch((err: unknown) => err);
		expect(stopAllErr).toBeInstanceOf(Error);
		expect(stopAllErr instanceof Error ? stopAllErr.message : "").toBe("reentrant-rollback-boom");
		// Starting a binding after stopAll() rejects rather than silently skipping registration.
		await expect(
			manager.startForInstance(
				asConversationId(3),
				[{ id: "s-after-stop", kind: "test.hold-stop", source: "arrive", config: {} }],
				directInstance,
			),
		).rejects.toThrow("ingress manager stopped");
	});

	test("memoizes concurrent close promises on PetrusHost and PetrusServer, rejects delayed host restart, and preserves server-before-host teardown order", async () => {
		const clock = createTestClock(1_000);
		const isoScope = createIsolatedScope("synthetic::host-order");
		const order: string[] = [];
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("memo-close") },
			ctx,
			isoScope,
		);
		const server = await openTestServer({ host, port: 0 }, isoScope);
		const srvClose1 = server.close();
		const srvClose2 = server.close();
		expect(srvClose1).toBe(srvClose2);
		await srvClose1;

		const hostClose1 = host.close(ctx);
		const hostClose2 = host.close(ctx);
		expect(hostClose1).toBe(hostClose2);
		await hostClose1;

		// Verify synchronous explicit host.close() immediately after teardown starts waits for servers to close first,
		// observing the real host harness close, and delayed restarts reject synchronously.
		const host2 = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("order-host") },
			ctx,
			isoScope,
		);
		void host2.harness.closed.then(() => {
			order.push("realHostHarnessClosed");
		});
		let finishServerClose = (): void => undefined;
		const serverCloseGate = new Promise<void>((resolve) => {
			finishServerClose = resolve;
		});
		isoScope.registerServer(async () => {
			order.push("serverCloseStart");
			await serverCloseGate;
			order.push("serverCloseEnd");
		});
		const teardownPromise = isoScope.teardown(false);
		const explicitDuringTeardown = host2.close(ctx);
		await expect(
			openTestHost(
				{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("late-host") },
				ctx,
				isoScope,
			),
		).rejects.toThrow("teardown started");
		finishServerClose();
		await Promise.all([teardownPromise, explicitDuringTeardown]);
		expect(order).toStrictEqual(["serverCloseStart", "serverCloseEnd", "realHostHarnessClosed"]);
	});

	test("cancels CLI run blocked in waitUntilQuiescent on scope teardown and dumps active wait label", async () => {
		const dir = makeTempDir("petrus-cli-cancel-");
		writeFileSync(
			join(dir, "gated.pnet"),
			`
net cli_gated
colour Item = "a"
place (ready): Item
place (done): Item
marking initial (ready) <- "a"
(ready) -x-> [step]
handler [step]
  variant ok: -x-> (done)
  variant fail: -x-> (done)
`,
			"utf8",
		);
		writeFileSync(
			join(dir, "workflow.toml"),
			`
workflowId = "cli-gated"
net = "./gated.pnet"

[bindings.step]
driver = "shell"
[bindings.step.config]
command = "echo"
args = ["{{x}}"]
`,
			"utf8",
		);
		let releaseStep = (): void => undefined;
		const stepGate = new Promise<void>((resolve) => {
			releaseStep = resolve;
		});
		const diagnostics: string[] = [];
		const scope = currentTestScope();
		scope.setDiagnosticSink((line) => {
			diagnostics.push(line);
		});
		scope.onBeforeClose(() => {
			releaseStep();
		});
		const env = createTestCliEnv(dir, {
			shellRunner: {
				run: async () => {
					await stepGate;
					return { exitCode: 0, stdout: "ok", stderr: "" };
				},
			},
		});
		const cliPromise = runCli(["run", "workflow.toml", "--once"], env);
		try {
			await waitForActiveWait("host.waitUntilQuiescent");
			await scope.teardown(true);
			const result = await cliPromise;
			expect(result.exitCode).toBe(1);
			expect(diagnostics.some((line) => line.includes("host.waitUntilQuiescent"))).toBe(true);
		} finally {
			releaseStep();
		}
	});

	test("handles policy rollback read failures, blocked rollback abort on close, real spawn ENOENT, descendant pipe close, maxBuffer, and host-close git cancellation", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-edge-regressions-");
		const clock = createTestClock(1_000);

		// 1a: Policy throwing an AbortError (even wrapped in AggregateError by failing sensor stop()) + failing next read still rolls back catalog.
		const policyStorage = new GatedCursorStorage();
		const policyAbort = new AbortController();
		const policyClock = createInitFailClock(clock, () => {
			policyAbort.abort(new Error("caller-abort"));
			return new DOMException("policy-abort", "AbortError");
		});
		const policyFailStopRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.policy-bad-stop",
				configSchema: obj({ source: str() }),
				start: () => {
					policyClock.armNext();
					return { stop: () => Promise.reject(new Error("policy-stop-fail")) };
				},
			}),
		]);
		const policyHost = await openTestHost(
			{
				storage: policyStorage,
				clock: policyClock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("edge-1a-1"),
				ingressRegistry: policyFailStopRegistry,
			},
			ctx,
			scope,
		);
		await policyHost.deploy({
			workflowId: "wf-1a",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [{ id: "p1a", kind: "test.policy-bad-stop", source: "arrive", config: {} }],
		});
		const policyStartErr: unknown = await policyHost
			.start(
				{ workflowId: "wf-1a", requestId: "req-1a", initialTokens: { [placeId("ready")]: ["a", "a"] } },
				withAbortSignal(policyAbort.signal, ctx),
			)
			.catch((err: unknown) => err);
		expectAggregateIncludes(policyStartErr, "policy-stop-fail");
		await policyHost.close(ctx);
		const after1a = await openTestHost(
			{ storage: policyStorage, clock, setTimer: clock.setTimer, nonce: createNonceSource("edge-1a-2") },
			ctx,
			scope,
		);
		expect(await after1a.listInstances({}, ctx)).toStrictEqual([]);
		await after1a.close(ctx);

		// 1b: Aborted initial read + blocked verification read canceled on host.close() rolls back uncommitted catalog so restart never runs it.
		const blockedReadStorage = new GatedCursorStorage();
		blockedReadStorage.blockedKind = "petrus.net-instance";
		const callerAbort1b = new AbortController();
		let notifyVerifyBlocked = (): void => undefined;
		const verifyBlocked = new Promise<void>((resolve) => {
			notifyVerifyBlocked = resolve;
		});
		const blockedVerifyHost = await openTestHost(
			{
				storage: blockedReadStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("edge-1b-1"),
				documentRetentionMs: 0,
			},
			ctx,
			scope,
		);
		await blockedVerifyHost.deploy({ workflowId: "wf-1b", pnetSource: pureOrderPnet, bindings: {} });
		let netReads1b = 0;
		blockedReadStorage.blockCursorRead = true;
		blockedReadStorage.onBlockedRead = () => {
			netReads1b += 1;
			if (netReads1b === 1) {
				callerAbort1b.abort(new Error("caller-abort-1b"));
			} else if (netReads1b === 2) {
				notifyVerifyBlocked();
			}
		};
		const pendingStart1b = blockedVerifyHost
			.start({ workflowId: "wf-1b" }, withAbortSignal(callerAbort1b.signal, ctx))
			.catch((err: unknown) => err);
		await verifyBlocked;
		blockedReadStorage.sawCursorAbort = false;
		await blockedVerifyHost.close(ctx);
		const err1b = await pendingStart1b;
		expect(err1b).toBeInstanceOf(Error);
		expect(blockedReadStorage.sawCursorAbort).toBe(true);
		blockedReadStorage.blockCursorRead = false;
		const after1b = await openTestHost(
			{ storage: blockedReadStorage, clock, setTimer: clock.setTimer, nonce: createNonceSource("edge-1b-2") },
			ctx,
			scope,
		);
		expect(await after1b.listInstances({}, ctx)).toStrictEqual([]);
		// Aborted initial read followed by an unblocked healthy verification read checks state.log and rolls back cleanly.
		const unblockedAbort = new AbortController();
		blockedReadStorage.blockCursorRead = true;
		blockedReadStorage.onBlockedRead = () => {
			blockedReadStorage.blockCursorRead = false;
			unblockedAbort.abort(new Error("caller-abort-unblocked"));
		};
		await expect(after1b.start({ workflowId: "wf-1b" }, withAbortSignal(unblockedAbort.signal, ctx))).rejects.toThrow(
			"caller-abort-unblocked",
		);
		expect(await after1b.listInstances({}, ctx)).toStrictEqual([]);
		await after1b.close(ctx);

		// 1c (rehydration order): Two uninitialized instances sharing /busy fail boot BEFORE EITHER admits initial tokens.
		const rehydrateConflictStorage = new GatedCursorStorage();
		let holdSeedGate = true;
		let seedGateHits = 0;
		let notifyBothSeeded = (): void => undefined;
		const bothSeeded = new Promise<void>((resolve) => {
			notifyBothSeeded = resolve;
		});
		const seedGateReleases: (() => void)[] = [];
		scope.onBeforeClose(() => {
			for (const release of seedGateReleases.splice(0, seedGateReleases.length)) {
				release();
			}
		});
		const seedGateRegistry = createIngressRegistry([
			defineIngress({
				kind: "test.seed-gate",
				configSchema: obj({ source: str() }),
				start: async (_cfg, emit) => {
					if (holdSeedGate) {
						seedGateHits += 1;
						if (seedGateHits === 2) {
							notifyBothSeeded();
						}
						await new Promise<void>((resolve) => {
							seedGateReleases.push(resolve);
						});
						return { stop: () => Promise.resolve() };
					}
					// Simulate an eager sensor whose stop() awaits its buffered initial emit (like fs.watch emitInitial: true).
					const pendingEmit = emit({
						requestId: "eager-seed-init",
						events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "a" } }],
					}).catch(() => undefined);
					return {
						stop: async () => {
							await pendingEmit;
						},
					};
				},
			}),
			defineIngress({
				kind: "test.shared-wh",
				configSchema: obj({ source: str() }),
				start: (_cfg, _emit, env) => {
					const unregister = env.registerWebhook?.("/busy", () => Promise.resolve({ status: 200, body: {} }));
					return {
						stop: () => {
							unregister?.();
							return Promise.resolve();
						},
					};
				},
			}),
		]);
		const seedConflictHost = await openTestHost(
			{
				storage: rehydrateConflictStorage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("edge-1c-seed"),
				ingressRegistry: seedGateRegistry,
			},
			ctx,
			scope,
		);
		await seedConflictHost.deploy({
			workflowId: "wf-rehydrate-conflict",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{ id: "sg", kind: "test.seed-gate", source: "arrive", config: {} },
				{ id: "wh-busy", kind: "test.shared-wh", source: "arrive", config: {} },
			],
		});
		const seedAbort = new AbortController();
		const seed1 = seedConflictHost
			.start(
				{ workflowId: "wf-rehydrate-conflict", requestId: "seed-req-1" },
				withAbortSignal(seedAbort.signal, ctx),
			)
			.catch(() => undefined);
		const seed2 = seedConflictHost
			.start(
				{ workflowId: "wf-rehydrate-conflict", requestId: "seed-req-2" },
				withAbortSignal(seedAbort.signal, ctx),
			)
			.catch(() => undefined);
		await bothSeeded;
		// Fail rollback commits so both uninitialized catalog records survive like a hard crash before admission.
		rehydrateConflictStorage.failNextCommit = true;
		seedAbort.abort(new Error("crash-both-seeds"));
		for (const release of seedGateReleases) {
			release();
		}
		await Promise.all([seed1, seed2]);
		rehydrateConflictStorage.failNextCommit = false;
		await seedConflictHost.close(ctx);
		holdSeedGate = false;
		let policyRanDuringConflict = false;
		await expect(
			openTestHost(
				{
					storage: rehydrateConflictStorage,
					clock,
					setTimer: clock.setTimer,
					nonce: createNonceSource("edge-1c-conflict"),
					ingressRegistry: seedGateRegistry,
					policy: (enabled) => {
						policyRanDuringConflict = true;
						return definitionOrder(enabled);
					},
				},
				ctx,
				scope,
			),
		).rejects.toThrow("already registered");
		expect(policyRanDuringConflict).toBe(false);

		// 1c (spawn ENOENT): Real default nodeCommandRunner with missing cwd reports spawn ENOENT to onIngressError even on immediate close.
		const missingDirErrors: unknown[] = [];
		const missingDirHost = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("edge-1c"),
				onIngressError: (err) => missingDirErrors.push(err),
			},
			ctx,
			scope,
		);
		await missingDirHost.deploy({
			workflowId: "wf-1c",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{ id: "g-missing", kind: "git.local", source: "arrive", config: { repoPath: join(dir, "missing-cwd") } },
			],
		});
		await missingDirHost.start({ workflowId: "wf-1c" });
		await missingDirHost.close(ctx);
		expect(missingDirErrors.some((err) => err instanceof Error && err.message.includes("ENOENT"))).toBe(true);

		// 1d: Abort after child exits while descendant still holds stdout open severs pipes without hanging.
		const descendantPidFile = join(dir, "descendant.pid");
		const pipeAbort = new AbortController();
		let descendantPid: number | undefined;
		scope.onBeforeClose(() => {
			pipeAbort.abort(new Error("scope-cleanup"));
			killProcessIfAlive(descendantPid);
		});
		const pipeRun = nodeCommandRunner(
			process.execPath,
			[
				"-e",
				"const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,2],detached:true});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();process.exit(0);",
				descendantPidFile,
			],
			{ cwd: dir, signal: pipeAbort.signal },
		);
		try {
			descendantPid = await waitForPidFile(descendantPidFile);
			await new Promise((resolve) => {
				setTimeout(resolve, 40);
			});
			pipeAbort.abort(new Error("sever-descendant-pipes"));
			const pipeRes = await pipeRun;
			expect(pipeRes.exitCode).toBe(0);
		} finally {
			killProcessIfAlive(descendantPid);
		}

		// 1e: Host shutdown overlapping pending start() with git.local + slow second sensor reports zero onIngressError calls.
		const hostCloseGitErrors: unknown[] = [];
		let notifyRunner1e = (): void => undefined;
		const runner1eStarted = new Promise<void>((resolve) => {
			notifyRunner1e = resolve;
		});
		let releaseSlow1e = (): void => undefined;
		let notifySlow1e = (): void => undefined;
		const slow1eStarted = new Promise<void>((resolve) => {
			notifySlow1e = resolve;
		});
		scope.onBeforeClose(() => {
			releaseSlow1e();
		});
		const hostCloseRegistry = createIngressRegistry([
			gitLocalIngress,
			defineIngress({
				kind: "test.hold-1e",
				configSchema: obj({ source: str() }),
				start: async () => {
					notifySlow1e();
					await new Promise<void>((resolve) => {
						releaseSlow1e = resolve;
					});
					return { stop: () => Promise.resolve() };
				},
			}),
		]);
		const hostCloseGit = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("edge-1e"),
				ingressRegistry: hostCloseRegistry,
				onIngressError: (err) => hostCloseGitErrors.push(err),
				runCommand: (_cmd, _args, options) =>
					new Promise((_resolve, reject) => {
						notifyRunner1e();
						options.signal?.addEventListener(
							"abort",
							() => {
								const reason: unknown = options.signal?.reason;
								reject(reason instanceof Error ? reason : new Error("aborted"));
							},
							{ once: true },
						);
					}),
			},
			ctx,
			scope,
		);
		await hostCloseGit.deploy({
			workflowId: "wf-1e",
			pnetSource: pureOrderPnet,
			bindings: {},
			ingress: [
				{ id: "g-1e", kind: "git.local", source: "arrive", config: { repoPath: dir } },
				{ id: "h-1e", kind: "test.hold-1e", source: "arrive", config: {} },
			],
		});
		const pendingStart1e = hostCloseGit.start({ workflowId: "wf-1e" }).catch((err: unknown) => err);
		await Promise.all([runner1eStarted, slow1eStarted]);
		const closing1e = hostCloseGit.close(ctx);
		releaseSlow1e();
		await Promise.all([pendingStart1e, closing1e]);
		expect(hostCloseGitErrors).toStrictEqual([]);

		// 2b: nodeCommandRunner enforces the 1 MiB maxBuffer cap and kills a persistent child even when it ignores EPIPE.
		const overflowPidFile = join(dir, "overflow.pid");
		let overflowPid: number | undefined;
		scope.onBeforeClose(() => {
			killProcessIfAlive(overflowPid);
		});
		try {
			const overflowPromise = nodeCommandRunner(
				process.execPath,
				[
					"-e",
					"const fs=require('node:fs');process.stdout.on('error',()=>{});fs.writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{process.stdout.write('x'.repeat(2*1024*1024));},30);setInterval(()=>{},1000);",
					overflowPidFile,
				],
				{ cwd: dir },
			);
			overflowPid = await waitForPidFile(overflowPidFile);
			const overflowRes = await overflowPromise;
			expect(overflowRes.exitCode).toBeNull();
			expect(overflowRes.stderr).toContain("maxBuffer");
			expect(isProcessAlive(overflowPid)).toBe(false);
		} finally {
			killProcessIfAlive(overflowPid);
		}

		// 3a: Unobserved openTestHost interrupted by scope teardown with an async beforeClose hook emits zero unhandledRejection events.
		const unobservedScope = createIsolatedScope("unobserved-open");
		unobservedScope.onBeforeClose(async () => {
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const lockPath = join(dir, "unobserved-lock.sqlite");
			const lockHolder = await openScopedStorage(lockPath, scope);
			try {
				// Intentionally do NOT attach .catch() before teardown interrupts lock acquisition.
				void openTestHost(
					{ sqlitePath: lockPath, clock, setTimer: clock.setTimer, nonce: createNonceSource("edge-3a") },
					ctx,
					unobservedScope,
				);
				await new Promise((resolve) => {
					setTimeout(resolve, 25);
				});
				await unobservedScope.teardown(true);
				await new Promise((resolve) => {
					setTimeout(resolve, 25);
				});
				expect(unhandled).toStrictEqual([]);
			} finally {
				await lockHolder.close(ctx);
			}
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}

		// Late scope.onBeforeClose registered WHILE teardown awaits an in-flight open runs immediately without deadlock.
		const lateHookScope = createIsolatedScope("late-hook-during-open");
		let releaseOpenGate = (): void => undefined;
		const openGate = new Promise<void>((resolve) => {
			releaseOpenGate = resolve;
		});
		let notifyOpenStarted = (): void => undefined;
		const openStarted = new Promise<void>((resolve) => {
			notifyOpenStarted = resolve;
		});
		let lateHookRan = false;
		const pendingOpen = lateHookScope.trackOpen(async () => {
			notifyOpenStarted();
			await new Promise((resolve) => {
				setTimeout(resolve, 10);
			});
			// Teardown is now awaiting settleInFlightOpens; registering onBeforeClose here must run immediately.
			lateHookScope.onBeforeClose(() => {
				lateHookRan = true;
				releaseOpenGate();
			});
			await openGate;
		});
		await openStarted;
		await lateHookScope.teardown(true);
		await pendingOpen;
		expect(lateHookRan).toBe(true);

		// Late async hook registered by a child exit listener during terminateChildren is awaited and its error propagates.
		const childHookScope = createIsolatedScope("late-hook-from-child-exit");
		const hookChild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { stdio: "ignore" });
		childHookScope.registerChild(hookChild);
		let asyncChildHookCompleted = false;
		hookChild.on("exit", () => {
			childHookScope.onBeforeClose(async () => {
				await new Promise((resolve) => {
					setTimeout(resolve, 15);
				});
				asyncChildHookCompleted = true;
				throw new Error("child-exit-late-hook-boom");
			});
		});
		await expect(childHookScope.teardown(true)).rejects.toThrow("child-exit-late-hook-boom");
		expect(asyncChildHookCompleted).toBe(true);

		// createNodeCommandRunner honors an injected process-termination timer seam independently of workflow clocks.
		const injectedTimerClock = createTestClock(0);
		const injectedRunner = createNodeCommandRunner(injectedTimerClock.setTimer, 10_000);
		const injectedPidFile = join(dir, "injected-timer.pid");
		const injectedAbort = new AbortController();
		let injectedPid: number | undefined;
		scope.onBeforeClose(() => {
			injectedAbort.abort(new Error("scope-cleanup"));
			killProcessIfAlive(injectedPid);
		});
		const injectedRun = injectedRunner(
			process.execPath,
			[
				"-e",
				"const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000);",
				injectedPidFile,
			],
			{ cwd: dir, signal: injectedAbort.signal },
		);
		try {
			injectedPid = await waitForPidFile(injectedPidFile);
			injectedAbort.abort(new Error("stop-via-injected-timer"));
			// Non-default 10s grace proves the injected timer seam (not wall clock) drives SIGKILL.
			expect(injectedTimerClock.pendingCount()).toBe(1);
			injectedTimerClock.advance(9_999);
			expect(injectedTimerClock.pendingCount()).toBe(1);
			expect(isProcessAlive(injectedPid)).toBe(true);
			injectedTimerClock.advance(1);
			expect(injectedTimerClock.pendingCount()).toBe(0);
			await expect(injectedRun).rejects.toThrow("stop-via-injected-timer");
			expect(isProcessAlive(injectedPid)).toBe(false);
		} finally {
			injectedAbort.abort(new Error("cleanup"));
			killProcessIfAlive(injectedPid);
		}
	});
});
