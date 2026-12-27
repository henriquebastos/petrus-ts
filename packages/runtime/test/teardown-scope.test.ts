import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { activeWaitLabels, createIsolatedScope, createResourceLifecycle } from "../../../test/test-scope.ts";
import { createRuntime } from "../src/index.ts";
import { jobsEvents, work, workOptions } from "./abort-properties.ts";
import { context, createClock, createDisk, inProcess } from "./disk.ts";
import { immediateExecution } from "./native-execution.ts";

describe("per-test teardown scope and stuck-wait diagnostics in runtime tests", () => {
	test("releases gated handler via proc.onBeforeClose before inProcess finally close on assertion failure", async () => {
		let releaseGate = (): void => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		let notifyStarted = (): void => undefined;
		const started = new Promise<void>((resolve) => {
			notifyStarted = resolve;
		});
		let releasedBeforeClose = false;
		const gatedHandler = immediateExecution(work, async ({ binding }) => {
			notifyStarted();
			await gate;
			return { variant: "done", value: binding.j ?? "j1" };
		});
		const clock = createClock(0);
		const runtime = createRuntime(workOptions(gatedHandler, clock));
		const disk = createDisk([runtime.extension], clock);

		await expect(
			inProcess(disk, {}, async (proc) => {
				proc.onBeforeClose(() => {
					releasedBeforeClose = true;
					releaseGate();
				});
				const instance = runtime.instance(proc.harness, (await proc.harness.root(context)).id);
				await instance.deliver(jobsEvents(["j1"], 1), context);
				proc.harness.resume();
				await started;
				throw new Error("prompt-assertion-failure");
			}),
		).rejects.toThrow("prompt-assertion-failure");

		expect(releasedBeforeClose).toBe(true);
		expect(activeWaitLabels()).toStrictEqual([]);
	});

	test("rejects late opens and temp-dir creation once teardown starts, isolates per-scope diagnostics, and orders cleanup deterministically", async () => {
		const scope = createIsolatedScope("synthetic::order");
		const order: string[] = [];
		const diagnostics: string[] = [];
		scope.setDiagnosticSink((line) => {
			diagnostics.push(line);
		});
		let releaseInFlightOpen = (): void => undefined;
		const inFlightOpen = scope.trackOpen(
			() =>
				new Promise<void>((resolve) => {
					releaseInFlightOpen = resolve;
				}),
		);
		const dir = scope.makeTempDir("petrus-scope-order-");
		scope.onBeforeClose(() => {
			order.push(`beforeClose:${String(existsSync(dir))}`);
			releaseInFlightOpen();
		});
		scope.registerServer(() => {
			order.push(`server:${String(existsSync(dir))}`);
			return Promise.resolve();
		});
		scope.registerResource(() => {
			order.push(`resource:${String(existsSync(dir))}`);
			return Promise.resolve();
		});

		const blockedWait = scope.trackWait(
			"synthetic.blocked",
			(signal) =>
				new Promise<void>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						reject(new Error("aborted"));
					});
				}),
		);
		await scope.teardown(true);
		await inFlightOpen;
		await expect(blockedWait).rejects.toThrow("aborted");
		expect(diagnostics).toStrictEqual([
			"[petrus-test-wait] synthetic::order failed with active waits: synthetic.blocked",
		]);
		expect(order).toStrictEqual(["beforeClose:true", "server:true", "resource:true"]);
		expect(existsSync(dir)).toBe(false);
		expect(scope.activeWaitLabels()).toStrictEqual([]);
		await expect(scope.trackOpen(() => Promise.resolve("late"))).rejects.toThrow("teardown started");
		expect(() => scope.makeTempDir("petrus-late-")).toThrow("teardown started");
	});

	test("shares the in-flight async beforeClose barrier and preserves server-before-harness ordering across concurrent close and teardown", async () => {
		const scope = createIsolatedScope("synthetic::barrier");
		const order: string[] = [];
		let finishHook = (): void => undefined;
		const hookGate = new Promise<void>((resolve) => {
			finishHook = resolve;
		});
		const lifecycle = createResourceLifecycle(scope, () => {
			order.push("harnessClose");
			return Promise.resolve();
		});
		lifecycle.onBeforeClose(async () => {
			order.push("hookStart");
			await hookGate;
			order.push("hookEnd");
		});
		scope.registerServer(() => {
			order.push("serverClose");
			return Promise.resolve();
		});

		const explicitClose = lifecycle.close();
		await Promise.resolve();
		const teardownRun = scope.teardown(true);
		await Promise.resolve();
		expect(order).toStrictEqual(["hookStart"]);
		finishHook();
		await Promise.all([explicitClose, teardownRun]);
		expect(order).toStrictEqual(["hookStart", "hookEnd", "serverClose", "harnessClose"]);
	});

	test("reports teardown cleanup errors, diagnostic failures, and failing beforeClose hooks while still closing every resource and temp dir", async () => {
		const scope = createIsolatedScope("synthetic::errors");
		const dir = scope.makeTempDir("petrus-scope-err-");
		let resourceClosed = false;
		const lifecycle = createResourceLifecycle(scope, () => {
			resourceClosed = true;
			return Promise.resolve();
		});
		lifecycle.onBeforeClose(() => Promise.reject(new Error("hook-boom")));
		await expect(lifecycle.close()).rejects.toThrow("hook-boom");
		expect(resourceClosed).toBe(true);

		const diagScope = createIsolatedScope("synthetic::diag-throw");
		const diagDir = diagScope.makeTempDir("petrus-scope-diag-");
		let diagResourceClosed = false;
		diagScope.setDiagnosticSink(() => {
			throw new Error("sink-boom");
		});
		diagScope.registerServer(() => Promise.reject(new Error("server-boom")));
		diagScope.registerResource(() => {
			diagResourceClosed = true;
			return Promise.resolve();
		});
		const pendingWait = diagScope.trackWait(
			"synthetic.diag-wait",
			(signal) =>
				new Promise<void>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						reject(new Error("aborted"));
					});
				}),
		);
		await expect(diagScope.teardown(true)).rejects.toThrow(AggregateError);
		await expect(pendingWait).rejects.toThrow("aborted");
		expect(diagResourceClosed).toBe(true);
		expect(existsSync(diagDir)).toBe(false);

		await scope.teardown(false);
		expect(existsSync(dir)).toBe(false);

		// Late proc.onBeforeClose registered while teardown is already in flight still runs before resource close.
		const lateScope = createIsolatedScope("synthetic::late-before-close");
		const lateOrder: string[] = [];
		const lateLifecycle = createResourceLifecycle(lateScope, () => {
			lateOrder.push("resourceClose");
			return Promise.resolve();
		});
		let releaseInFlightOpen = (): void => undefined;
		const openPromise = lateScope.trackOpen(
			() =>
				new Promise<void>((resolve) => {
					releaseInFlightOpen = resolve;
				}),
		);
		const lateTeardown = lateScope.teardown(false);
		await Promise.resolve();
		lateLifecycle.onBeforeClose(() => {
			lateOrder.push("lateBeforeClose");
		});
		releaseInFlightOpen();
		await openPromise;
		await lateTeardown;
		expect(lateOrder).toStrictEqual(["lateBeforeClose", "resourceClose"]);

		// Assertion failure inside inProcess preserves captured wait labels alongside any still-active wait labels.
		const failWaitScope = createIsolatedScope("synthetic::assert-wait");
		const failDiags: string[] = [];
		failWaitScope.setDiagnosticSink((line) => failDiags.push(line));
		let releaseWait = (): void => undefined;
		const tracked = failWaitScope.trackWait(
			"runtime.runReady",
			() =>
				new Promise<void>((resolve) => {
					releaseWait = resolve;
				}),
		);
		failWaitScope.recordFailureWaits();
		releaseWait();
		await tracked;
		const stillActive = failWaitScope.trackWait(
			"runtime.settle",
			(signal) =>
				new Promise<void>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							reject(new Error("aborted"));
						},
						{ once: true },
					);
				}),
		);
		await failWaitScope.teardown(true);
		await expect(stillActive).rejects.toThrow("aborted");
		expect(failDiags).toStrictEqual([
			"[petrus-test-wait] synthetic::assert-wait failed with active waits: runtime.settle, runtime.runReady",
		]);

		// Late proc.onBeforeClose registered while closeDirect() is already blocked still fires immediately to unblock close.
		const blockedCloseScope = createIsolatedScope("synthetic::blocked-close-late-hook");
		let releaseBlockedClose = (): void => undefined;
		let notifyCloseEntered = (): void => undefined;
		const closeEntered = new Promise<void>((resolve) => {
			notifyCloseEntered = resolve;
		});
		const blockedLifecycle = createResourceLifecycle(blockedCloseScope, () => {
			notifyCloseEntered();
			return new Promise<void>((resolve) => {
				releaseBlockedClose = resolve;
			});
		});
		const blockedTeardown = blockedCloseScope.teardown(false);
		await closeEntered;
		blockedLifecycle.onBeforeClose(() => {
			releaseBlockedClose();
		});
		await blockedTeardown;

		// Calling explicit close(), awaiting one microtask, then registering onBeforeClose still fires release immediately.
		const explicitLateScope = createIsolatedScope("synthetic::explicit-close-late-hook");
		let releaseExplicitGate = (): void => undefined;
		const explicitGate = new Promise<void>((resolve) => {
			releaseExplicitGate = resolve;
		});
		const explicitLifecycle = createResourceLifecycle(explicitLateScope, () => explicitGate);
		const explicitClosing = explicitLifecycle.close();
		await Promise.resolve();
		explicitLifecycle.onBeforeClose(() => {
			releaseExplicitGate();
		});
		await explicitClosing;
		await explicitLateScope.teardown(false);

		// Late hook releasing an already-blocked hook runs immediately without deadlocking, and finishes before closeDirect.
		const unblockerScope = createIsolatedScope("synthetic::late-hook-unblocks-hook");
		const unblockerOrder: string[] = [];
		let releaseFirstHook = (): void => undefined;
		let notifyFirstHookStarted = (): void => undefined;
		const firstHookStarted = new Promise<void>((resolve) => {
			notifyFirstHookStarted = resolve;
		});
		const unblockerLifecycle = createResourceLifecycle(unblockerScope, () => {
			unblockerOrder.push("closeDirect");
			return Promise.resolve();
		});
		unblockerLifecycle.onBeforeClose(async () => {
			notifyFirstHookStarted();
			await new Promise<void>((resolve) => {
				releaseFirstHook = resolve;
			});
			unblockerOrder.push("firstHookEnd");
		});
		const unblockerClosing = unblockerLifecycle.close();
		await firstHookStarted;
		unblockerLifecycle.onBeforeClose(async () => {
			releaseFirstHook();
			await Promise.resolve();
			unblockerOrder.push("lateHookEnd");
		});
		await unblockerClosing;
		await unblockerScope.teardown(false);
		expect(unblockerOrder[unblockerOrder.length - 1]).toBe("closeDirect");
		expect(unblockerOrder).toContain("firstHookEnd");
		expect(unblockerOrder).toContain("lateHookEnd");
	});
});
