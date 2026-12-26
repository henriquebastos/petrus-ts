import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fc } from "@fast-check/vitest";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import { createNodeCliEnv } from "../bin/petrus.ts";
import type { CliEnv, ExternalPluginDiscovery, SignalSource } from "../src/index.ts";
import {
	BUILTIN_CLI_COMMANDS,
	collectPluginSearchDirs,
	createNodePluginDiscovery,
	deriveSiblingPluginDirs,
	discoverExternalPlugins,
	exitCodeForSignal,
	isValidExternalSubcommand,
	nodeIsExecutableFile,
	nodeListDir,
	resolveExternalSubcommand,
	runCli,
	spawnExternalCommand,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestCliEnv,
	createTestClock,
	makeTempDir,
	onTestBeforeClose,
	openTestHost,
	openTestServer,
	registerTestChild,
	registerTestProcessGroup,
} from "./helpers.ts";

const HOST_PKG_DIR = resolve(import.meta.dirname, "..");
const PETRUS_BIN = join(HOST_PKG_DIR, "bin", "petrus.ts");

type FakeSignalHarness = {
	readonly source: SignalSource;
	readonly emit: (signal: "SIGINT" | "SIGTERM") => void;
	readonly listenerCount: (signal: "SIGINT" | "SIGTERM") => number;
};

function createFakeSignalSource(): FakeSignalHarness {
	const listeners = new Map<"SIGINT" | "SIGTERM", Set<() => void>>([
		["SIGINT", new Set()],
		["SIGTERM", new Set()],
	]);
	const getSet = (signal: "SIGINT" | "SIGTERM"): Set<() => void> => {
		const set = listeners.get(signal);
		if (set === undefined) {
			throw new Error(`unexpected signal ${signal}`);
		}
		return set;
	};
	return {
		source: {
			on: (signal, listener) => {
				getSet(signal).add(listener);
			},
			off: (signal, listener) => {
				getSet(signal).delete(listener);
			},
		},
		emit: (signal) => {
			for (const listener of [...getSet(signal)]) {
				listener();
			}
		},
		listenerCount: (signal) => getSet(signal).size,
	};
}

function makeFakeDiscovery(
	searchDirs: readonly string[],
	entriesByDir: Readonly<Record<string, readonly string[]>>,
	executables: ReadonlySet<string>,
): ExternalPluginDiscovery {
	return {
		searchDirs,
		listDir: (dir) => entriesByDir[dir] ?? [],
		isExecutableFile: (filePath) => executables.has(filePath),
	};
}

function makeBaseCliEnv(cwd: string, overrides: Partial<CliEnv> = {}): CliEnv {
	return createTestCliEnv(cwd, { nonce: createNonceSource("dispatch"), ...overrides }, createTestClock(50_000));
}

function writeExecutableScript(filePath: string, jsBody: string): void {
	writeFileSync(filePath, `#!${process.execPath}\n${jsBody}\n`, "utf8");
	chmodSync(filePath, 0o755);
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(filePath)) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${filePath}`);
		}
		await new Promise((resolveWait) => {
			setTimeout(resolveWait, 20);
		});
	}
}

function killGroupBestEffort(pid: number | undefined): void {
	if (pid === undefined) {
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// Group already exited.
	}
}

function waitForExitWithTimeout(child: ChildProcess, timeoutMs = 5_000): Promise<number | null> {
	return new Promise((resolveExit, rejectExit) => {
		const onExit = (code: number | null): void => {
			clearTimeout(timer);
			resolveExit(code);
		};
		const timer = setTimeout(() => {
			child.off("exit", onExit);
			rejectExit(new Error(`child timed out waiting to exit after ${String(timeoutMs)}ms`));
		}, timeoutMs);
		child.once("exit", onExit);
	});
}

function cleanupLivingChild(child: ChildProcess): void {
	if (child.exitCode === null && child.signalCode === null) {
		killGroupBestEffort(child.pid);
	}
}

function readPluginPid(readyFile: string): number | undefined {
	if (!existsSync(readyFile)) {
		return undefined;
	}
	const parsed = Number(readFileSync(readyFile, "utf8").trim());
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function stopCliGracefullyThenKill(parent: ChildProcess, readyFile: string): Promise<void> {
	const killKnownPlugin = (): void => {
		const pid = readPluginPid(readyFile);
		if (pid !== undefined) {
			killGroupBestEffort(pid);
		}
	};
	if (parent.exitCode !== null || parent.signalCode !== null) {
		killKnownPlugin();
		return Promise.resolve();
	}
	return new Promise<void>((resolveStop) => {
		const finish = (): void => {
			clearTimeout(timer);
			killKnownPlugin();
			resolveStop();
		};
		const timer = setTimeout(() => {
			parent.off("exit", finish);
			cleanupLivingChild(parent);
			finish();
		}, 500);
		parent.once("exit", finish);
		try {
			parent.kill("SIGTERM");
		} catch {
			finish();
		}
	});
}

function spawnTrackedCli(
	binDir: string,
	dir: string,
	pluginName: string,
): ChildProcessByStdio<null, Readable, Readable> {
	if (currentTestScope().isTearingDown()) {
		throw new Error("cannot spawn CLI process after test teardown started");
	}
	const childEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
	const parent = spawn(process.execPath, [PETRUS_BIN, pluginName], {
		cwd: dir,
		env: childEnv,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	registerTestChild(parent, { detached: true });
	return parent;
}

async function runSingleDeliverySignalCheck(
	dir: string,
	binDir: string,
	signal: "SIGINT" | "SIGTERM",
	mode: "direct" | "group",
): Promise<void> {
	const suffix = `${signal.toLowerCase()}-${mode}`;
	const readyFile = join(dir, `ready-${suffix}.txt`);
	const countFile = join(dir, `count-${suffix}.txt`);
	const pluginName = `async-${suffix}`;
	writeExecutableScript(
		join(binDir, `petrus-${pluginName}`),
		`import { appendFileSync, writeFileSync } from "node:fs";
process.once(${JSON.stringify(signal)}, () => {
  appendFileSync(${JSON.stringify(countFile)}, "1\\n");
  setTimeout(() => process.exit(0), 80);
});
writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
setTimeout(() => process.exit(99), 10_000);`,
	);

	const parent = spawnTrackedCli(binDir, dir, pluginName);
	onTestBeforeClose(() => stopCliGracefullyThenKill(parent, readyFile));
	let parentStdout = "";
	parent.stdout.setEncoding("utf8");
	parent.stdout.on("data", (chunk: string) => {
		parentStdout += chunk;
	});
	try {
		await waitForFile(readyFile);
		const pid = readPluginPid(readyFile);
		if (pid !== undefined) {
			registerTestProcessGroup(pid);
		}
		const exitPromise = waitForExitWithTimeout(parent);
		const targetPid = parent.pid ?? -1;
		expect(targetPid).toBeGreaterThan(0);
		process.kill(mode === "group" ? -targetPid : targetPid, signal);
		const exitCode = await exitPromise;
		expect(exitCode).toBe(0);
		expect(parentStdout).toBe("");
		expect(readFileSync(countFile, "utf8")).toBe("1\n");
	} finally {
		await stopCliGracefullyThenKill(parent, readyFile);
	}
}

describe("git-style external subcommand dispatch", () => {
	test("validates external subcommand tokens strictly and never probes invalid or built-in names", () => {
		const validPattern = /^[a-z0-9][a-z0-9-]*$/;
		fc.assert(
			fc.property(fc.string(), (candidate) => {
				expect(isValidExternalSubcommand(candidate)).toBe(validPattern.test(candidate));
				let probed = false;
				const discovery: ExternalPluginDiscovery = {
					searchDirs: ["/fake/bin"],
					listDir: () => [],
					isExecutableFile: () => {
						probed = true;
						return true;
					},
				};
				const resolved = resolveExternalSubcommand(candidate, discovery);
				if (!validPattern.test(candidate) || BUILTIN_CLI_COMMANDS.has(candidate)) {
					expect(resolved).toBeUndefined();
					expect(probed).toBe(false);
				} else {
					expect(resolved).toBe(`/fake/bin/petrus-${candidate}`);
					expect(probed).toBe(true);
				}
			}),
		);

		for (const bad of ["", "../foo", "../../bin/sh", "a/b", "a\\b", "-foo", "--help", "Foo", "foo.ts", "foo_bar"]) {
			expect(isValidExternalSubcommand(bad)).toBe(false);
		}
		for (const good of ["mcp", "antigravity", "stop-hook", "sidecar", "a", "0-test"]) {
			expect(isValidExternalSubcommand(good)).toBe(true);
		}
	});

	test("gives built-in commands precedence over external plugins and excludes built-ins from --help", async () => {
		const dir = makeTempDir("petrus-dispatch-builtin-");
		let spawnedPath: string | undefined;
		const discovery = makeFakeDiscovery(
			["/bin-a", "/bin-b"],
			{
				"/bin-a": [
					"petrus-doctor",
					"petrus-check",
					"petrus-help",
					"petrus-mcp",
					"petrus-dir-only",
					"petrus-nonexec",
					"petrus-bad.ts",
					"petrus-UPPER",
					"unrelated",
				],
				"/bin-b": ["petrus-antigravity", "petrus-mcp"],
			},
			new Set([
				"/bin-a/petrus-doctor",
				"/bin-a/petrus-check",
				"/bin-a/petrus-help",
				"/bin-a/petrus-mcp",
				"/bin-b/petrus-antigravity",
				"/bin-b/petrus-mcp",
			]),
		);
		const env = makeBaseCliEnv(dir, {
			pluginDiscovery: discovery,
			spawnExternal: (executablePath) => {
				spawnedPath = executablePath;
				return Promise.resolve({ exitCode: 0, stderr: "" });
			},
		});

		const doctor = await runCli(["doctor"], env);
		expect(doctor.exitCode).toBe(0);
		expect(spawnedPath).toBeUndefined();
		expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true });

		const checkHelp = await runCli(["check", "-h"], env);
		expect(checkHelp.exitCode).toBe(0);
		expect(spawnedPath).toBeUndefined();

		const noArgs = await runCli([], env);
		const help = await runCli(["--help"], env);
		const shortHelp = await runCli(["-h"], env);
		expect(noArgs.exitCode).toBe(0);
		expect(help.stdout).toBe(noArgs.stdout);
		expect(shortHelp.stdout).toBe(noArgs.stdout);
		expect(help.stdout).toContain("External plugins:");
		expect(help.stdout.indexOf("  antigravity")).toBeLessThan(help.stdout.indexOf("  mcp"));
		expect(help.stdout).not.toContain("petrus-doctor");
		expect(help.stdout).not.toContain("petrus-check");
		expect(help.stdout).not.toContain("petrus-help");
		expect(help.stdout).not.toContain("dir-only");
		expect(help.stdout).not.toContain("nonexec");

		const discovered = discoverExternalPlugins(discovery);
		expect(discovered).toStrictEqual([
			{ name: "antigravity", executablePath: "/bin-b/petrus-antigravity" },
			{ name: "mcp", executablePath: "/bin-a/petrus-mcp" },
		]);

		// Throwing discovery seam during --help returns clean exit 1 CliResult instead of rejecting.
		const failingHelp = await runCli(
			["--help"],
			makeBaseCliEnv(dir, {
				pluginDiscovery: {
					searchDirs: ["/boom"],
					listDir: () => {
						throw new Error("boom discovery");
					},
					isExecutableFile: () => false,
				},
			}),
		);
		expect(failingHelp.exitCode).toBe(1);
		expect(failingHelp.stderr).toContain("boom discovery");
	});

	test("forwards external subcommand args verbatim with zero stdout pollution and propagates exit codes", async () => {
		const dir = makeTempDir("petrus-dispatch-args-");
		const calls: { readonly executablePath: string; readonly args: readonly string[]; readonly cwd: string }[] = [];
		const discovery = makeFakeDiscovery(
			["/plugins"],
			{ "/plugins": ["petrus-antigravity", "petrus-fail"] },
			new Set(["/plugins/petrus-antigravity", "/plugins/petrus-fail"]),
		);
		const env = makeBaseCliEnv(dir, {
			pluginDiscovery: discovery,
			spawnExternal: (executablePath, args, options) => {
				calls.push({ executablePath, args, cwd: options.cwd });
				if (executablePath.endsWith("petrus-fail")) {
					return Promise.resolve({ exitCode: 42, stderr: "" });
				}
				return Promise.resolve({ exitCode: 0, stderr: "" });
			},
		});

		const forwardedArgs = ["doctor", "/tmp/bundle", "--help", "--flag=value", "--", "-1"];
		const ok = await runCli(["antigravity", ...forwardedArgs], env);
		expect(ok).toStrictEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(calls[0]).toStrictEqual({
			executablePath: "/plugins/petrus-antigravity",
			args: forwardedArgs,
			cwd: dir,
		});

		const failed = await runCli(["fail", "--strict"], env);
		expect(failed).toStrictEqual({ exitCode: 42, stdout: "", stderr: "" });

		const traversal = await runCli(["../evil", "arg"], env);
		expect(traversal.exitCode).toBe(1);
		expect(traversal.stdout).toBe("");
		expect(traversal.stderr).toContain("unknown command: ../evil");

		const slash = await runCli(["a/b"], env);
		expect(slash.exitCode).toBe(1);
		expect(slash.stdout).toBe("");
		expect(slash.stderr).toContain("unknown command: a/b");

		const missing = await runCli(["not-installed", "--help"], env);
		expect(missing.exitCode).toBe(1);
		expect(missing.stdout).toBe("");
		expect(missing.stderr).toContain("unknown command: not-installed");
		expect(calls).toHaveLength(2);
	});

	test("skips directories and non-executable files on disk, preserves symlink-before-.. paths, and resolves sibling dirs", async () => {
		const root = makeTempDir("petrus-dispatch-fs-");
		const binA = join(root, "bin-a");
		const binB = join(root, "bin-b");
		const targetDir = join(root, "targets");
		mkdirSync(binA, { recursive: true });
		mkdirSync(binB, { recursive: true });
		mkdirSync(targetDir, { recursive: true });

		// Directory named petrus-folder with +x must be skipped
		const dirPlugin = join(binA, "petrus-folder");
		mkdirSync(dirPlugin, { recursive: true });
		chmodSync(dirPlugin, 0o755);

		// Non-executable file must be skipped
		const nonExec = join(binA, "petrus-plain");
		writeFileSync(nonExec, "#!/bin/sh\necho hi\n", "utf8");
		chmodSync(nonExec, 0o644);

		// Valid executable symlink in binB
		const realTarget = join(targetDir, "plugin-target.mjs");
		writeExecutableScript(realTarget, "process.exit(0);");
		const symlinkPlugin = join(binB, "petrus-linked");
		symlinkSync(realTarget, symlinkPlugin);

		// Broken symlink must be skipped
		symlinkSync(join(targetDir, "missing-target"), join(binB, "petrus-broken"));

		expect(nodeIsExecutableFile(dirPlugin)).toBe(false);
		expect(nodeIsExecutableFile(nonExec)).toBe(false);
		expect(nodeIsExecutableFile(symlinkPlugin)).toBe(true);
		expect(nodeIsExecutableFile(join(binB, "petrus-broken"))).toBe(false);
		expect(nodeListDir(join(root, "does-not-exist"))).toStrictEqual([]);

		const realBinB = realpathSync(binB);
		const realLinkedPlugin = join(realBinB, "petrus-linked");
		const discovery = createNodePluginDiscovery({
			pathEnv: `${binA}:${binB}:${binA}`,
			cwd: root,
			delimiter: ":",
		});
		expect(discoverExternalPlugins(discovery)).toStrictEqual([{ name: "linked", executablePath: realLinkedPlugin }]);
		expect(resolveExternalSubcommand("folder", discovery)).toBeUndefined();
		expect(resolveExternalSubcommand("plain", discovery)).toBeUndefined();
		expect(resolveExternalSubcommand("linked", discovery)).toBe(realLinkedPlugin);

		// POSIX symlink-before-`..` regression: `<root>/work/link -> <root>/real-parent/sub`,
		// plugin lives ONLY in `<root>/real-parent/bin/petrus-symtest` (NOT `<root>/work/bin`).
		const realSub = join(root, "real-parent", "sub");
		const realBin = join(root, "real-parent", "bin");
		const workDir = join(root, "work");
		mkdirSync(realSub, { recursive: true });
		mkdirSync(realBin, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		const symPlugin = join(realBin, "petrus-symtest");
		writeExecutableScript(symPlugin, "process.exit(0);");
		symlinkSync(realSub, join(workDir, "link"));
		const canonicalSymPlugin = join(realpathSync(realBin), "petrus-symtest");

		for (const pathSpec of ["link/../bin", "./link/../bin", `${workDir}/link/../bin`]) {
			// Pure dir anchoring preserves symlink-before-`..` without lexical collapse.
			expect(collectPluginSearchDirs(pathSpec, [], workDir, ":")).toStrictEqual([`${workDir}/link/../bin`]);
			// Node discovery canonicalizes via OS realpath so even #!/usr/bin/env node scripts run cleanly.
			const symDiscovery = createNodePluginDiscovery({ pathEnv: pathSpec, cwd: workDir, delimiter: ":" });
			const resolved = resolveExternalSubcommand("symtest", symDiscovery);
			expect(resolved).toBe(canonicalSymPlugin);
			expect(discoverExternalPlugins(symDiscovery)).toStrictEqual([
				{ name: "symtest", executablePath: canonicalSymPlugin },
			]);
			const ran = await spawnExternalCommand(resolved ?? "", [], { cwd: workDir });
			expect(ran).toStrictEqual({ exitCode: 0, stderr: "" });
		}

		const siblingDirs = deriveSiblingPluginDirs([
			undefined,
			"",
			"/app/node_modules/@petrus/host/bin/petrus.ts",
			"/repo/packages/host/bin/petrus.ts",
		]);
		expect(siblingDirs).toContain("/app/node_modules/.bin");
		expect(siblingDirs).toContain("/repo/packages/host/bin");
		expect(siblingDirs).toContain("/repo/node_modules/.bin");

		const searchDirs = collectPluginSearchDirs(`${binA}::./rel-bin:.///`, [binA, binB], root, ":");
		expect(searchDirs).toStrictEqual([binA, `${root}/rel-bin`, root, binB]);

		const nodeEnv = createNodeCliEnv(root, {
			pathEnv: binB,
			extraPluginDirs: [binA],
			openHost: openTestHost,
			openServer: openTestServer,
		});
		expect(nodeEnv.pluginDiscovery?.searchDirs).toContain(realBinB);
	});

	test("forwards SIGINT and SIGTERM via spawnExternalCommand, maps 128 + signalCode, and cleans up listeners", async () => {
		const dir = makeTempDir("petrus-dispatch-signals-");

		// 1. Default SIGTERM termination -> 128 + SIGTERM (143)
		const readyTerm = join(dir, "ready-term.txt");
		const termScript = join(dir, "petrus-wait-term");
		writeExecutableScript(
			termScript,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(readyTerm)}, "ready");
setTimeout(() => process.exit(99), 10_000);`,
		);
		const termSignals = createFakeSignalSource();
		const termPromise = spawnExternalCommand(termScript, [], { cwd: dir }, termSignals.source);
		onTestBeforeClose(async () => {
			termSignals.emit("SIGTERM");
			await termPromise;
		});
		await waitForFile(readyTerm);
		expect(termSignals.listenerCount("SIGINT")).toBe(1);
		expect(termSignals.listenerCount("SIGTERM")).toBe(1);
		termSignals.emit("SIGTERM");
		const termResult = await termPromise;
		expect(termResult).toStrictEqual({ exitCode: 128 + osConstants.signals.SIGTERM, stderr: "" });
		expect(termSignals.listenerCount("SIGINT")).toBe(0);
		expect(termSignals.listenerCount("SIGTERM")).toBe(0);

		// 2. Trapped SIGINT -> child records signal and exits cleanly with 0
		const readyInt = join(dir, "ready-int.txt");
		const caughtInt = join(dir, "caught-int.txt");
		const intScript = join(dir, "petrus-trap-int");
		writeExecutableScript(
			intScript,
			`import { writeFileSync } from "node:fs";
process.once("SIGINT", () => { writeFileSync(${JSON.stringify(caughtInt)}, "SIGINT"); process.exit(0); });
writeFileSync(${JSON.stringify(readyInt)}, "ready");
setTimeout(() => process.exit(99), 10_000);`,
		);
		const intSignals = createFakeSignalSource();
		const intPromise = spawnExternalCommand(intScript, [], { cwd: dir }, intSignals.source);
		onTestBeforeClose(async () => {
			intSignals.emit("SIGINT");
			await intPromise;
		});
		await waitForFile(readyInt);
		intSignals.emit("SIGINT");
		const intResult = await intPromise;
		expect(intResult).toStrictEqual({ exitCode: 0, stderr: "" });
		expect(readFileSync(caughtInt, "utf8")).toBe("SIGINT");
		expect(intSignals.listenerCount("SIGINT")).toBe(0);
		expect(intSignals.listenerCount("SIGTERM")).toBe(0);

		// 3. Spawn error -> exitCode 1, clear stderr, and listeners cleaned up
		const errSignals = createFakeSignalSource();
		const errResult = await spawnExternalCommand(join(dir, "does-not-exist"), [], { cwd: dir }, errSignals.source);
		expect(errResult.exitCode).toBe(1);
		expect(errResult.stderr).toContain("failed to execute");
		expect(errSignals.listenerCount("SIGINT")).toBe(0);
		expect(errSignals.listenerCount("SIGTERM")).toBe(0);

		expect(exitCodeForSignal("SIGINT")).toBe(128 + osConstants.signals.SIGINT);
		expect(exitCodeForSignal("SIGTERM")).toBe(128 + osConstants.signals.SIGTERM);
	});

	test("dispatches real petrus bin with exact stdout and consumer node_modules/.bin fallback", () => {
		const dir = makeTempDir("petrus-dispatch-proc-");
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });

		// Plugin emitting strict JSON-RPC bytes to stdout and custom exit code
		const jsonRpcPlugin = join(binDir, "petrus-rpcprobe");
		writeExecutableScript(
			jsonRpcPlugin,
			`const args = process.argv.slice(2);
process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { args } }) + "\\n");
process.exit(args.includes("--fail") ? 7 : 0);`,
		);

		const childEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };
		const okRun = spawnSync(process.execPath, [PETRUS_BIN, "rpcprobe", "--help", "--socket", "/tmp/s.sock"], {
			cwd: dir,
			env: childEnv,
			encoding: "utf8",
		});
		expect(okRun.status).toBe(0);
		expect(okRun.stderr).toBe("");
		expect(okRun.stdout).toBe('{"jsonrpc":"2.0","id":1,"result":{"args":["--help","--socket","/tmp/s.sock"]}}\n');

		const failRun = spawnSync(process.execPath, [PETRUS_BIN, "rpcprobe", "--fail"], {
			cwd: dir,
			env: childEnv,
			encoding: "utf8",
		});
		expect(failRun.status).toBe(7);
		expect(failRun.stderr).toBe("");
		expect(failRun.stdout).toBe('{"jsonrpc":"2.0","id":1,"result":{"args":["--fail"]}}\n');

		// Real consumer node_modules/.bin fallback when consumer bin dir is EXCLUDED from PATH
		const consumerNm = join(dir, "consumer", "node_modules");
		const consumerBin = join(consumerNm, ".bin");
		const consumerScope = join(consumerNm, "@petrus");
		mkdirSync(consumerBin, { recursive: true });
		mkdirSync(consumerScope, { recursive: true });
		symlinkSync(HOST_PKG_DIR, join(consumerScope, "host"));
		const consumerPetrus = join(consumerBin, "petrus");
		writeFileSync(
			consumerPetrus,
			`#!/bin/sh\nexec "${process.execPath}" "${join(consumerScope, "host", "bin", "petrus.ts")}" "$@"\n`,
			"utf8",
		);
		chmodSync(consumerPetrus, 0o755);
		writeExecutableScript(join(consumerBin, "petrus-fallback"), 'process.stdout.write("from-nm-bin\\n");');

		const minimalEnv = { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
		const fallbackRun = spawnSync(consumerPetrus, ["fallback"], {
			cwd: dir,
			env: minimalEnv,
			encoding: "utf8",
		});
		expect(fallbackRun.status).toBe(0);
		expect(fallbackRun.stderr).toBe("");
		expect(fallbackRun.stdout).toBe("from-nm-bin\n");
	}, 15_000);

	test("delivers direct and process-group SIGINT/SIGTERM exactly once to async-shutdown children", async () => {
		const dir = makeTempDir("petrus-dispatch-pgid-");
		const binDir = join(dir, "bin");
		mkdirSync(binDir, { recursive: true });
		// Both direct kill(parent.pid, sig) and process-group kill(-parent.pid, sig) must deliver
		// the signal to the child EXACTLY ONCE so process.once async shutdown exits 0.
		await Promise.all([
			runSingleDeliverySignalCheck(dir, binDir, "SIGTERM", "direct"),
			runSingleDeliverySignalCheck(dir, binDir, "SIGTERM", "group"),
			runSingleDeliverySignalCheck(dir, binDir, "SIGINT", "group"),
		]);
	}, 15_000);
});
