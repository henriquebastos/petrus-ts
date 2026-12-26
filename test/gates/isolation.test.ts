import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import { parseJson } from "../../scripts/json.ts";
import { childEnv, repoRoot } from "./tools.ts";

const runnerPath = join(repoRoot, "scripts", "run-isolated.sh");

type RunOutput = {
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
};

function runIsolated(
	args: readonly string[],
	extraEnv: Readonly<Record<string, string | undefined>> = {},
	cwd: string = repoRoot,
): Promise<RunOutput> {
	return new Promise((resolve) => {
		const baseEntries = Object.entries(process.env).filter(([key]) => !Object.hasOwn(extraEnv, key));
		const added = Object.entries(extraEnv).filter((entry): entry is [string, string] => entry[1] !== undefined);
		const env = Object.fromEntries([...baseEntries, ...added]);
		execFile(runnerPath, [...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : null;
			const signal = error !== null && typeof error.signal === "string" ? error.signal : null;
			resolve({ exitCode, signal, stdout, stderr });
		});
	});
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForPidGone(pid: number, timeoutMs = 2_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (isPidAlive(pid)) {
		if (Date.now() > deadline) {
			return false;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	return true;
}

function killBestEffort(pid: number | undefined): void {
	if (pid === undefined || pid <= 0) {
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Process already exited.
	}
}

function waitRunnerExit(runner: ChildProcess, timeoutMs = 8_000): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const onExit = (code: number | null): void => {
			clearTimeout(timer);
			resolve(code);
		};
		const timer = setTimeout(() => {
			runner.off("exit", onExit);
			reject(new Error(`run-isolated.sh timed out waiting to exit after ${String(timeoutMs)}ms`));
		}, timeoutMs);
		runner.once("exit", onExit);
	});
}

async function waitForFileContent(filePath: string, timeoutMs = 5_000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(filePath)) {
			const text = readFileSync(filePath, "utf8").trim();
			if (text !== "") {
				return text;
			}
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	throw new Error(`timed out waiting for ${filePath}`);
}

type SignalCaseResult = {
	readonly exitCode: number | null;
	readonly childGone: boolean;
	readonly grandchildGone: boolean;
	readonly isoRootRemovedByRunner: boolean;
};

async function runSignalTerminationCase(
	signals: readonly ("SIGINT" | "SIGTERM")[],
	ignoreTermInChild: boolean,
): Promise<SignalCaseResult> {
	const markerDir = mkdtempSync(join(tmpdir(), "petrus-iso-sig-"));
	const readyPath = join(markerDir, "ready.json");
	const childScript = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
if (${JSON.stringify(ignoreTermInChild)}) {
  process.on("SIGTERM", () => {});
}
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
const payload = {
  childPid: process.pid,
  grandchildPid: grand.pid,
  isoRoot: dirname(process.env.HOME),
};
writeFileSync(${JSON.stringify(readyPath)}, JSON.stringify(payload), "utf8");
setInterval(() => {}, 60000);
`;
	let runner: ChildProcess | undefined;
	let info: { readonly childPid: number; readonly grandchildPid: number; readonly isoRoot: string } | undefined;
	try {
		runner = spawn(runnerPath, [process.execPath, "--input-type=module", "-e", childScript], {
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exitPromise = waitRunnerExit(runner);
		const readyText = await waitForFileContent(readyPath);
		info = parseJson(readyText, obj({ childPid: num(), grandchildPid: num(), isoRoot: str() }));
		expect(isPidAlive(info.childPid)).toBe(true);
		expect(isPidAlive(info.grandchildPid)).toBe(true);
		expect(existsSync(info.isoRoot)).toBe(true);

		for (const sig of signals) {
			runner.kill(sig);
			await new Promise((resolve) => {
				setTimeout(resolve, 60);
			});
		}
		const exitCode = await exitPromise;
		const childGone = await waitForPidGone(info.childPid);
		const grandchildGone = await waitForPidGone(info.grandchildPid);
		const isoRootRemovedByRunner = !existsSync(info.isoRoot);
		return { exitCode, childGone, grandchildGone, isoRootRemovedByRunner };
	} finally {
		await cleanupSignalCase(runner, info, markerDir);
	}
}

async function cleanupSignalCase(
	runner: ChildProcess | undefined,
	info: { readonly childPid: number; readonly grandchildPid: number; readonly isoRoot: string } | undefined,
	markerDir: string,
): Promise<void> {
	await stopRunnerGracefully(runner);
	cleanupIsolatedChildInfo(info);
	rmSync(markerDir, { recursive: true, force: true });
}

async function stopRunnerGracefully(runner: ChildProcess | undefined): Promise<void> {
	if (runner?.exitCode !== null || runner.signalCode !== null) {
		return;
	}
	runner.kill("SIGTERM");
	try {
		await waitRunnerExit(runner, 2_500);
	} catch {
		runner.kill("SIGKILL");
	}
}

function cleanupIsolatedChildInfo(
	info: { readonly childPid: number; readonly grandchildPid: number; readonly isoRoot: string } | undefined,
): void {
	if (info === undefined) {
		return;
	}
	killBestEffort(info.grandchildPid);
	killBestEffort(info.childPid);
	if (/^\/tmp\/p-[A-Za-z0-9]{6}$/.test(info.isoRoot)) {
		rmSync(info.isoRoot, { recursive: true, force: true });
	}
}

describe("scripts/run-isolated.sh and childEnv isolation", () => {
	test("strips secrets, GIT_*, and NODE_OPTIONS, forwards only set allowlisted vars, and cleans up /tmp/p-XXXXXX", async () => {
		const probe = `
import { dirname } from "node:path";
process.stdout.write(JSON.stringify({
  env: process.env,
  isoRoot: dirname(process.env.HOME),
}));
`;
		const run = await runIsolated([process.execPath, "--input-type=module", "-e", probe], {
			AWS_SECRET_ACCESS_KEY: "secret-aws",
			ANTHROPIC_API_KEY: "secret-anthropic",
			GITHUB_TOKEN: "secret-gh",
			GIT_DIR: "/nonexistent/git-dir",
			GIT_AUTHOR_NAME: "host-author",
			NODE_OPTIONS: "--max-old-space-size=9999",
			CI: "true",
			FALLOW_AUDIT_BASE: "deadbeef",
			PI_DURABLE_DOCUMENT_RETENTION_MS: "0",
			PETRUS_COVERAGE_FILE: "/tmp/cov.json",
			NODE_COMPILE_CACHE: undefined,
			PNPM_HOME: "/tmp/pnpm-home",
			npm_config_store_dir: "/tmp/pnpm-store",
		});
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.stderr).toBe("");
		const parsed = parseJson(
			run.stdout,
			obj(
				{
					isoRoot: str(),
					env: obj(
						{
							HOME: str(),
							TMPDIR: str(),
							XDG_CONFIG_HOME: str(),
							XDG_DATA_HOME: str(),
							XDG_STATE_HOME: str(),
							XDG_CACHE_HOME: str(),
							TZ: str(),
							LANG: str(),
							LC_ALL: str(),
							GIT_CONFIG_NOSYSTEM: str(),
							GIT_CONFIG_GLOBAL: str(),
							npm_config_userconfig: str(),
							PATH: str(),
							CI: opt(str()),
							FALLOW_AUDIT_BASE: opt(str()),
							PI_DURABLE_DOCUMENT_RETENTION_MS: opt(str()),
							PETRUS_COVERAGE_FILE: opt(str()),
							NODE_COMPILE_CACHE: opt(str()),
							PNPM_HOME: opt(str()),
							npm_config_store_dir: opt(str()),
						},
						{ open: true },
					),
				},
				{ open: true },
			),
		);
		expect(parsed.isoRoot).toMatch(/^\/tmp\/p-[A-Za-z0-9]{6}$/);
		expect(existsSync(parsed.isoRoot)).toBe(false);
		expect(parsed.env.HOME).toBe(`${parsed.isoRoot}/h`);
		expect(parsed.env.TMPDIR).toBe(`${parsed.isoRoot}/t`);
		expect(parsed.env.XDG_CONFIG_HOME).toBe(`${parsed.isoRoot}/c`);
		expect(parsed.env.XDG_DATA_HOME).toBe(`${parsed.isoRoot}/d`);
		expect(parsed.env.XDG_STATE_HOME).toBe(`${parsed.isoRoot}/s`);
		expect(parsed.env.XDG_CACHE_HOME).toBe(`${parsed.isoRoot}/k`);
		expect(parsed.env.TZ).toBe("UTC");
		expect(parsed.env.LANG).toBe("C");
		expect(parsed.env.LC_ALL).toBe("C");
		expect(parsed.env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(parsed.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(parsed.env.npm_config_userconfig).toBe("/dev/null");
		expect(parsed.env.PATH).toBe(process.env.PATH);
		expect(parsed.env.CI).toBe("true");
		expect(parsed.env.FALLOW_AUDIT_BASE).toBe("deadbeef");
		expect(parsed.env.PI_DURABLE_DOCUMENT_RETENTION_MS).toBe("0");
		expect(parsed.env.PETRUS_COVERAGE_FILE).toBe("/tmp/cov.json");
		expect(Object.hasOwn(parsed.env, "NODE_COMPILE_CACHE")).toBe(false);
		expect(parsed.env.PNPM_HOME).toBe("/tmp/pnpm-home");
		expect(parsed.env.npm_config_store_dir).toBe("/tmp/pnpm-store");

		// Also verify NODE_COMPILE_CACHE is forwarded verbatim when set.
		const cacheRun = await runIsolated(
			[process.execPath, "-e", "process.stdout.write(process.env.NODE_COMPILE_CACHE ?? '')"],
			{
				NODE_COMPILE_CACHE: "/tmp/petrus-compile-cache-probe",
			},
		);
		expect(cacheRun.exitCode, cacheRun.stderr).toBe(0);
		expect(cacheRun.stdout).toBe("/tmp/petrus-compile-cache-probe");
		for (const stripped of [
			"AWS_SECRET_ACCESS_KEY",
			"ANTHROPIC_API_KEY",
			"GITHUB_TOKEN",
			"GIT_DIR",
			"GIT_AUTHOR_NAME",
			"NODE_OPTIONS",
		]) {
			expect(Object.hasOwn(parsed.env, stripped), stripped).toBe(false);
		}
	});

	test("isolates grandchild git config from host GIT_CONFIG_GLOBAL and childEnv restores git isolation vars", async () => {
		const fakeGlobalDir = mkdtempSync(join(tmpdir(), "petrus-git-host-"));
		const fakeGlobalConfig = join(fakeGlobalDir, "gitconfig");
		const workDir = join(fakeGlobalDir, "work");
		mkdirSync(workDir, { recursive: true });
		writeFileSync(fakeGlobalConfig, "[user]\n\tname = leaked-host-user\n", "utf8");
		try {
			const run = await runIsolated(
				["git", "config", "--get", "user.name"],
				{ GIT_CONFIG_GLOBAL: fakeGlobalConfig },
				workDir,
			);
			expect(run.exitCode).toBe(1);
			expect(run.stdout.trim()).toBe("");
			expect(run.stderr.trim()).toBe("");

			const env = childEnv(workDir);
			expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
			expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		} finally {
			rmSync(fakeGlobalDir, { recursive: true, force: true });
		}
	});

	test("supports a live Unix domain socket inside isolated TMPDIR and deletes the socket dir on exit", async () => {
		const socketProbe = `
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
const sockPath = join(process.env.TMPDIR, "petrus-daemon.sock");
if (sockPath.length >= 100) {
  throw new Error("socket path too long: " + sockPath);
}
const server = createServer((conn) => {
  conn.end("pong");
});
await new Promise((resolve) => server.listen(sockPath, resolve));
const reply = await new Promise((resolve, reject) => {
  const client = createConnection(sockPath);
  let data = "";
  client.setEncoding("utf8");
  client.on("data", (chunk) => { data += chunk; });
  client.on("end", () => resolve(data));
  client.on("error", reject);
});
await new Promise((resolve) => server.close(resolve));
process.stdout.write(JSON.stringify({ reply, sockPath, isoRoot: dirname(process.env.TMPDIR) }));
`;
		const run = await runIsolated([process.execPath, "--input-type=module", "-e", socketProbe]);
		expect(run.exitCode, run.stderr).toBe(0);
		const parsed = parseJson(run.stdout, obj({ reply: str(), sockPath: str(), isoRoot: str() }));
		expect(parsed.reply).toBe("pong");
		expect(parsed.sockPath.length).toBeLessThan(100);
		expect(existsSync(parsed.isoRoot)).toBe(false);
	});

	test("propagates non-zero exit codes, emits no job-control noise, and rejects empty invocation", async () => {
		const ok = await runIsolated([process.execPath, "-e", "process.exit(0)"]);
		expect(ok.exitCode).toBe(0);
		expect(ok.stdout).toBe("");
		expect(ok.stderr).toBe("");

		const failed = await runIsolated([process.execPath, "-e", "process.exit(42)"]);
		expect(failed.exitCode).toBe(42);
		expect(failed.stderr).toBe("");

		const usage = await runIsolated([]);
		expect(usage.exitCode).toBe(2);
		expect(usage.stderr).toContain("usage:");
	});

	test("terminates wrapped process group (including active grandchild, TERM-ignoring child, and repeated signals) and cleans up on INT and TERM", async () => {
		const intCase = await runSignalTerminationCase(["SIGINT"], false);
		expect(intCase.exitCode).toBe(130);
		expect(intCase.childGone).toBe(true);
		expect(intCase.grandchildGone).toBe(true);
		expect(intCase.isoRootRemovedByRunner).toBe(true);

		const termIgnoreCase = await runSignalTerminationCase(["SIGTERM"], true);
		expect(termIgnoreCase.exitCode).toBe(143);
		expect(termIgnoreCase.childGone).toBe(true);
		expect(termIgnoreCase.grandchildGone).toBe(true);
		expect(termIgnoreCase.isoRootRemovedByRunner).toBe(true);

		const repeatedSignalsCase = await runSignalTerminationCase(["SIGINT", "SIGTERM"], true);
		expect(repeatedSignalsCase.exitCode).toBe(130);
		expect(repeatedSignalsCase.childGone).toBe(true);
		expect(repeatedSignalsCase.grandchildGone).toBe(true);
		expect(repeatedSignalsCase.isoRootRemovedByRunner).toBe(true);
	});
});
