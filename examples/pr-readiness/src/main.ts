// Offline runner for examples/pr-readiness against a local Git repository:
// node examples/pr-readiness/src/main.ts --repo <dir> --report <file> --ci-cmd "<bin> [args...]" [--db <sqlite>] [--timeout-ms <n>] [--once]
// Composition root: binds wall-clock Date.now, setTimeout, and process signals.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { scriptedAgentPort } from "@petrus/drivers";
import type { PetrusHost } from "@petrus/host";
import { intFlag, parseCliArgs, stringFlag } from "@petrus/host";
import { placeId, tokensAt } from "@petrus/petri-net";
import { parseCommandSpec } from "./ci-snapshot.ts";
import { deployAndStartReadiness, openReadinessHost } from "./harness.ts";

const DEFAULT_ONCE_TIMEOUT_MS = 120_000;

type MainOptions = {
	readonly repoPath: string;
	readonly reportPath: string;
	readonly dbPath?: string;
	readonly ciCommand?: readonly [string, ...string[]];
	readonly timeoutMs: number;
	readonly once: boolean;
};

function optionalMainPaths(flags: ReadonlyMap<string, string | true>): Pick<MainOptions, "dbPath" | "ciCommand"> {
	const dbFlag = stringFlag(flags, "db");
	const ciCommand = parseCommandSpec(stringFlag(flags, "ci-cmd"));
	return {
		...(dbFlag !== undefined ? { dbPath: resolve(dbFlag) } : {}),
		...(ciCommand !== undefined ? { ciCommand } : {}),
	};
}

function parseMainOptions(argv: readonly string[]): MainOptions {
	const parsed = parseCliArgs(["run", ...argv]);
	return {
		repoPath: resolve(stringFlag(parsed.flags, "repo") ?? process.cwd()),
		reportPath: resolve(stringFlag(parsed.flags, "report") ?? "pr-readiness-report.md"),
		...optionalMainPaths(parsed.flags),
		timeoutMs: intFlag(parsed.flags, "timeout-ms") ?? DEFAULT_ONCE_TIMEOUT_MS,
		once: parsed.flags.has("once"),
	};
}

async function readPlaceSeq(host: PetrusHost, instanceId: ConversationId, place: string): Promise<number> {
	const snap = await host.snapshot(instanceId, BACKGROUND_CONTEXT);
	const head = tokensAt(snap?.state.marking ?? {}, placeId(place))[0];
	return typeof head === "number" ? head : 0;
}

async function isOnceComplete(host: PetrusHost, instanceId: ConversationId): Promise<boolean> {
	const decided = await readPlaceSeq(host, instanceId, "gate.decided");
	const aborted = await readPlaceSeq(host, instanceId, "gate.pr_aborted");
	return decided > 0 || aborted > 0;
}

async function settleNextPendingOp(host: PetrusHost, instanceId: ConversationId): Promise<boolean> {
	const snap = await host.snapshot(instanceId, BACKGROUND_CONTEXT);
	const op = snap?.pendingOps[0];
	if (op === undefined) {
		return false;
	}
	await settleOfflineOp(host, instanceId, op.transition, op.operationId);
	return true;
}

async function settleOfflineOp(
	host: PetrusHost,
	instanceId: ConversationId,
	transition: string,
	opId: string,
): Promise<void> {
	if (transition === "review.review") {
		await host.settle(
			{ instanceId, operationId: opId, result: { variant: "reviewed", summary: "offline scripted review" } },
			BACKGROUND_CONTEXT,
		);
		return;
	}
	if (transition === "ci.diagnose_and_fix") {
		await host.settle({ instanceId, operationId: opId, result: { variant: "gave_up" } }, BACKGROUND_CONTEXT);
		return;
	}
	const variant = transition === "gate.escalate_ci" ? "acknowledge" : "publish";
	await host.decide({ instanceId, operationId: opId, decision: { variant } }, BACKGROUND_CONTEXT);
}

function waitForNextHostChange(host: PetrusHost, remainingMs: number): Promise<void> {
	if (remainingMs <= 0) {
		return Promise.reject(new Error("timed out completing offline --once workflow cycle"));
	}
	return new Promise((resolveWake) => {
		const stopWatch = host.watchChanges(() => {
			clearTimeout(wakeTimer);
			stopWatch();
			resolveWake();
		});
		// Bounded fallback tick prevents lost wakeups between snapshot read and watch registration.
		// eslint-disable-next-line no-restricted-globals -- composition root enforces --timeout-ms deadline
		const wakeTimer = setTimeout(
			() => {
				stopWatch();
				resolveWake();
			},
			Math.min(100, remainingMs),
		);
	});
}

async function completeOnceCycle(host: PetrusHost, instanceId: ConversationId, timeoutMs: number): Promise<void> {
	// eslint-disable-next-line no-restricted-properties -- composition root enforces --timeout-ms deadline
	const deadlineAt = Date.now() + timeoutMs;
	for (;;) {
		const progressed = await settleNextPendingOp(host, instanceId);
		if (!progressed && (await isOnceComplete(host, instanceId))) {
			await host.waitUntilQuiescent(BACKGROUND_CONTEXT);
			return;
		}
		if (!progressed) {
			// eslint-disable-next-line no-restricted-properties -- composition root enforces --timeout-ms deadline
			await waitForNextHostChange(host, deadlineAt - Date.now());
		}
	}
}

async function runMain(): Promise<void> {
	const opts = parseMainOptions(process.argv.slice(2));
	if (opts.ciCommand === undefined) {
		process.stderr.write("error: --ci-cmd is required so CI never approves untested code\n");
		process.exit(2);
	}
	const host = await openReadinessHost(
		{
			...(opts.dbPath !== undefined ? { sqlitePath: opts.dbPath } : { storage: new MemoryStorage() }),
			repoPath: opts.repoPath,
			reportPath: opts.reportPath,
			// eslint-disable-next-line no-restricted-properties -- composition root binds wall clock
			clock: { now: () => Date.now() },
			setTimer: (callback, delayMs) => {
				// eslint-disable-next-line no-restricted-globals -- composition root binds process timers
				const timer = setTimeout(callback, delayMs);
				return () => {
					clearTimeout(timer);
				};
			},
			nonce: () => randomUUID(),
			agentPort: scriptedAgentPort({ prefix: "pr-readiness-local" }),
			ciCommand: opts.ciCommand,
		},
		BACKGROUND_CONTEXT,
	);

	try {
		const { deployed, started } = await deployAndStartReadiness(
			host,
			{ repoPath: opts.repoPath, emitInitial: true },
			BACKGROUND_CONTEXT,
		);
		if (opts.once) {
			await completeOnceCycle(host, started.instanceId, opts.timeoutMs);
		}
		const snap = await host.snapshot(started.instanceId, BACKGROUND_CONTEXT);
		process.stdout.write(`${JSON.stringify({ deployed, started, snapshot: snap }, null, 2)}\n`);
		if (!opts.once) {
			await waitForTermination();
		}
	} finally {
		await host.close(BACKGROUND_CONTEXT);
	}
}

function waitForTermination(): Promise<void> {
	return new Promise((resolveDone) => {
		const stop = (): void => {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			resolveDone();
		};
		process.on("SIGINT", stop);
		process.on("SIGTERM", stop);
	});
}

if (import.meta.main) {
	await runMain();
}
