import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { equal } from "@earendil-works/pi-schema";
import type { PendingOp } from "@petrus/drivers";
import { bindLoweredNet, createDefaultDriverRegistry, scriptedAgentPort } from "@petrus/drivers";
import type { PetrusHost, SetTimer } from "@petrus/host";
import type { Net } from "@petrus/petri-net";
import { definitionOrder, placeId } from "@petrus/petri-net";
import type { Clock, NetInstanceState } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { replay } from "@petrus/runtime-replay";
import { expect } from "vitest";
import { loadReadinessLoweredNet, loadReadinessManifest, readinessPaths } from "../src/manifest.ts";

/** Shared background context used across tests. */
export const ctx: Context = BACKGROUND_CONTEXT;

/** Expanded runtime net for `nets/workflow.pnet`, used by `runtime-replay` assertions. */
function buildExpandedWorkflowNet(): Net {
	const lowered = loadReadinessLoweredNet(readinessPaths.workflowNet);
	const manifest = loadReadinessManifest({ includeGitIngress: false });
	const bound = bindLoweredNet(lowered, manifest.bindings, createDefaultDriverRegistry(), {
		clock: { now: () => 0 },
		agentPort: scriptedAgentPort({ prefix: "replay" }),
		shellRunner: { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) },
	});
	const runtime = createRuntime({
		name: "pr-readiness-replay",
		nonce: "replay",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: { now: () => 0 },
		startLimit: 500,
	});
	return runtime.net;
}

/** Deterministic manual clock + timer seam for offline workflow tests. */
export type TestClock = Clock & {
	readonly advance: (deltaMs: number) => void;
	readonly setTimer: SetTimer;
};

/** Creates a deterministic logical clock with a manual timer queue. */
export function createTestClock(startMs = 1_000): TestClock {
	let nowMs = startMs;
	const timers: { readonly at: number; readonly cb: () => void; active: boolean }[] = [];

	const fireDue = (): void => {
		for (const entry of timers) {
			if (entry.active && entry.at <= nowMs) {
				entry.active = false;
				entry.cb();
			}
		}
	};

	return {
		now: () => nowMs,
		advance: (deltaMs) => {
			nowMs += Math.max(0, deltaMs);
			fireDue();
		},
		setTimer: (cb, delayMs) => {
			const entry = { at: nowMs + Math.max(0, delayMs), cb, active: true };
			timers.push(entry);
			return () => {
				entry.active = false;
			};
		},
	};
}

/** Creates a deterministic sequential nonce generator for runtime instances. */
export function createNonceSource(prefix = "pr"): () => string {
	let count = 0;
	return () => {
		count += 1;
		return `${prefix}-${String(count)}`;
	};
}

/** Creates a temporary directory and returns its path plus a cleanup callback. */
export function makeTempDir(prefix = "petrus-pr-readiness-"): {
	readonly dir: string;
	readonly cleanup: () => void;
} {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return {
		dir,
		cleanup: () => {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Initializes a real local Git repository inside `repoDir` with deterministic author config. */
export function initLocalGitRepo(repoDir: string): void {
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
	execFileSync("git", ["config", "user.email", "petrus@example.local"], { cwd: repoDir });
	execFileSync("git", ["config", "user.name", "Petrus Local"], { cwd: repoDir });
}

/** Writes `files` into `repoDir`, creates a real Git commit, and returns its 40-char SHA. */
export function commitLocalFiles(repoDir: string, files: Readonly<Record<string, string>>, message: string): string {
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(repoDir, name), content, "utf8");
	}
	execFileSync("git", ["add", "."], { cwd: repoDir });
	execFileSync("git", ["commit", "-q", "-m", message], { cwd: repoDir });
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
}

/** Polls an async condition until truthy or throws on timeout. */
export async function waitForCondition(check: () => Promise<boolean>, maxAttempts = 120): Promise<void> {
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((resolveWait) => {
			setTimeout(resolveWait, 10);
		});
	}
	throw new Error("timed out waiting for condition");
}

/** Enqueues one commit sequence number into `(review.commits)` under a deterministic request id. */
export async function enqueueCommit(
	host: PetrusHost,
	instanceId: ConversationId,
	seq: number,
	requestId = `commit:${String(seq)}`,
): Promise<void> {
	await host.enqueue(
		{
			instanceId,
			requestId,
			tokens: { [placeId("review.commits")]: [seq] },
		},
		ctx,
	);
}

/** Returns all currently pending operations for `instanceId` matching `transition`. */
async function pendingForTransition(
	host: PetrusHost,
	instanceId: ConversationId,
	transition: string,
): Promise<readonly PendingOp[]> {
	const snap = await host.snapshot(instanceId, ctx);
	return (snap?.pendingOps ?? []).filter((op) => op.transition === transition);
}

/** Waits until a pending operation is sleeping on `transition` (optionally excluding prior operation ids) and returns it. */
export async function waitForPendingTransition(
	host: PetrusHost,
	instanceId: ConversationId,
	transition: string,
	afterOperationId?: string,
): Promise<PendingOp> {
	let found: PendingOp | undefined;
	await waitForCondition(async () => {
		const ops = (await pendingForTransition(host, instanceId, transition)).filter(
			(op) => op.operationId !== afterOperationId,
		);
		found = ops[0];
		return ops.length === 1;
	});
	if (found === undefined) {
		throw new Error(`expected pending op for ${transition}`);
	}
	return found;
}

function sumTokens(marking: Readonly<Record<string, readonly unknown[]>>, places: readonly string[]): number {
	return places.reduce((sum, name) => sum + (marking[name]?.length ?? 0), 0);
}

/** Asserts all structural `PA304` conservation invariants hold on `marking` (including runtime `:busy` places). */
function assertStructuralInvariants(marking: Readonly<Record<string, readonly unknown[]>>): void {
	expect(
		sumTokens(marking, [
			"review.current",
			"review.adopt:busy",
			"review.select:busy",
			"review.classify:busy",
			"review.withhold:busy",
			"ci.start_ci:busy",
			"ci.discard_stale_ci:busy",
			"ci.ci_passed:busy",
			"ci.ci_failed:busy",
			"ci.budget_spent:busy",
			"gate.join:busy",
		]),
	).toBe(1);
	expect(
		sumTokens(marking, [
			"review.memory",
			"review.select:busy",
			"review.work",
			"review.review:busy",
			"review.reports",
			"review.classify:busy",
			"review.withhold:busy",
		]),
	).toBe(1);
	expect(sumTokens(marking, ["review.review_ready", "review.classify:busy", "gate.join:busy"])).toBe(1);
	expect(
		sumTokens(marking, [
			"ci.ci_cursor",
			"ci.start_ci:busy",
			"ci.ci_queue",
			"ci.run_ci:busy",
			"ci.ci_event",
			"ci.discard_stale_ci:busy",
			"ci.ci_passed:busy",
			"ci.ci_failed:busy",
			"ci.budget_spent:busy",
		]),
	).toBe(1);
	expect(
		sumTokens(marking, [
			"ci.fix_budget",
			"ci.ci_failed:busy",
			"ci.budget_spent:busy",
			"ci.fix_request",
			"ci.diagnose_and_fix:busy",
		]),
	).toBe(1);
	expect(sumTokens(marking, ["ci.ci_green", "ci.ci_passed:busy", "gate.join:busy"])).toBe(1);
	expect(
		sumTokens(marking, [
			"gate.decided",
			"gate.pr_aborted",
			"gate.join:busy",
			"gate.decision",
			"gate.approve_action:busy",
			"gate.outbox",
			"gate.publish:busy",
			"gate.escalate_ci:busy",
		]),
	).toBe(1);
}

function hasInitializedCurrent(marking: Readonly<Record<string, readonly unknown[]>>): boolean {
	return sumTokens(marking, ["review.current", "review.adopt:busy"]) > 0;
}

/**
 * Replays `state.log` through `@petrus/runtime-replay` and verifies exact final marking equality
 * and structural conservation invariants at every committed frame after initialization.
 */
export function assertReplayMatchesState(state: NetInstanceState): void {
	const expandedNet = buildExpandedWorkflowNet();
	const frames = replay(expandedNet, state.log);
	expect(frames.length).toBeGreaterThan(1);
	expect(equal(frames.at(-1)?.marking, state.marking)).toBe(true);
	for (const frame of frames.slice(1)) {
		if (hasInitializedCurrent(frame.marking)) {
			assertStructuralInvariants(frame.marking);
		}
	}
}
