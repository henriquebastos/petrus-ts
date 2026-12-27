import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { transitionId } from "@petrus/petri-net";
import { deployAndStartReadiness, openReadinessHost } from "../src/harness.ts";
import { createFileAgentPort } from "./file-agent-port.ts";

/** Absolute path to the real-SQLite child worker killed with `SIGKILL` by `crash-recovery.test.ts`. */
export const SIGKILL_WORKER_PATH: string = import.meta.filename;

/** Supported crash boundaries exercised via real OS `SIGKILL`. */
export type SigkillBoundaryMode =
	| "allocation"
	| "post-dispatch"
	| "sleep-review"
	| "sleep-human"
	| "post-decide"
	| "post-publish";

const modeTable: Readonly<Record<string, SigkillBoundaryMode>> = {
	allocation: "allocation",
	"post-dispatch": "post-dispatch",
	"sleep-review": "sleep-review",
	"sleep-human": "sleep-human",
	"post-decide": "post-decide",
	"post-publish": "post-publish",
};

function parseMode(raw: string | undefined): SigkillBoundaryMode {
	const resolved = raw !== undefined ? modeTable[raw] : undefined;
	if (resolved !== undefined) {
		return resolved;
	}
	throw new Error(`unknown sigkill worker mode: ${String(raw)}`);
}

async function waitPendingOp(
	host: Awaited<ReturnType<typeof openReadinessHost>>,
	instanceId: Awaited<ReturnType<typeof deployAndStartReadiness>>["started"]["instanceId"],
	transition: string,
): Promise<string> {
	for (let i = 0; i < 200; i += 1) {
		const snap = await host.snapshot(instanceId, BACKGROUND_CONTEXT);
		const found = snap?.pendingOps.find((op) => op.transition === transition);
		if (found !== undefined) {
			return found.operationId;
		}
		await new Promise<void>((r) => {
			setTimeout(r, 10);
		});
	}
	throw new Error(`worker timed out waiting for ${transition}`);
}

function hangForever(): Promise<never> {
	return new Promise<never>(() => undefined);
}

function buildWorkerHooks(mode: SigkillBoundaryMode): {
	readonly onAfterSpawn?: (record: { readonly instanceId: number; readonly operationId: string }) => Promise<void>;
	readonly onBeforePublishWrite?: (info: {
		readonly instanceId: number | string;
		readonly operationId: string;
	}) => Promise<void>;
	readonly onBeforePublishCommit?: (info: {
		readonly instanceId: number | string;
		readonly operationId: string;
		readonly written: boolean;
	}) => Promise<void>;
} {
	if (mode === "post-dispatch") {
		return {
			onAfterSpawn: async ({ instanceId, operationId }) => {
				process.stdout.write(`READY:post-dispatch:${String(instanceId)}:${operationId}\n`);
				await hangForever();
			},
		};
	}
	if (mode === "post-decide") {
		return {
			onBeforePublishWrite: async ({ instanceId, operationId }) => {
				process.stdout.write(`READY:post-decide:${String(instanceId)}:${operationId}\n`);
				await hangForever();
			},
		};
	}
	if (mode === "post-publish") {
		return {
			onBeforePublishCommit: async ({ instanceId, operationId, written }) => {
				process.stdout.write(`READY:post-publish:${String(instanceId)}:${operationId}:${String(written)}\n`);
				await hangForever();
			},
		};
	}
	return {};
}

function createWorkerHost(
	mode: SigkillBoundaryMode,
	sqlitePath: string,
	reportPath: string,
	agentStorePath: string,
): ReturnType<typeof openReadinessHost> {
	let nowMs = 10_000;
	let nonceCount = 0;
	const hooks = buildWorkerHooks(mode);
	return openReadinessHost({
		sqlitePath,
		reportPath,
		autoResume: mode !== "allocation",
		clock: { now: () => nowMs },
		setTimer: (cb, delayMs) => {
			const timer = setTimeout(
				() => {
					nowMs += Math.max(0, delayMs);
					cb();
				},
				Math.min(delayMs, 50),
			);
			return () => {
				clearTimeout(timer);
			};
		},
		nonce: () => {
			nonceCount += 1;
			return `sigkill-${String(nonceCount)}`;
		},
		agentPort: createFileAgentPort(agentStorePath, hooks.onAfterSpawn),
		evaluateCi: () => Promise.resolve({ pass: true, output: "green" }),
		...(hooks.onBeforePublishWrite !== undefined ? { onBeforePublishWrite: hooks.onBeforePublishWrite } : {}),
		...(hooks.onBeforePublishCommit !== undefined ? { onBeforePublishCommit: hooks.onBeforePublishCommit } : {}),
	});
}

async function runWorker(): Promise<void> {
	const mode = parseMode(process.argv[2]);
	const sqlitePath = process.argv[3];
	const reportPath = process.argv[4];
	const agentStorePath = process.argv[5];
	if (sqlitePath === undefined || reportPath === undefined || agentStorePath === undefined) {
		process.exit(2);
	}
	const host = await createWorkerHost(mode, sqlitePath, reportPath, agentStorePath);
	const { started } = await deployAndStartReadiness(host, { includeGitIngress: false }, BACKGROUND_CONTEXT);
	await host.deliver(
		{
			instanceId: started.instanceId,
			deliveryKey: "commit:1",
			events: [{ transition: transitionId("review.git_commit"), result: { variant: "ok", value: 1 } }],
		},
		BACKGROUND_CONTEXT,
	);
	if (mode === "allocation") {
		// The source and scheduling request are durable. No task has run yet.
		process.stdout.write(`READY:allocation:${String(started.instanceId)}\n`);
		await hangForever();
	}
	await advanceToBoundary(host, started.instanceId, mode);
}

async function advanceToBoundary(
	host: Awaited<ReturnType<typeof openReadinessHost>>,
	instanceId: Awaited<ReturnType<typeof deployAndStartReadiness>>["started"]["instanceId"],
	mode: SigkillBoundaryMode,
): Promise<void> {
	const revOpId = await waitPendingOp(host, instanceId, "review.review");
	if (mode === "sleep-review") {
		await host.waitUntilQuiescent(BACKGROUND_CONTEXT);
		process.stdout.write(`READY:sleep-review:${String(instanceId)}:${revOpId}\n`);
		await hangForever();
	}
	await host.settle({ instanceId, operationId: revOpId, result: { variant: "reviewed" } }, BACKGROUND_CONTEXT);
	const humanOpId = await waitPendingOp(host, instanceId, "gate.approve_action");
	if (mode === "sleep-human") {
		process.stdout.write(`READY:sleep-human:${String(instanceId)}:${humanOpId}\n`);
		await hangForever();
	}
	await host.decide({ instanceId, operationId: humanOpId, decision: { variant: "publish" } }, BACKGROUND_CONTEXT);
	await hangForever();
}

if (import.meta.main) {
	await runWorker();
}
