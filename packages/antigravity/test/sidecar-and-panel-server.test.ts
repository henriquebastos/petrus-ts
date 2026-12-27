import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, str, unknown } from "@earendil-works/pi-schema";
import type { CommandRunner, WorkflowManifest } from "@petrus/host";
import { createPetrusClient, nodeCommandRunner, openPetrusHost, parseWorkflowManifest } from "@petrus/host";
import { placeId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import {
	buildSafeShellBaseEnv,
	loadUiAssets,
	openAlertLog,
	openControlPanelServer,
	readAntigravityEnvironment,
	readNetFiles,
	startAntigravitySidecar,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	fakeCommandRunner,
	fakeLanguageServer,
	makeTempDir,
	parseWith,
	requireDefined,
} from "./helpers.ts";

const humanNet = `net gate

colour Item = "i1" | "i2"

place (pending): Item
place (published): Item
place (held): Item

(pending) -x-> [approve]
handler [approve]
  variant publish: -x-> (published)
  variant hold: -x-> (held)
`;

const envelope = obj({ ok: bool(), value: unknown() }, { open: true });
const errorEnvelope = obj({ ok: bool(), error: str() });

async function readUntilBlankLine(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	while (!buffer.includes("\n\n")) {
		const chunk = await reader.read();
		if (chunk.done) {
			break;
		}
		buffer += decoder.decode(chunk.value, { stream: true });
	}
	return buffer;
}

async function readFirstSseEvent(url: string): Promise<string> {
	const controller = new AbortController();
	const response = await fetch(url, { signal: controller.signal });
	expect(response.status).toBe(200);
	const reader = requireDefined(response.body?.getReader(), "response body reader");
	try {
		const buffer = await readUntilBlankLine(reader);
		const dataLine = requireDefined(
			buffer.split("\n").find((line) => line.startsWith("data: ")),
			"SSE data line",
		);
		return dataLine.slice("data: ".length);
	} finally {
		controller.abort();
		await reader.cancel().catch(() => undefined);
	}
}

function sendRawHostRequest(port: number, hostHeader: string): Promise<number> {
	return new Promise((resolveStatus, rejectStatus) => {
		const req = httpRequest(
			{ hostname: "127.0.0.1", port, path: "/api/inbox", headers: { host: hostHeader } },
			(res) => {
				res.resume();
				resolveStatus(res.statusCode ?? 0);
			},
		);
		req.on("error", rejectStatus);
		req.end();
	});
}

describe("startAntigravitySidecar, openControlPanelServer and loadUiAssets", () => {
	test("serves Control Panel assets, preload, API, SSE, RPC with sidecar token and IPC over SQLite", async () => {
		const dir = makeTempDir();
		const uiDir = join(dir, "ui");
		mkdirSync(join(uiDir, "assets"), { recursive: true });
		writeFileSync(join(uiDir, "index.html"), "<html><body>Panel</body></html>");
		writeFileSync(join(uiDir, "assets", "app.js"), "console.log(1);");
		writeFileSync(join(uiDir, "assets", "raw.bin"), "bin");

		const assets = loadUiAssets(uiDir);
		expect(requireDefined(assets.get("/index.html"), "index").type).toBe("text/html; charset=utf-8");
		expect(requireDefined(assets.get("/assets/app.js"), "js").type).toBe("text/javascript; charset=utf-8");
		expect(requireDefined(assets.get("/assets/raw.bin"), "bin").type).toBe("application/octet-stream");
		expect(loadUiAssets(join(dir, "missing")).size).toBe(0);

		const alertsPath = join(dir, "alerts.jsonl");
		await openAlertLog(alertsPath).append({
			at: 10,
			conversationId: "conv-1",
			operationIds: ["op-1"],
			reason: "stopped twice",
		});

		const clock = createTestClock(1_000);
		const sidecar = await startAntigravitySidecar({
			environment: readAntigravityEnvironment({
				ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
				ANTIGRAVITY_CSRF_TOKEN: "csrf-1234",
				ANTIGRAVITY_SIDECAR_UI_TOKEN: "ui-secret-token",
			}),
			sqlitePath: join(dir, "petrus.sqlite"),
			socketPath: join(dir, "petrus.sock"),
			alertsPath,
			port: 0,
			assets,
			preloadJs: "window.sidecar = {};",
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("sc"),
			fetch: fakeLanguageServer({ csrfToken: "csrf-1234" }).fetch,
			runCommand: fakeCommandRunner().run,
			shellRunner: { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) },
			model: "pro",
			onError: () => undefined,
		});

		try {
			// IPC client talks to the host over the Unix socket.
			const ipcClient = createPetrusClient({ socketPath: join(dir, "petrus.sock") });
			expect(await ipcClient.health()).toMatchObject({ ok: true });

			await sidecar.host.deploy({
				workflowId: "gate",
				pnetSource: humanNet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}?" } } },
			});
			const started = await sidecar.host.start({
				workflowId: "gate",
				initialTokens: { [placeId("pending")]: ["i1"] },
				metadata: { netFile: "/repo/gate.pnet" },
			});
			await sidecar.host.waitUntilQuiescent(BACKGROUND_CONTEXT);

			const base = sidecar.panel.url;
			const rootResponse = await fetch(base);
			expect(await rootResponse.text()).toBe("<html><body>Panel</body></html>");
			expect(rootResponse.headers.get("access-control-allow-origin")).toBe("*");
			expect((await fetch(base, { method: "HEAD" })).status).toBe(200);
			expect((await fetch(`${base}health`, { method: "HEAD" })).status).toBe(200);
			expect((await fetch(`${base}health`)).status).toBe(200);
			expect((await fetch(`${base}absent.js`, { method: "HEAD" })).status).toBe(404);
			const preflight = await fetch(`${base}api/rpc/decide`, { method: "OPTIONS" });
			expect(preflight.status).toBe(204);
			expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
			expect(await (await fetch(`${base}preload.js`)).text()).toBe("window.sidecar = {};");
			expect(await (await fetch(`${base}assets/app.js`)).text()).toBe("console.log(1);");
			expect((await fetch(`${base}absent.js`)).status).toBe(404);

			const inbox = parseWith(envelope, await (await fetch(`${base}api/inbox`)).json());
			expect(inbox.ok).toBe(true);
			const pendingOps = parseWith(
				obj({ pendingOps: arr(obj({ operationId: str() }, { open: true })) }, { open: true }),
				inbox.value,
			).pendingOps;
			expect(pendingOps).toHaveLength(1);
			const opId = requireDefined(pendingOps[0], "pending op").operationId;

			const instances = parseWith(envelope, await (await fetch(`${base}api/instances`)).json());
			const listed = parseWith(
				arr(obj({ instanceId: int(), metadata: obj({ netFile: str() }) }, { open: true })),
				instances.value,
			);
			expect(requireDefined(listed[0], "instance").metadata.netFile).toBe("/repo/gate.pnet");

			const detail = parseWith(
				envelope,
				await (await fetch(`${base}api/instances/${String(started.instanceId)}`)).json(),
			);
			expect(detail.ok).toBe(true);
			const alerts = parseWith(envelope, await (await fetch(`${base}api/alerts`)).json());
			expect(
				requireDefined(parseWith(arr(obj({ conversationId: str() }, { open: true })), alerts.value)[0], "alert")
					.conversationId,
			).toBe("conv-1");

			// SSE streams push snapshots immediately.
			const inboxEvent = await readFirstSseEvent(`${base}api/events/inbox`);
			expect(
				parseWith(obj({ pendingOps: arr(unknown()) }, { open: true }), JSON.parse(inboxEvent)).pendingOps,
			).toHaveLength(1);
			const liveEvent = await readFirstSseEvent(`${base}api/events/live/${String(started.instanceId)}`);
			expect(parseWith(obj({ type: str() }, { open: true }), JSON.parse(liveEvent)).type).toBe("recording");
			expect((await fetch(`${base}api/events/unknown`)).status).toBe(404);
			expect((await fetch(`${base}api/events/live/9999999999999999999999999`)).status).toBe(404);

			// Cursor-based poll endpoints serve inbox and live recordings without holding HTTP/1.1 connections open.
			const pollInboxFirst = parseWith(
				obj(
					{ version: int(), changed: bool(), inbox: obj({ pendingOps: arr(unknown()) }, { open: true }) },
					{ open: true },
				),
				parseWith(envelope, await (await fetch(`${base}api/poll/inbox`)).json()).value,
			);
			expect(pollInboxFirst.changed).toBe(true);
			expect(pollInboxFirst.inbox.pendingOps).toHaveLength(1);
			const pollInboxSame = parseWith(
				obj({ version: int(), changed: bool() }, { open: true }),
				parseWith(
					envelope,
					await (await fetch(`${base}api/poll/inbox?since=${String(pollInboxFirst.version)}`)).json(),
				).value,
			);
			expect(pollInboxSame.changed).toBe(false);

			const livePollUrl = `${base}api/poll/live/${String(started.instanceId)}`;
			const pollLiveFirst = parseWith(
				obj(
					{
						type: str(),
						instance: str(),
						recording: obj({ frames: arr(obj({ seq: int() }, { open: true })) }, { open: true }),
					},
					{ open: true },
				),
				parseWith(envelope, await (await fetch(livePollUrl)).json()).value,
			);
			expect(pollLiveFirst.type).toBe("recording");
			const liveCursorParams = new URLSearchParams({
				instance: pollLiveFirst.instance,
				from: String(pollLiveFirst.recording.frames.length),
				seq: String(pollLiveFirst.recording.frames.at(-1)?.seq),
			});
			expect(
				parseWith(envelope, await (await fetch(`${livePollUrl}?${liveCursorParams.toString()}`)).json()).value,
			).toBeNull();
			const stale = new URLSearchParams(liveCursorParams);
			stale.set("seq", "0");
			expect(
				parseWith(envelope, await (await fetch(`${livePollUrl}?${stale.toString()}`)).json()).value,
			).toMatchObject({ type: "recording" });
			await checkRevisionPaging(base, started.instanceId);
			expect((await fetch(`${base}api/poll/live/bad`)).status).toBe(500);

			// Non-GET requires the sidecar UI token; disallowed methods return 404.
			const unauth = await fetch(`${base}api/rpc/decide`, { method: "POST", body: "{}" });
			expect(unauth.status).toBe(401);
			const disallowed = await fetch(`${base}api/rpc/deploy?token=ui-secret-token`, { method: "POST", body: "{}" });
			expect(disallowed.status).toBe(404);
			const badJson = await fetch(`${base}api/rpc/decide`, {
				method: "POST",
				headers: { "x-sidecar-token": "ui-secret-token" },
				body: "{",
			});
			expect(badJson.status).toBe(400);

			// Valid decide with the header token settles the human op.
			const decided = await fetch(`${base}api/rpc/decide`, {
				method: "POST",
				headers: { "x-sidecar-token": "ui-secret-token", "content-type": "application/json" },
				body: JSON.stringify({
					instanceId: String(started.instanceId),
					operationId: opId,
					decision: { variant: "publish", note: "ship it" },
				}),
			});
			expect(decided.status).toBe(200);
			expect(parseWith(envelope, await decided.json()).ok).toBe(true);
			await sidecar.host.waitUntilQuiescent(BACKGROUND_CONTEXT);

			// Polling with the previous cursors now returns the updated inbox and incremental live frames.
			const pollInboxAfter = parseWith(
				obj(
					{ version: int(), changed: bool(), inbox: obj({ pendingOps: arr(unknown()) }, { open: true }) },
					{ open: true },
				),
				parseWith(
					envelope,
					await (await fetch(`${base}api/poll/inbox?since=${String(pollInboxFirst.version)}`)).json(),
				).value,
			);
			expect(pollInboxAfter.changed).toBe(true);
			expect(pollInboxAfter.inbox.pendingOps).toHaveLength(0);
			const pollLiveDelta = parseWith(
				obj({ type: str(), from: int(), frames: arr(unknown()) }, { open: true }),
				parseWith(envelope, await (await fetch(`${livePollUrl}?${liveCursorParams.toString()}`)).json()).value,
			);
			expect(pollLiveDelta.type).toBe("frames");
			expect(pollLiveDelta.from).toBe(pollLiveFirst.recording.frames.length);
			expect(pollLiveDelta.frames.length).toBeGreaterThan(0);

			// Unknown API path reports 500 cleanly.
			const badApi = await fetch(`${base}api/nope`);
			expect(badApi.status).toBe(500);
			expect(parseWith(errorEnvelope, await badApi.json()).ok).toBe(false);
		} finally {
			await sidecar.close();
		}
	});

	test("enforces loopback Host header standalone, renders fallback HTML when UI is unbuilt, and cleans up failed starts", async () => {
		const clock = createTestClock(1_000);
		const host = await openPetrusHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("sa") },
			BACKGROUND_CONTEXT,
		);
		const errors: unknown[] = [];
		const panel = await openControlPanelServer({
			host,
			port: 0,
			token: undefined,
			assets: new Map(),
			preloadJs: undefined,
			alerts: () => Promise.resolve([]),
			checkHost: true,
			onError: (error) => errors.push(error),
		});
		try {
			expect(await sendRawHostRequest(panel.port, "evil.example:80")).toBe(403);
			expect(await (await fetch(panel.url)).text()).toContain("Petrus Control Panel is not built");
			expect(await (await fetch(`${panel.url}preload.js`)).text()).toBe("");
			const oversized = await fetch(`${panel.url}api/rpc/archive`, {
				method: "POST",
				body: "x".repeat(1024 * 1024 + 5),
			});
			expect(oversized.status).toBe(400);
		} finally {
			await panel.close();
			await host.close();
		}

		// When opening the Control Panel fails (port already bound), startAntigravitySidecar closes host and IPC.
		const blocker = await openControlPanelServer({
			host: await openPetrusHost(
				{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("b") },
				BACKGROUND_CONTEXT,
			),
			port: 0,
			token: undefined,
			assets: new Map(),
			preloadJs: undefined,
			alerts: () => Promise.resolve([]),
			checkHost: false,
		});
		const dir = makeTempDir();
		let closed = false;
		try {
			await expect(
				startAntigravitySidecar({
					environment: readAntigravityEnvironment({}),
					sqlitePath: join(dir, "db.sqlite"),
					socketPath: join(dir, "s.sock"),
					alertsPath: join(dir, "alerts.jsonl"),
					port: blocker.port,
					assets: new Map(),
					preloadJs: undefined,
					clock,
					setTimer: clock.setTimer,
					nonce: createNonceSource("c"),
					fetch: fakeLanguageServer().fetch,
					runCommand: fakeCommandRunner().run,
					openHost: async (opts) => {
						const { sqlitePath: _unused, ...rest } = opts;
						const inner = await openPetrusHost({ ...rest, storage: new MemoryStorage() });
						return {
							...inner,
							close: async () => {
								closed = true;
								await inner.close();
							},
						};
					},
				}),
			).rejects.toThrow();
			expect(closed).toBe(true);
		} finally {
			await blocker.close();
		}
	});

	test("deploys and runs examples/pr-readiness/workflow.toml end-to-end on startAntigravitySidecar", async () => {
		const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
		const manifestPath = join(repoRoot, "examples", "pr-readiness", "workflow.toml");
		const loaded = loadPrReadinessManifest(manifestPath);
		const dir = makeTempDir();
		const gitDir = initTempGitRepo(join(dir, "repo"));
		const reportPath = join(dir, "readiness-report.md");

		const agentCalls: { readonly args: readonly string[] }[] = [];
		const runCommand: CommandRunner = (command, args, opts) => {
			if (command === "agentapi") {
				agentCalls.push({ args });
				return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ conversationId: "ag-pr-1" }), stderr: "" });
			}
			return nodeCommandRunner(command, args, opts);
		};

		// Verify default sidecar shell env forwards non-secret PETRUS_* runtime vars + PETRUS_DB_PATH and strips secrets.
		const safeEnv = buildSafeShellBaseEnv("/tmp/petrus.sqlite", {
			PATH: "/usr/bin",
			PETRUS_CI_CMD: "pnpm test",
			PETRUS_REPO_PATH: "/repo",
			PETRUS_REPORT_PATH: "/tmp/report.md",
			ANTIGRAVITY_CSRF_TOKEN: "secret-csrf",
			ANTIGRAVITY_SIDECAR_UI_TOKEN: "secret-ui",
		});
		expect(safeEnv).toStrictEqual({
			PATH: "/usr/bin",
			PETRUS_CI_CMD: "pnpm test",
			PETRUS_REPO_PATH: "/repo",
			PETRUS_REPORT_PATH: "/tmp/report.md",
			PETRUS_DB_PATH: "/tmp/petrus.sqlite",
		});

		const clock = createTestClock(2_000);
		// Uses the DEFAULT sidecar shellRunner (no custom shellRunner injected!) to verify 1a1 end-to-end.
		const sidecar = await startAntigravitySidecar({
			environment: readAntigravityEnvironment({ ANTIGRAVITY_PROJECT_ID: "proj-e2e" }),
			sqlitePath: join(dir, "sidecar.sqlite"),
			socketPath: join(dir, "sidecar.sock"),
			alertsPath: join(dir, "alerts.jsonl"),
			port: 0,
			assets: new Map(),
			preloadJs: undefined,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("pr"),
			fetch: fakeLanguageServer().fetch,
			runCommand,
			shellCwd: repoRoot,
			shellEnv: {
				PATH: process.env.PATH,
				PETRUS_CI_CMD: `${process.execPath} -e process.exit(0)`,
				PETRUS_REPO_PATH: gitDir,
				PETRUS_REPORT_PATH: reportPath,
				ANTIGRAVITY_CSRF_TOKEN: "must-not-leak",
			},
		});
		try {
			const ingress = overrideGitIngressRepo(loaded.manifest.ingress ?? [], gitDir);
			await sidecar.host.deploy({
				workflowId: loaded.manifest.workflowId,
				pnetSource: loaded.net.pnetSource,
				...(loaded.net.subFiles !== undefined ? { subFiles: loaded.net.subFiles } : {}),
				bindings: loaded.manifest.bindings,
				ingress,
			});
			const started = await sidecar.host.start({ workflowId: loaded.manifest.workflowId });
			const reviewOp1 = await waitForPendingOp(sidecar.host, "review.review");
			await expect.poll(() => agentCalls[0]?.args).toContain("--profile=pr-reviewer");

			// 1b2: while commit 1 is under review, real Git commits 2 and 3 arrive via git.local -> commit 2 is skipped;
			// after settling commit 1 with a finding, commit 3's review prompt carries commit 1's finding,
			// real ci.run_ci produces ci.ci_green for commit 3, and publish-cli records commit 3's SHA in petrus-op!
			commitTempGitFile(gitDir, "README.md", "commit 2\n", "commit 2");
			clock.advance(1_000);
			await waitForMarkingValue(sidecar.host, started.instanceId, "review.current", 2);

			const sha3 = commitTempGitFile(gitDir, "README.md", "commit 3\n", "commit 3");
			clock.advance(1_000);
			await waitForMarkingValue(sidecar.host, started.instanceId, "review.current", 3);

			await sidecar.host.settle({
				instanceId: started.instanceId,
				operationId: reviewOp1.operationId,
				result: { variant: "reviewed", summary: "FINDING-A: null check missing in parser.ts" },
			});
			const reviewOp3 = await waitForNextPendingOp(sidecar.host, "review.review", reviewOp1.operationId);
			await expect.poll(() => agentCalls[1]).toBeDefined();
			const secondPrompt = requireDefined(agentCalls[1], "second agent dispatch").args.at(-1) ?? "";
			expect(secondPrompt).toContain("FINDING-A: null check missing in parser.ts");
			expect(secondPrompt).toContain("Prior settled results for review.review:");

			await sidecar.host.settle({
				instanceId: started.instanceId,
				operationId: reviewOp3.operationId,
				result: { variant: "reviewed", summary: "LGTM on commit 3" },
			});
			// Real ci.run_ci (via default shellRunner -> ci-cli.ts reading sha3 from SQLite PETRUS_DB_PATH)
			// produces ci.ci_green = [3] without any manual token injection!
			const approveOp = await waitForPendingOp(sidecar.host, "gate.approve_action");
			const decided = await fetch(`${sidecar.panel.url}api/rpc/decide`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					instanceId: String(started.instanceId),
					operationId: approveOp.operationId,
					decision: { variant: "publish", note: "ship" },
				}),
			});
			expect(decided.status).toBe(200);
			await waitForFile(reportPath);
			const report = readFileSync(reportPath, "utf8");
			expect(report).toMatch(new RegExp(`<!-- petrus-op=${String(started.instanceId)}:[^:>]+:${sha3} -->`));
			expect(report).toContain(`Commit: \`${sha3}\``);
		} finally {
			await sidecar.close();
		}
	}, 20_000);
});

function loadPrReadinessManifest(manifestPath: string): {
	readonly manifest: WorkflowManifest;
	readonly net: ReturnType<typeof readNetFiles>;
} {
	const parsed = parseWorkflowManifest(readFileSync(manifestPath, "utf8"), "toml");
	if (!parsed.ok) {
		throw new Error(parsed.error);
	}
	const netPath = resolve(dirname(manifestPath), requireDefined(parsed.value.net, "manifest net"));
	const net = readNetFiles(netPath, (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
	return { manifest: parsed.value, net };
}

function initTempGitRepo(repoDir: string): string {
	mkdirSync(repoDir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: repoDir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
	writeFileSync(join(repoDir, "README.md"), "hello\n");
	execFileSync("git", ["add", "."], { cwd: repoDir });
	execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
	return repoDir;
}

function commitTempGitFile(repoDir: string, relPath: string, content: string, message: string): string {
	writeFileSync(join(repoDir, relPath), content, "utf8");
	execFileSync("git", ["add", relPath], { cwd: repoDir });
	execFileSync("git", ["commit", "-q", "-m", message], { cwd: repoDir });
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
}

function overrideGitIngressRepo(
	ingress: NonNullable<WorkflowManifest["ingress"]>,
	repoPath: string,
): NonNullable<WorkflowManifest["ingress"]> {
	return ingress.map((entry) =>
		entry.kind === "git.local"
			? { ...entry, config: { ...entry.config, repoPath, emitInitial: true, pollIntervalMs: 1_000 } }
			: entry,
	);
}

async function waitForMarkingValue(
	host: Awaited<ReturnType<typeof startAntigravitySidecar>>["host"],
	instanceId: Awaited<ReturnType<Awaited<ReturnType<typeof startAntigravitySidecar>>["host"]["start"]>>["instanceId"],
	place: string,
	expected: number,
): Promise<void> {
	const key = placeId(place);
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const snap = await host.snapshot(instanceId);
		const tokens = snap?.state.marking[key];
		if (Array.isArray(tokens) && tokens.includes(expected)) {
			return;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error(`timed out waiting for ${place} to contain ${String(expected)}`);
}

async function waitForPendingOp(
	host: Awaited<ReturnType<typeof startAntigravitySidecar>>["host"],
	transition: string,
): Promise<{ readonly operationId: string }> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		const found = (await host.inbox()).pendingOps.find((op) => op.transition === transition);
		if (found !== undefined) {
			return found;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error(`timed out waiting for pending operation on ${transition}`);
}

async function waitForNextPendingOp(
	host: Awaited<ReturnType<typeof startAntigravitySidecar>>["host"],
	transition: string,
	previousOpId: string,
): Promise<{ readonly operationId: string }> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		const found = (await host.inbox()).pendingOps.find(
			(op) => op.transition === transition && op.operationId !== previousOpId,
		);
		if (found !== undefined) {
			return found;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error(`timed out waiting for next pending operation on ${transition}`);
}

async function waitForFile(path: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		if (existsSync(path)) {
			return;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error(`timed out waiting for file ${path}`);
}

async function checkRevisionPaging(base: string, instanceId: number): Promise<void> {
	async function call(method: string, args: Record<string, number>): Promise<unknown> {
		const response = await fetch(`${base}api/rpc/${method}`, {
			method: "POST",
			headers: { "x-sidecar-token": "ui-secret-token" },
			body: JSON.stringify({ instanceId: String(instanceId), ...args }),
		});
		expect(response.status).toBe(200);
		return parseWith(envelope, await response.json()).value;
	}
	const page = parseWith(
		obj({ entries: arr(obj({ seq: int() }, { open: true })), nextAfterSeq: int() }),
		await call("listRevisions", { limit: 1 }),
	);
	expect(page.entries).toHaveLength(1);
	const next = await call("listRevisions", { afterSeq: page.nextAfterSeq, limit: 1 });
	expect(next).not.toMatchObject({ entries: page.entries });
	expect(await call("readFrame", { seq: page.nextAfterSeq })).toMatchObject({
		seq: page.nextAfterSeq,
		kind: "initial",
	});
	expect(await call("readRevision", { seq: page.nextAfterSeq })).toMatchObject({
		seq: page.nextAfterSeq,
		snapshot: { initialized: true },
	});
}
