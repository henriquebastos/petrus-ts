import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { arr, map, num, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import { readRetentionEnv as driversReadRetentionEnv } from "../../packages/drivers/test/disk.ts";
import { readRetentionEnv as hostReadRetentionEnv } from "../../packages/host/test/helpers.ts";
import { readRetentionEnv as runtimeReadRetentionEnv } from "../../packages/runtime/test/disk.ts";
import { parseJson } from "../../scripts/json.ts";
import { childEnv, readJson, repoRoot, sandbox } from "./tools.ts";

type ProbeResult = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

function runWithRetention(
	command: string,
	args: readonly string[],
	cwd: string,
	retentionEnv: string | undefined,
): Promise<ProbeResult> {
	const base = Object.entries(childEnv(cwd)).filter(
		([key]) => key !== "PI_DURABLE_DOCUMENT_RETENTION_MS" && key !== "FORCE_COLOR" && key !== "NO_COLOR",
	);
	const colorEnv: readonly [string, string][] = [
		["NO_COLOR", "1"],
		["FORCE_COLOR", "0"],
	];
	const env =
		retentionEnv === undefined
			? Object.fromEntries([...base, ...colorEnv])
			: Object.fromEntries([...base, ...colorEnv, ["PI_DURABLE_DOCUMENT_RETENTION_MS", retentionEnv]]);
	return new Promise((resolve) => {
		execFile(command, [...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
			resolve({ exitCode, stdout, stderr });
		});
	});
}

function runNodeProbe(pkgDir: string, code: string, retentionEnv: string | undefined): Promise<ProbeResult> {
	return runWithRetention(process.execPath, ["--input-type=module", "-e", code], pkgDir, retentionEnv);
}

function runVitestWithRetention(
	args: readonly string[],
	cwd: string,
	retentionEnv: string | undefined,
): Promise<ProbeResult> {
	return runWithRetention(join(repoRoot, "node_modules", ".bin", "vitest"), args, cwd, retentionEnv);
}

const reloadResultSchema = obj({ reloads: num() });

async function measureReloads(
	pkg: string,
	code: string,
): Promise<{ readonly defaultReloads: number; readonly evictingReloads: number }> {
	const pkgDir = join(repoRoot, "packages", pkg);
	const defRun = await runNodeProbe(pkgDir, code, undefined);
	expect(defRun.exitCode, defRun.stderr).toBe(0);
	const evRun = await runNodeProbe(pkgDir, code, "0");
	expect(evRun.exitCode, evRun.stderr).toBe(0);
	return {
		defaultReloads: parseJson(defRun.stdout, reloadResultSchema).reloads,
		evictingReloads: parseJson(evRun.stdout, reloadResultSchema).reloads,
	};
}

const countingStorageSnippet = `
function countingStorage(backing, kind) {
  let count = 0;
  const storage = new Proxy(backing, {
    get(target, property) {
      if (property === "findDocument") {
        return (address, at, ctx) => {
          if (address.kind === kind) {
            count += 1;
          }
          return target.findDocument(address, at, ctx);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { storage, count: () => count };
}
async function flushSweep() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
`;

function diskProbeCode(kind: string): string {
	return `
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { createClock, createDisk } from "./test/disk.ts";
${countingStorageSnippet}
const probeDoc = defineDoc({
  kind: ${JSON.stringify(kind)},
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ n: 0 }),
  checkpointWhen: () => false,
});
const counted = countingStorage(new MemoryStorage(), probeDoc.definition.kind);
const disk = createDisk([], createClock(0), counted.storage);
const proc = await disk.open();
try {
  const root = await proc.harness.root(BACKGROUND_CONTEXT);
  await proc.harness.commit(async (tx) => {
    const draft = await tx.doc(probeDoc, root.id);
    draft.n = 1;
  }, BACKGROUND_CONTEXT);
  await flushSweep();
  const before = counted.count();
  await proc.harness.snapshot(probeDoc, root.id, BACKGROUND_CONTEXT);
  process.stdout.write(JSON.stringify({ reloads: counted.count() - before }));
} finally {
  await proc.close();
}
`;
}

const sigkillWorkerProbeCode = `
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, MemoryStorage } from "@earendil-works/pi-durable";
import { openWorkerHarness } from "./test/sigkill-worker.ts";
${countingStorageSnippet}
const probeDoc = defineDoc({
  kind: "gate.evict.worker",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ n: 0 }),
  checkpointWhen: () => false,
});
const counted = countingStorage(new MemoryStorage(), probeDoc.definition.kind);
const session = await openWorkerHarness("unused.sqlite", defineExtension({ name: "gate.evict.ext" }), counted.storage);
try {
  const root = await session.harness.root(BACKGROUND_CONTEXT);
  await session.harness.commit(async (tx) => {
    const draft = await tx.doc(probeDoc, root.id);
    draft.n = 1;
  }, BACKGROUND_CONTEXT);
  await flushSweep();
  const before = counted.count();
  await session.harness.snapshot(probeDoc, root.id, BACKGROUND_CONTEXT);
  process.stdout.write(JSON.stringify({ reloads: counted.count() - before }));
} finally {
  await session.close();
}
`;

const hostProbeCode = `
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { WorkflowCatalogDoc } from "./src/index.ts";
import { createNonceSource, createTestClock, openTestHost, pureOrderPnet } from "./test/helpers.ts";
${countingStorageSnippet}
const counted = countingStorage(new MemoryStorage(), WorkflowCatalogDoc.definition.kind);
const clock = createTestClock(1_000);
const host = await openTestHost({ storage: counted.storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("ev-host") });
try {
  await host.deploy({ workflowId: "wf", pnetSource: pureOrderPnet, bindings: {} }, BACKGROUND_CONTEXT);
  await flushSweep();
  const before = counted.count();
  await host.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
  process.stdout.write(JSON.stringify({ reloads: counted.count() - before }));
} finally {
  await host.close(BACKGROUND_CONTEXT);
}
`;

const cliProbeCode = `
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { runBin } from "./bin/petrus.ts";
import { runCli, WorkflowCatalogDoc } from "./src/index.ts";
import { createTestCliEnv, openTestHost, openTestServer, pureOrderPnet } from "./test/helpers.ts";
${countingStorageSnippet}
const dir = mkdtempSync(join(tmpdir(), "petrus-evict-cli-"));
try {
  writeFileSync(join(dir, "order.pnet"), pureOrderPnet, "utf8");
  const makeCountingOpen = () => {
    const counted = countingStorage(new MemoryStorage(), WorkflowCatalogDoc.definition.kind);
    let reloads = 0;
    const openHost = async (opts) => {
      const { sqlitePath: _ignored, ...rest } = opts;
      const host = await openTestHost({ ...rest, storage: counted.storage });
      const origClose = host.close;
      return {
        ...host,
        close: async (c) => {
          await flushSweep();
          const before = counted.count();
          await host.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
          reloads += counted.count() - before;
          await origClose(c);
        },
      };
    };
    return { openHost, reloads: () => reloads };
  };
  const cliRun = makeCountingOpen();
  const cliEnv = createTestCliEnv(dir, { openHost: cliRun.openHost, openServer: openTestServer });
  const res = await runCli(["run", "order.pnet", "--once"], cliEnv);
  if (res.exitCode !== 0) {
    throw new Error("runCli failed: " + res.stderr);
  }
  const binRun = makeCountingOpen();
  let binErr = "";
  const binCode = await runBin(["run", "order.pnet", "--once"], dir, {
    writeStdout: () => undefined,
    writeStderr: (s) => { binErr += s; },
    openHost: binRun.openHost,
    openServer: openTestServer,
  });
  if (binCode !== 0) {
    throw new Error("runBin failed with code " + String(binCode) + ": " + binErr);
  }
  if ((cliRun.reloads() > 0) !== (binRun.reloads() > 0)) {
    throw new Error("runCli and runBin eviction reload counts disagreed");
  }
  process.stdout.write(JSON.stringify({ reloads: cliRun.reloads() + binRun.reloads() }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`;

describe("Pi Durable cache eviction pass and teardown timeout proof", () => {
	test("package.json defines standalone test:evicting without coverage and trailing /test/ paths", () => {
		const manifest = readJson(join(repoRoot, "package.json"), obj({ scripts: map(str()) }, { open: true }));
		const script = manifest.scripts["test:evicting"];
		expect(script).toBe(
			"PI_DURABLE_DOCUMENT_RETENTION_MS=0 vitest run packages/runtime/test/ packages/drivers/test/ packages/host/test/",
		);
		expect(script).not.toContain("--coverage");
		const verifyScript = readFileSync(join(repoRoot, "scripts", "verify.ts"), "utf8");
		expect(verifyScript).not.toContain("test:evicting");
	});

	test("readRetentionEnv parses nonnegative safe integers strictly and rejects malformed values", () => {
		for (const readEnv of [runtimeReadRetentionEnv, driversReadRetentionEnv, hostReadRetentionEnv]) {
			expect(readEnv(undefined)).toBeUndefined();
			expect(readEnv("")).toBeUndefined();
			expect(readEnv("0")).toBe(0);
			expect(readEnv("1")).toBe(1);
			expect(readEnv("600000")).toBe(600_000);
			expect(readEnv(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
			for (const bad of ["-1", "1.5", "00", " 0", "0 ", "abc", "NaN", "Infinity", "1e3", "9007199254740992"]) {
				expect(() => readEnv(bad), bad).toThrow(RangeError);
			}
		}
	});

	test("planted unwired eviction fixture fails under PI_DURABLE_DOCUMENT_RETENTION_MS=0", async () => {
		const root = sandbox({
			"vitest.config.ts": "vitest.config.ts",
			"test/test-scope.ts": "test/test-scope.ts",
			"test/test-scope-setup.ts": "test/test-scope-setup.ts",
			"packages/runtime/package.json": "packages/runtime/package.json",
			"packages/runtime/node_modules": "packages/runtime/node_modules",
			"packages/runtime/test/unwired-eviction.test.ts": "fixtures/eviction/unwired-eviction.test.ts",
		});
		try {
			const run = await runVitestWithRetention(["run", "packages/runtime/test/unwired-eviction.test.ts"], root, "0");
			expect(run.exitCode, run.stdout + run.stderr).toBe(1);
			expect(run.stdout + run.stderr).toContain("expected 0 to be greater than 0");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("wiring PI_DURABLE_DOCUMENT_RETENTION_MS=0 forces Storage.findDocument reloads across runtime, drivers, sigkill-worker, host, and cli", async () => {
		const runtime = await measureReloads("runtime", diskProbeCode("gate.evict.runtime"));
		expect(runtime.defaultReloads).toBe(0);
		expect(runtime.evictingReloads).toBeGreaterThan(0);

		const drivers = await measureReloads("drivers", diskProbeCode("gate.evict.drivers"));
		expect(drivers.defaultReloads).toBe(0);
		expect(drivers.evictingReloads).toBeGreaterThan(0);

		const worker = await measureReloads("drivers", sigkillWorkerProbeCode);
		expect(worker.defaultReloads).toBe(0);
		expect(worker.evictingReloads).toBeGreaterThan(0);

		const host = await measureReloads("host", hostProbeCode);
		expect(host.defaultReloads).toBe(0);
		expect(host.evictingReloads).toBeGreaterThan(0);

		const cli = await measureReloads("host", cliProbeCode);
		expect(cli.defaultReloads).toBe(0);
		expect(cli.evictingReloads).toBeGreaterThan(0);
	});

	test("Vitest timeout inside inProcess dumps active wait labels, runs deterministic teardown order, and leaks zero wait labels to the next test", async () => {
		const root = mkdtempSync(join(tmpdir(), "petrus-timeout-gate-"));
		const eventsPath = join(root, "events.json");
		const createdTempPath = join(root, "temp-dir.txt");
		try {
			symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
			mkdirSync(join(root, "packages", "runtime", "test"), { recursive: true });
			symlinkSync(
				join(repoRoot, "packages", "runtime", "node_modules"),
				join(root, "packages", "runtime", "node_modules"),
			);
			const baseConfigImport = JSON.stringify(join(repoRoot, "vitest.config.ts"));
			writeFileSync(
				join(root, "vitest.config.ts"),
				`import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import base from ${baseConfigImport};
const rawSetup = base.test?.setupFiles;
const setupList = Array.isArray(rawSetup) ? rawSetup : rawSetup === undefined ? [] : [rawSetup];
export default defineConfig({
  test: {
    isolate: base.test?.isolate ?? false,
    maxWorkers: 1,
    setupFiles: setupList.map((entry) => resolve(${JSON.stringify(repoRoot)}, entry)),
  },
});
`,
				"utf8",
			);
			const diskImport = JSON.stringify(join(repoRoot, "packages", "runtime", "test", "disk.ts"));
			const scopeImport = JSON.stringify(join(repoRoot, "test", "test-scope.ts"));
			const runtimeImport = JSON.stringify(join(repoRoot, "packages", "runtime", "src", "index.ts"));
			const abortPropsImport = JSON.stringify(join(repoRoot, "packages", "runtime", "test", "abort-properties.ts"));
			const nativeExecImport = JSON.stringify(join(repoRoot, "packages", "runtime", "test", "native-execution.ts"));
			writeFileSync(
				join(root, "packages", "runtime", "test", "timeout-proof.test.ts"),
				`import { existsSync, writeFileSync } from "node:fs";
import { expect, onTestFinished, test } from "vitest";
import { activeWaitLabels, currentTestScope } from ${scopeImport};
import { context, createClock, createDisk, inProcess } from ${diskImport};
import { createRuntime } from ${runtimeImport};
import { jobsEvents, work, workOptions } from ${abortPropsImport};
import { immediateExecution } from ${nativeExecImport};

const events = [];
let firstScope;
let firstDisk;
let releaseDelayedFreshOpen = () => undefined;
let delayedFreshOpenError = "";
let beforeCloseLateOpenError = "";
let earlierHookTempDir = "";

test("times out inside inProcess and tears down in deterministic order", async () => {
  // Registered BEFORE any createDisk() or currentTestScope() call so AsyncLocalStorage must already be bound.
  void new Promise((resolve) => { releaseDelayedFreshOpen = resolve; }).then(async () => {
    try {
      await createDisk([], createClock(0)).open();
    } catch (error) {
      delayedFreshOpenError = error instanceof Error ? error.message : String(error);
    }
  });
  onTestFinished(async () => {
    const hookDisk = createDisk([], createClock(0));
    earlierHookTempDir = currentTestScope().makeTempDir("petrus-hook-open-");
    await hookDisk.open();
  });
  let releaseGate = () => undefined;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const clock = createClock(0);
  const gatedHandler = immediateExecution(work, async ({ binding }) => {
    await gate;
    return { variant: "done", value: binding.j };
  });
  const runtime = createRuntime(workOptions(gatedHandler, clock));
  const disk = createDisk([runtime.extension], clock);
  firstDisk = disk;
  const scope = currentTestScope();
  firstScope = scope;
  const dir = scope.makeTempDir("petrus-timeout-inner-");
  writeFileSync(${JSON.stringify(createdTempPath)}, dir, "utf8");
  scope.registerServer(async () => {
    events.push("serverClose:" + String(existsSync(dir)));
  });
  await inProcess(disk, {}, async (proc) => {
    proc.onBeforeClose(async () => {
      events.push("beforeClose:" + String(existsSync(dir)));
      try {
        await createDisk([], createClock(0)).open();
      } catch (error) {
        beforeCloseLateOpenError = error instanceof Error ? error.message : String(error);
      }
      releaseGate();
    });
    const origClose = proc.harness.close.bind(proc.harness);
    proc.harness.close = async (c) => {
      events.push("harnessClose:" + String(existsSync(dir)));
      await origClose(c);
    };
    const rootConv = await proc.harness.root(context);
    await runtime.instance(proc.harness, rootConv.id).deliver(jobsEvents(["j1"], 1), context);
    await proc.runReady();
  });
}, 250);

test("next test in same worker observes zero retained wait labels, rejected delayed restart, rejected fresh late open, and deleted temp dirs", async () => {
  expect(activeWaitLabels()).toStrictEqual([]);
  expect(firstScope.activeWaitLabels()).toStrictEqual([]);
  await expect(firstDisk.open()).rejects.toThrow("teardown started");
  expect(beforeCloseLateOpenError).toContain("teardown started");
  expect(earlierHookTempDir).not.toBe("");
  expect(existsSync(earlierHookTempDir)).toBe(false);
  releaseDelayedFreshOpen();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(delayedFreshOpenError).toContain("teardown started");
  writeFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(events), "utf8");
});

let retryAttempt = 0;
test("retries get a fresh live scope", { retry: 1 }, async () => {
  retryAttempt += 1;
  await createDisk([], createClock(0)).open();
  if (retryAttempt === 1) {
    throw new Error("intentional first attempt failure");
  }
});

test("repeats get a fresh live scope", { repeats: 1 }, async () => {
  await createDisk([], createClock(0)).open();
});

test("duplicate test name", async () => {
  await createDisk([], createClock(0)).open();
});

test("duplicate test name", async () => {
  await createDisk([], createClock(0)).open();
});

const extendedTest = test.extend({ customValue: "ok" });
extendedTest("extended fixtures work with aroundEach", async ({ customValue }) => {
  expect(customValue).toBe("ok");
  await createDisk([], createClock(0)).open();
});
`,
				"utf8",
			);
			const run = await runVitestWithRetention(
				["run", "packages/runtime/test/timeout-proof.test.ts"],
				root,
				undefined,
			);
			const cleanStdout = stripVTControlCharacters(run.stdout);
			const cleanStderr = stripVTControlCharacters(run.stderr);
			const cleanCombined = cleanStdout + cleanStderr;
			expect(run.exitCode).toBe(1);
			expect(cleanStderr).toContain("[petrus-test-wait]");
			expect(cleanStderr).toContain("runtime.runReady");
			expect(cleanStdout).toContain("1 failed | 6 passed (7)");
			expect(cleanCombined).toContain("Test timed out in 250ms");
			expect(cleanCombined).toContain("[1/1]");
			expect(cleanCombined).not.toContain("[1/2]");
			expect(cleanCombined).not.toContain("Unhandled");
			expect(readJson(eventsPath, arr(str()))).toStrictEqual([
				"beforeClose:true",
				"serverClose:true",
				"harnessClose:true",
			]);
			const tempDir = readFileSync(createdTempPath, "utf8").trim();
			expect(existsSync(tempDir)).toBe(false);
		} finally {
			if (existsSync(createdTempPath)) {
				const tempDir = readFileSync(createdTempPath, "utf8").trim();
				if (tempDir !== "" && existsSync(tempDir)) {
					rmSync(tempDir, { recursive: true, force: true });
				}
			}
			rmSync(root, { recursive: true, force: true });
		}
	});
});
