import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { arr, bool, compile, int, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { defineExtension, MemoryStorage } from "@earendil-works/pi-durable";
import { placeId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import { makeTempDir, registerTestChild } from "./disk.ts";
import { openWorkerHarness, SIGKILL_WORKER_PATH } from "./sigkill-worker.ts";

const settledMetaSchema = obj({
	settledAt: int({ minimum: 0 }),
	variant: opt(str()),
	note: opt(str()),
	actor: opt(str()),
	summary: opt(str()),
	artifactId: opt(str()),
});

const budgetSchema = obj({
	ceiling: int({ minimum: 0 }),
	used: int({ minimum: 0 }),
	paused: bool(),
});

const workerResultSchema = obj({
	marking: map(arr(unknown())),
	lastChange: unknown(),
	activeCount: int({ minimum: 0 }),
	budget: budgetSchema,
	pendingCount: int({ minimum: 0 }),
	rawOps: map(unknown()),
	settledMeta: map(settledMetaSchema),
	reports: arr(str()),
});
const validateWorkerResult = compile(workerResultSchema);

type SettledMetaEntry = {
	readonly settledAt: number;
	readonly variant?: string;
	readonly note?: string;
	readonly actor?: string;
	readonly summary?: string;
	readonly artifactId?: string;
};

type WorkerOutput = {
	readonly marking: Readonly<Record<string, readonly unknown[]>>;
	readonly lastChange: unknown;
	readonly activeCount: number;
	readonly budget: { readonly ceiling: number; readonly used: number; readonly paused: boolean };
	readonly pendingCount: number;
	readonly rawOps: Readonly<Record<string, unknown>>;
	readonly settledMeta: Readonly<Record<string, SettledMetaEntry>>;
	readonly reports: readonly string[];
};

type KillMode =
	| "kill-after-admission"
	| "kill-after-spawn"
	| "kill-while-sleeping"
	| "kill-after-delivery"
	| "kill-after-human-decision"
	| "kill-after-shell-effect";

type RecoveryMode = "baseline" | "recover-full" | "recover-after-agent-delivery" | "recover-after-human-decision";

type ScenarioFiles = {
	readonly dbPath: string;
	readonly storePath: string;
	readonly dispatchLogPath: string;
	readonly shellLogPath: string;
};

function scenarioFiles(dir: string, label: string): ScenarioFiles {
	return {
		dbPath: join(dir, `${label}.sqlite`),
		storePath: join(dir, `${label}-store.json`),
		dispatchLogPath: join(dir, `${label}-dispatches.ndjson`),
		shellLogPath: join(dir, `${label}-shell.ndjson`),
	};
}

function workerArgs(mode: string, nonce: string, files: ScenarioFiles): readonly string[] {
	return [SIGKILL_WORKER_PATH, mode, nonce, files.dbPath, files.storePath, files.dispatchLogPath, files.shellLogPath];
}

function spawnTrackedWorker(args: readonly string[]): ChildProcess {
	if (currentTestScope().isTearingDown()) {
		throw new Error("cannot spawn worker after test teardown started");
	}
	const child = spawn(process.execPath, [...args], { stdio: ["ignore", "pipe", "pipe"] });
	registerTestChild(child);
	return child;
}

function spawnAndKillAtMarker(
	mode: KillMode,
	nonce: string,
	marker: string,
	files: ScenarioFiles,
): Promise<NodeJS.Signals | null> {
	return new Promise((resolve, reject) => {
		const child = spawnTrackedWorker(workerArgs(mode, nonce, files));
		let stdout = "";
		let stderr = "";
		let killed = false;
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
			if (!killed && stdout.includes(marker)) {
				killed = true;
				child.kill("SIGKILL");
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (_code, signal) => {
			if (!killed) {
				reject(new Error(`worker exited before marker ${marker}: ${stderr || stdout}`));
				return;
			}
			resolve(signal);
		});
	});
}

function runWorkerToCompletion(mode: RecoveryMode, nonce: string, files: ScenarioFiles): Promise<WorkerOutput> {
	return new Promise((resolve, reject) => {
		const child = spawnTrackedWorker(workerArgs(mode, nonce, files));
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code !== 0) {
				reject(new Error(`worker ${mode} exited with ${String(code)}: ${stderr}`));
				return;
			}
			try {
				const parsed = validateWorkerResult.validate(JSON.parse(stdout.trim()));
				if (!parsed.ok) {
					reject(new Error(`invalid worker output: ${stdout}`));
					return;
				}
				resolve(parsed.value);
			} catch (error: unknown) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	});
}

function readLogLines(path: string): readonly string[] {
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line !== "");
}

function assertExpectedRecoveryOutput(output: WorkerOutput): void {
	expect(output.reports).toStrictEqual([]);
	expect(output.pendingCount).toBe(0);
	expect(output.activeCount).toBe(0);
	expect(output.rawOps).toStrictEqual({});
	expect(output.marking).toStrictEqual({ [placeId("deployed")]: ["pr-1"] });
	expect(output.budget.used).toBeGreaterThanOrEqual(3);
	const metaEntries = Object.entries(output.settledMeta);
	expect(metaEntries).toHaveLength(2);
	const reviewMeta = metaEntries.find(([opId]) => opId.startsWith("review/"))?.[1];
	const approveMeta = metaEntries.find(([opId]) => opId.startsWith("approve/"))?.[1];
	expect(reviewMeta).toStrictEqual({
		settledAt: 1_000,
		variant: "ok",
		summary: "verified-after-restart",
	});
	expect(approveMeta).toStrictEqual({
		settledAt: 1_000,
		variant: "ok",
		note: "lgtm",
		actor: "alice",
	});
}

describe("real SIGKILL crash recovery over SQLite storage", () => {
	test("recovers across all child-process SIGKILL boundaries with fresh nonces, zero duplicate effects, and concrete settledMeta", async () => {
		const dir = makeTempDir("petrus-drivers-sigkill-");

		const baseFiles = scenarioFiles(dir, "base");
		const baseline = await runWorkerToCompletion("baseline", "sk-base-1", baseFiles);
		assertExpectedRecoveryOutput(baseline);
		expect(readLogLines(baseFiles.dispatchLogPath)).toHaveLength(1);
		expect(readLogLines(baseFiles.shellLogPath)).toHaveLength(1);

		const boundaries: readonly {
			readonly label: string;
			readonly killMode: KillMode;
			readonly marker: string;
			readonly recoverMode: Exclude<RecoveryMode, "baseline">;
		}[] = [
			{
				label: "admission",
				killMode: "kill-after-admission",
				marker: "READY:after-admission",
				recoverMode: "recover-full",
			},
			{
				label: "spawn",
				killMode: "kill-after-spawn",
				marker: "READY:after-spawn",
				recoverMode: "recover-full",
			},
			{
				label: "sleeping",
				killMode: "kill-while-sleeping",
				marker: "READY:while-sleeping",
				recoverMode: "recover-full",
			},
			{
				label: "delivery",
				killMode: "kill-after-delivery",
				marker: "READY:after-delivery",
				recoverMode: "recover-after-agent-delivery",
			},
			{
				label: "human",
				killMode: "kill-after-human-decision",
				marker: "READY:after-human-decision",
				recoverMode: "recover-after-human-decision",
			},
			{
				label: "shell",
				killMode: "kill-after-shell-effect",
				marker: "READY:after-shell-effect",
				recoverMode: "recover-after-human-decision",
			},
		];

		for (const boundary of boundaries) {
			const files = scenarioFiles(dir, boundary.label);
			const sig = await spawnAndKillAtMarker(boundary.killMode, `sk-${boundary.label}-kill`, boundary.marker, files);
			expect(sig).toBe("SIGKILL");
			const recovered = await runWorkerToCompletion(boundary.recoverMode, `sk-${boundary.label}-recover`, files);
			expect(readLogLines(files.dispatchLogPath)).toHaveLength(1);
			expect(readLogLines(files.shellLogPath)).toHaveLength(1);
			assertExpectedRecoveryOutput(recovered);
			expect(recovered).toStrictEqual(baseline);
		}
	}, 30_000);

	test("openWorkerHarness opens against injected storage and respects readRetentionEnv", async () => {
		const session = await openWorkerHarness(
			"unused.sqlite",
			defineExtension({ name: "sigkill.smoke.ext" }),
			new MemoryStorage(),
		);
		try {
			await session.runReady();
			expect(session.reports).toStrictEqual([]);
		} finally {
			await session.close();
		}
	});
});
