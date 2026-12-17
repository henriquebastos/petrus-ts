import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyJson } from "@earendil-works/chord/json";
import { arr, compile, int, lit, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { Binding, Marking, Net, PlaceId, Token } from "@petrus/petri-net";
import { completeHandler, fire, placeId, reserveHandler, transitionId } from "@petrus/petri-net";
import { afterEach, describe, expect, onTestFinished, test } from "vitest";
import { SIGKILL_PNET, SIGKILL_WORKER_PATH } from "./sigkill-worker.ts";

const settledMetaSchema = obj({
	settledAt: int({ minimum: 0 }),
	variant: opt(str()),
	note: opt(str()),
	actor: opt(str()),
	summary: opt(str()),
	artifactId: opt(str()),
});

const logEntrySchema = union([
	obj({
		kind: lit("ingress"),
		requestId: str(),
		tokens: map(arr(unknown())),
		at: int({ minimum: 0 }),
	}),
	obj({
		kind: lit("occurrence"),
		transition: str(),
		binding: map(unknown()),
		at: int({ minimum: 0 }),
	}),
	obj({
		kind: lit("reserve"),
		opId: str(),
		transition: str(),
		binding: map(unknown()),
		at: int({ minimum: 0 }),
	}),
	obj({
		kind: lit("complete"),
		opId: str(),
		transition: str(),
		variant: str(),
		value: unknown(),
		at: int({ minimum: 0 }),
	}),
]);

const workerResultSchema = obj({
	marking: map(arr(unknown())),
	log: arr(logEntrySchema),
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

type LogEntryRecord =
	| {
			readonly kind: "ingress";
			readonly requestId: string;
			readonly tokens: Readonly<Record<string, readonly unknown[]>>;
			readonly at: number;
	  }
	| {
			readonly kind: "occurrence";
			readonly transition: string;
			readonly binding: Readonly<Record<string, unknown>>;
			readonly at: number;
	  }
	| {
			readonly kind: "reserve";
			readonly opId: string;
			readonly transition: string;
			readonly binding: Readonly<Record<string, unknown>>;
			readonly at: number;
	  }
	| {
			readonly kind: "complete";
			readonly opId: string;
			readonly transition: string;
			readonly variant: string;
			readonly value: unknown;
			readonly at: number;
	  };

type WorkerOutput = {
	readonly marking: Readonly<Record<string, readonly unknown[]>>;
	readonly log: readonly LogEntryRecord[];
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

const activeChildren = new Set<ChildProcess>();

function spawnTrackedWorker(args: readonly string[]): ChildProcess {
	const child = spawn(process.execPath, [...args], { stdio: ["ignore", "pipe", "pipe"] });
	activeChildren.add(child);
	const forget = (): void => {
		activeChildren.delete(child);
	};
	child.once("close", forget);
	child.once("exit", forget);
	return child;
}

function killActiveChildren(): void {
	for (const child of activeChildren) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}
	activeChildren.clear();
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

function toToken(value: unknown): Token {
	return copyJson(value);
}

function mergeIngress(marking: Marking, tokens: Readonly<Record<string, readonly unknown[]>>): Marking {
	const next: Record<PlaceId, readonly Token[]> = { ...marking };
	for (const [place, list] of Object.entries(tokens)) {
		const pid = placeId(place);
		next[pid] = [...(next[pid] ?? []), ...list.map(toToken)];
	}
	return next;
}

function replayLogToMarking(net: Net, log: readonly LogEntryRecord[]): Marking {
	let marking: Marking = {};
	const inFlight = new Map<string, Binding>();
	for (const entry of log) {
		marking = applyLogEntry(net, marking, inFlight, entry);
	}
	return marking;
}

function applyLogEntry(net: Net, marking: Marking, inFlight: Map<string, Binding>, entry: LogEntryRecord): Marking {
	if (entry.kind === "ingress") {
		return mergeIngress(marking, entry.tokens);
	}
	if (entry.kind === "occurrence") {
		return applyOccurrence(net, marking, entry);
	}
	if (entry.kind === "reserve") {
		return applyReserve(net, marking, inFlight, entry);
	}
	return applyComplete(net, marking, inFlight, entry);
}

function applyReserve(
	net: Net,
	marking: Marking,
	inFlight: Map<string, Binding>,
	entry: Extract<LogEntryRecord, { readonly kind: "reserve" }>,
): Marking {
	const handler = (net.handlers ?? []).find((item) => item.id === transitionId(entry.transition));
	if (handler === undefined) {
		throw new Error(`unknown handler in log: ${entry.transition}`);
	}
	const binding: Record<string, Token> = {};
	for (const [key, value] of Object.entries(entry.binding)) {
		binding[key] = toToken(value);
	}
	const stepped = reserveHandler(handler, binding, marking);
	if (!stepped.ok) {
		throw new Error(`reserve replay failed on ${entry.transition}: ${stepped.error.kind}`);
	}
	inFlight.set(entry.opId, binding);
	return stepped.value;
}

function applyComplete(
	net: Net,
	marking: Marking,
	inFlight: Map<string, Binding>,
	entry: Extract<LogEntryRecord, { readonly kind: "complete" }>,
): Marking {
	const handler = (net.handlers ?? []).find((item) => item.id === transitionId(entry.transition));
	const binding = inFlight.get(entry.opId);
	if (handler === undefined || binding === undefined) {
		throw new Error(`unknown completion in log: ${entry.opId}`);
	}
	const stepped = completeHandler(handler, binding, { variant: entry.variant, value: toToken(entry.value) }, marking);
	if (!stepped.ok) {
		throw new Error(`complete replay failed on ${entry.opId}: ${stepped.error.kind}`);
	}
	inFlight.delete(entry.opId);
	return stepped.value;
}

function applyOccurrence(
	net: Net,
	marking: Marking,
	entry: Extract<LogEntryRecord, { readonly kind: "occurrence" }>,
): Marking {
	const transition = net.transitions.find((item) => item.id === transitionId(entry.transition));
	if (transition === undefined) {
		throw new Error(`unknown transition in log: ${entry.transition}`);
	}
	const binding: Record<string, Token> = {};
	for (const [key, value] of Object.entries(entry.binding)) {
		binding[key] = toToken(value);
	}
	const stepped = fire(transition, binding, marking);
	if (!stepped.ok) {
		throw new Error(`replay failed on ${entry.transition}: ${stepped.error.kind}`);
	}
	return stepped.value;
}

function assertExpectedRecoveryOutput(output: WorkerOutput, analysisNet: Net): void {
	expect(output.reports).toStrictEqual([]);
	expect(output.pendingCount).toBe(0);
	expect(output.rawOps).toStrictEqual({});
	expect(output.marking).toStrictEqual({ [placeId("deployed")]: ["pr-1"] });
	expect(replayLogToMarking(analysisNet, output.log)).toStrictEqual(output.marking);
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
	afterEach(killActiveChildren);

	test("recovers across all child-process SIGKILL boundaries with fresh nonces, zero duplicate effects, concrete settledMeta, and independent log replay", async () => {
		const parsed = readNet(SIGKILL_PNET);
		if (!parsed.ok) {
			throw new Error("invalid sigkill pnet");
		}
		const replayNet = parsed.value.net;
		const dir = mkdtempSync(join(tmpdir(), "petrus-drivers-sigkill-"));
		onTestFinished(() => {
			rmSync(dir, { recursive: true, force: true });
		});

		const baseFiles = scenarioFiles(dir, "base");
		const baseline = await runWorkerToCompletion("baseline", "sk-base-1", baseFiles);
		assertExpectedRecoveryOutput(baseline, replayNet);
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
			assertExpectedRecoveryOutput(recovered, replayNet);
			expect(recovered).toStrictEqual(baseline);
		}
	}, 30_000);
});
