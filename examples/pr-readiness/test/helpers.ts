import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { equal } from "@earendil-works/pi-schema";
import type { PendingOp } from "@petrus/drivers";
import type { InstanceSnapshot, PetrusHost, SetTimer } from "@petrus/host";
import { transitionId } from "@petrus/petri-net";
import type { Clock } from "@petrus/runtime";
import { frameFromSnapshot } from "@petrus/runtime-replay";
import { expect } from "vitest";
import { loadReadinessLoweredNet } from "../src/manifest.ts";

/** Shared background context used across tests. */
export const ctx: Context = BACKGROUND_CONTEXT;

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

/** Fires the same source as the Git sensor, with a deterministic delivery key. */
export async function deliverCommit(
	host: PetrusHost,
	instanceId: ConversationId,
	seq: number,
	requestId = `commit:${String(seq)}`,
): Promise<void> {
	await host.deliver(
		{
			instanceId,
			deliveryKey: requestId,
			events: [{ transition: transitionId("review.git_commit"), result: { variant: "ok", value: seq } }],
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

type Frame = ReturnType<typeof frameFromSnapshot>;
type Invariant = ReturnType<typeof loadReadinessLoweredNet>["invariants"][number];

function checkFrame(frame: Frame, invariant: Invariant): void {
	const tokens = Object.entries(invariant.weights).reduce(
		(sum, [place, weight]) => sum + weight * (frame.marking[place]?.length ?? 0),
		0,
	);
	const active = frame.inFlight.reduce(
		(sum, { transition }) => sum + (invariant.handlerWeights[transitionId(transition)] ?? 0),
		0,
	);
	expect(tokens + active, invariant.name).toBe(invariant.constant);
}

/** Check all declared conservation rules on each committed revision, including reservations. */
export async function assertReplayMatchesState(host: PetrusHost, current: InstanceSnapshot): Promise<void> {
	const { invariants } = loadReadinessLoweredNet();
	expect(invariants).toHaveLength(7);
	let afterSeq: number | undefined = 0;
	let last: Frame | undefined;
	while (afterSeq !== undefined) {
		const page = await host.listRevisions(current.instanceId, { afterSeq, limit: 10 });
		for (const { seq } of page.entries) {
			const { snapshot } = await host.readRevision(current.instanceId, seq);
			last = frameFromSnapshot(snapshot, seq);
			for (const invariant of invariants) checkFrame(last, invariant);
		}
		afterSeq = page.nextAfterSeq;
	}
	expect(equal(last?.marking, current.state.marking)).toBe(true);
}
