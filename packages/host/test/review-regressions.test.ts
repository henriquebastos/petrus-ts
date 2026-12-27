import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { operationId } from "@petrus/drivers";
import type { LiveMessage } from "@petrus/net-view-model";
import { applyLive } from "@petrus/net-view-model";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import { runBin } from "../bin/petrus.ts";
import type { CliEnv, CommandRunner, IngressEmit, ScopedDeliveryResult, WatchDirectory } from "../src/index.ts";
import {
	advanceLiveBaseline,
	canonicalizeSqlitePath,
	createAntigravityCliAgentPort,
	createCmdAgentPort,
	createNodeShellRunner,
	createPiAgentPort,
	defaultHostPaths,
	fsWatchIngress,
	hostLockNameForPath,
	openHostStorage,
	PiAgentBindingsDoc,
	piSubmissionRequestId,
	runCli,
	signWebhookPayload,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	openTestHost,
	openTestServer,
	parseWith,
	registerTestChild,
} from "./helpers.ts";
import { SIGKILL_LOCK_HOLDER_PATH } from "./sigkill-lock-holder.ts";

const delayPnet = `
net delay_flow
colour Item = "d-1"
place (in_q): Item
place (done): Item
(in_q) -x-> [wait_a_bit]
handler [wait_a_bit]
  variant done: -x-> (done)
`;

const shellPnet = `
net shell_flow
colour Item = "s-1"
place (in_q): Item
place (done): Item
place (failed): Item
(in_q) -x-> [run_cmd]
handler [run_cmd]
  variant ok: -x-> (done)
  variant fail: -x-> (failed)
`;

const commitsPnet = `
net commits_flow
colour Seq = 1 | 2 | 3
colour Sha = "sha-1" | "sha-2"
colour Base = "" | "sha-1"
colour Commit = { seq: Seq, sha: Sha, base: Base }
place (Commits): Commit
handler [git_commit]
  variant ok(c: Commit): -c-> (Commits)
`;

const webhookPnet = `
net webhook_flow
colour Status = "ok"
colour Event = { status: Status }
place (Events): Event
handler [webhook_in]
  variant ok(e: Event): -e-> (Events)
`;

const batchFileTokenSchema = obj({ file: opt(str()), seq: int() });

function extractFileToken(event: Parameters<IngressEmit>[0]): string {
	const raw = event.events[0]?.result?.value ?? {};
	return parseWith(batchFileTokenSchema, raw).file ?? "";
}

function fakeCommitted(_deliveryKey: string): ScopedDeliveryResult {
	return { kind: "applied", at: 0, firingIds: [] };
}

async function flushMicrotasks(turns = 8): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

async function waitForCondition(check: () => Promise<boolean>, maxTicks = 100): Promise<void> {
	for (let i = 0; i < maxTicks; i += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((r) => {
			setTimeout(r, 5);
		});
	}
}

describe("Stage 3 review regressions (Section 1 & Section 2)", () => {
	test("1a: unanswered Pi submission without an err variant never authorizes publish", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(10_000);
		// No provider configured on models -> Pi submission settles unanswered!
		const piPort = createPiAgentPort();
		const host = await openTestHost(
			{
				storage,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("1a"),
				agentPort: piPort,
				extraExtensions: [piPort.extension],
			},
			ctx,
		);
		piPort.attach(host.harness);
		try {
			await host.deploy({
				workflowId: "gate-agent",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "agent", config: { prompt: "Approve {{x}}?" } } },
			});
			const inst = await host.start({
				workflowId: "gate-agent",
				initialTokens: { [placeId("pending")]: ["ord-1"] },
			});
			await host.waitUntilQuiescent(ctx);

			const snap = await host.snapshot(inst.instanceId);
			expect(snap?.state.marking[placeId("published")]).toBeUndefined();
			expect(snap?.state.marking[placeId("held")]).toBeUndefined();
			expect(snap?.pendingOps).toHaveLength(1);
		} finally {
			await host.close();
		}
	});

	test("1b: durable sleep deadlines wake automatically via wake.at timer without manual resume()", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("1b") },
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "delayed",
				pnetSource: delayPnet,
				bindings: { wait_a_bit: { driver: "delay", config: { delayMs: 5_000, variant: "done" } } },
			});
			const inst = await host.start({ workflowId: "delayed", initialTokens: { [placeId("in_q")]: ["d-1"] } });
			await host.waitUntilQuiescent(ctx);

			const mid = await host.snapshot(inst.instanceId);
			expect(mid?.state.marking[placeId("done")] ?? []).toStrictEqual([]);

			// Advancing clock fires wake.at timer and resumes the sleeping delay task automatically!
			clock.advance(5_000);
			await host.waitUntilQuiescent(ctx);
			const end = await host.snapshot(inst.instanceId);
			expect(end?.state.marking[placeId("done")]).toStrictEqual(["d-1"]);
		} finally {
			await host.close();
		}
	});

	test("1c & 1d: unsubmitted Pi binding retries cleanly without duplicate conversations and shared conversations isolate requestIds", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(30_000);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const step = (): ReturnType<typeof fauxAssistantMessage> => {
			faux.appendResponses([step]);
			return fauxAssistantMessage(JSON.stringify({ variant: "publish", value: null, summary: "approved" }));
		};
		faux.setResponses([step]);

		const piPort = createPiAgentPort({ defaultAgent: { model: { provider: model.provider, modelId: model.id } } });
		const host = await openTestHost(
			{
				storage,
				models,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("1cd"),
				agentPort: piPort,
				extraExtensions: [piPort.extension],
			},
			ctx,
		);
		piPort.attach(host.harness);
		try {
			// 1c: Simulate a crash right after ensurePiBinding committed (submissionId: null):
			// findByOperationId returns undefined, and retrying spawn reuses the exact same conversationId.
			const ac = new AbortController();
			const crashReq = {
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-crash"),
				transition: transitionId("approve"),
				binding: {},
				prompt: "Retry test",
				allowedVariants: ["publish", "hold"],
			};
			const firstHandle = await piPort.spawn(crashReq, ac.signal);
			await host.harness.commit(async (tx) => {
				const doc = await tx.doc(PiAgentBindingsDoc, ROOT_CONVERSATION_ID);
				const key = `${String(ROOT_CONVERSATION_ID)}::op-crash`;
				const cur = doc.bindings[key];
				if (cur !== undefined) {
					doc.bindings[key] = { ...cur, submissionId: null };
				}
			}, ctx);
			expect(
				await piPort.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-crash"), ac.signal),
			).toBeUndefined();
			const retriedHandle = await piPort.spawn(crashReq, ac.signal);
			expect(retriedHandle.conversationId).toBe(firstHandle.conversationId);
			expect(await piPort.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-crash"), ac.signal)).toStrictEqual(
				firstHandle,
			);

			// 1d: Two distinct instances sending the SAME operationId to one shared Pi conversation get distinct requestIds!
			const sharedConv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			await sharedConv.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
			await host.deploy({
				workflowId: "shared-gate",
				pnetSource: humanGatePnet,
				bindings: {
					approve: {
						driver: "agent",
						config: { prompt: "Approve {{x}}", conversationId: String(sharedConv.id) },
					},
				},
			});
			const i1 = await host.start({ workflowId: "shared-gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
			const i2 = await host.start({ workflowId: "shared-gate", initialTokens: { [placeId("pending")]: ["ord-2"] } });
			expect(piSubmissionRequestId(i1.instanceId, "approve/1")).not.toBe(
				piSubmissionRequestId(i2.instanceId, "approve/1"),
			);
			await host.waitUntilQuiescent(ctx);

			expect((await host.snapshot(i1.instanceId))?.state.marking[placeId("published")]).toStrictEqual(["ord-1"]);
			expect((await host.snapshot(i2.instanceId))?.state.marking[placeId("published")]).toStrictEqual(["ord-2"]);
		} finally {
			await host.close();
		}
	});

	test("1f & 1g: canonicalizes symlinked SQLite paths and recovers stale processLock after SIGKILL", async () => {
		const dir = makeTempDir("petrus-sigkill-");
		const realSub = join(dir, "real-dir");
		const linkSub = join(dir, "link-dir");
		mkdirSync(realSub);
		symlinkSync(realSub, linkSub);
		const realDb = join(realSub, "db.sqlite");
		const aliasDb = join(linkSub, "db.sqlite");
		expect(canonicalizeSqlitePath(aliasDb)).toBe(canonicalizeSqlitePath(realDb));
		expect(hostLockNameForPath(aliasDb)).toBe(hostLockNameForPath(realDb));

		// Spawn real child process holding the processLock and kill it with SIGKILL.
		const child = spawn(process.execPath, [SIGKILL_LOCK_HOLDER_PATH, realDb], { stdio: ["ignore", "pipe", "pipe"] });
		registerTestChild(child);
		await new Promise<void>((resolveReady, rejectReady) => {
			let out = "";
			child.stdout.on("data", (chunk: Buffer) => {
				out += chunk.toString("utf8");
				if (out.includes("LOCKED:")) {
					resolveReady();
				}
			});
			child.once("exit", (code) => {
				rejectReady(new Error(`lock holder exited early with code ${String(code)}`));
			});
		});
		child.kill("SIGKILL");
		await new Promise<void>((resolveExit) => {
			child.once("exit", () => {
				resolveExit();
			});
		});

		// Parent reclaims the dead lock cleanly via liveness-checked clearStaleLock and opens SQLite.
		const recovered = await openHostStorage({ sqlitePath: aliasDb }, ctx);
		await recovered.close(ctx);
	});

	test("1h, 2a, 2b, 2h: guards failed deploy, mismatched versionId, invalid initial tokens, and archiving active instances", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(40_000);
		const host = await openTestHost(
			{ storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("guards") },
			ctx,
		);
		try {
			const v1 = await host.deploy({
				workflowId: "wf-a",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
			});
			await host.deploy({
				workflowId: "wf-b",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Other {{x}}" } } },
			});

			// 2a: invalid deploy (negative startLimit) fails BEFORE touching catalog latest!
			await expect(
				host.deploy({
					workflowId: "wf-a",
					pnetSource: humanGatePnet,
					startLimit: -1,
					bindings: { approve: { driver: "human", config: { prompt: "Bad" } } },
				}),
			).rejects.toThrow();

			// 2b: start with versionId belonging to wf-a under workflowId wf-b is rejected!
			await expect(host.start({ workflowId: "wf-b", versionId: v1.versionId })).rejects.toThrow(
				"belongs to workflow",
			);

			// 1h: start with invalid initial tokens (unknown place / bad colour) leaves ZERO active instances!
			await expect(
				host.start({ workflowId: "wf-a", initialTokens: { [placeId("nonexistent")]: ["ord-1"] } }),
			).rejects.toThrow("is not in the net");
			await expect(
				host.start({ workflowId: "wf-a", initialTokens: { [placeId("pending")]: ["invalid-colour"] } }),
			).rejects.toThrow("is not in Item");
			expect(await host.listInstances({ includeArchived: true })).toHaveLength(0);

			// 2h: cannot archive an active instance with pending operations until settled!
			const inst = await host.start({ workflowId: "wf-a", initialTokens: { [placeId("pending")]: ["ord-1"] } });
			await host.waitUntilQuiescent(ctx);
			await expect(host.archive(inst.instanceId)).rejects.toThrow("cannot archive active instance");

			const op = (await host.inbox()).pendingOps[0];
			expect(op).toBeDefined();
			await host.decide({
				instanceId: inst.instanceId,
				operationId: op?.operationId ?? "",
				decision: { variant: "publish" },
			});
			await host.waitUntilQuiescent(ctx);
			const archived = await host.archive(inst.instanceId);
			expect(archived.archivedAt).toBe(40_000);
		} finally {
			await host.close();
		}
	});

	test("1i & 2d: activates manifest webhook.http and git.local sensors on start and rehydration with durable git seq cursor", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-ingress-rehydrate-");
		const sqlitePath = join(dir, "ingress.sqlite");
		const clock = createTestClock(50_000);

		let currentSha = "sha-1";
		const ingressErrors: unknown[] = [];
		const runCommand: CommandRunner = () => Promise.resolve({ exitCode: 0, stdout: `${currentSha}\n`, stderr: "" });

		const host1 = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("ing1"),
				runCommand,
				onIngressError: (err) => ingressErrors.push(err),
			},
			ctx,
			scope,
		);
		await host1.deploy({
			workflowId: "git-wf",
			pnetSource: commitsPnet,
			bindings: {},
			ingress: [
				{
					id: "g1",
					kind: "git.local",
					source: "git_commit",
					config: { repoPath: "/tmp/r", repoId: "r", pollIntervalMs: 1000 },
				},
			],
		});
		const gitInst = await host1.start({ workflowId: "git-wf" });
		await waitForCondition(async () => {
			const snap = await host1.snapshot(gitInst.instanceId);
			return (snap?.state.marking[placeId("Commits")]?.length ?? 0) >= 1;
		});
		await host1.waitUntilQuiescent(ctx);
		expect(ingressErrors).toStrictEqual([]);
		expect(host1.activeIngressCount()).toBe(1);
		expect((await host1.snapshot(gitInst.instanceId))?.state.marking[placeId("Commits")]).toStrictEqual([
			{ seq: 1, sha: "sha-1", base: "" },
		]);

		// Restart host on same SQLite DB: git.local re-activates AND resumes from durable seq=1!
		await host1.close(ctx);
		currentSha = "sha-2";
		const host2 = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("ing2"),
				runCommand,
				onIngressError: (err) => ingressErrors.push(err),
			},
			ctx,
			scope,
		);
		try {
			await waitForCondition(async () => {
				const snap = await host2.snapshot(gitInst.instanceId);
				return (snap?.state.marking[placeId("Commits")]?.length ?? 0) >= 2;
			});
			await host2.waitUntilQuiescent(ctx);
			expect(ingressErrors).toStrictEqual([]);
			expect(host2.activeIngressCount()).toBe(1);
			const afterRestart = await host2.snapshot(gitInst.instanceId);
			expect(afterRestart?.state.marking[placeId("Commits")]).toStrictEqual([
				{ seq: 1, sha: "sha-1", base: "" },
				{ seq: 2, sha: "sha-2", base: "sha-1" },
			]);

			// Also verify webhook.http declared in manifest works automatically on openTestServer({ host })!
			await host2.deploy({
				workflowId: "wh-wf",
				pnetSource: webhookPnet,
				bindings: {},
				ingress: [
					{
						id: "w1",
						kind: "webhook.http",
						source: "webhook_in",
						config: { path: "/hooks/auto", secret: "s3cr3t" },
					},
				],
			});
			const whInst = await host2.start({ workflowId: "wh-wf" });
			const srv = await openTestServer({ host: host2, port: 0 });
			try {
				const bodyText = JSON.stringify({ status: "ok" });
				const body = Buffer.from(bodyText, "utf8");
				const res = await fetch(`${srv.url ?? ""}/hooks/auto`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-hub-signature-256": signWebhookPayload("s3cr3t", body),
					},
					body: bodyText,
				});
				expect(res.status).toBe(200);
				await host2.waitUntilQuiescent(ctx);
				expect((await host2.snapshot(whInst.instanceId))?.state.marking[placeId("Events")]).toStrictEqual([
					{ status: "ok" },
				]);
			} finally {
				await srv.close();
			}
		} finally {
			await host2.close(ctx);
		}
	});

	test("1j: advanceLiveBaseline merges incremental frames into full Recording so applyLive(null, baseline) succeeds", () => {
		const initial: LiveMessage = {
			type: "recording",
			instance: "1",
			recording: {
				format: "petrus-recording-2",
				title: "t",
				source: "",
				nodes: [],
				arcs: [],
				committedMarking: {},
				committedInFlight: [],
				frames: [{ kind: "initial", label: "init", at: null, binding: {}, marking: {}, enabled: [], inFlight: [] }],
			},
		};
		const delta: LiveMessage = {
			type: "frames",
			from: 1,
			committedMarking: { p: ["b", "a"] },
			committedInFlight: [],
			frames: [
				{
					kind: "external",
					label: "in",
					at: 10,
					binding: {},
					marking: { p: ["a", "b"] },
					enabled: [],
					inFlight: [],
				},
			],
		};
		const merged = advanceLiveBaseline(initial, delta);
		expect(merged.type).toBe("recording");
		const applied = applyLive(null, merged);
		expect(applied).not.toBe("resync");
		if (applied !== "resync") {
			expect(applied.recording?.frames).toHaveLength(2);
			expect(applied.recording?.committedMarking).toStrictEqual({ p: ["b", "a"] });
		}
		expect(
			advanceLiveBaseline(merged, {
				type: "note",
				seq: 0,
				note: { position: 1, at: 10, source: "host", text: "hi" },
			}),
		).toBe(merged);
	});

	test("2e: fs.watch snapshots per debounce batch (A, B, C -> A, B, C without losing B or duplicating C)", async () => {
		const clock = createTestClock(60_000);
		let fireChange: (name: string | null) => void = () => undefined;
		const watchDirectory: WatchDirectory = (_dir, onChange) => {
			fireChange = onChange;
			return () => undefined;
		};
		const emittedFiles: string[] = [];
		const errors: unknown[] = [];
		let releaseA: (() => void) | undefined;
		const emit: IngressEmit = async (event) => {
			emittedFiles.push(extractFileToken(event));
			if (emittedFiles.length === 1) {
				await new Promise<void>((r) => {
					releaseA = r;
				});
			}
			return fakeCommitted(event.requestId);
		};
		const handle = await fsWatchIngress.start({ directory: "/tmp/abc", source: "fs_save", settleMs: 100 }, emit, {
			clock,
			setTimer: clock.setTimer,
			bootId: "abc",
			watchDirectory,
			onError: (e) => errors.push(e),
		});
		try {
			// A settles and starts emitting (in-flight).
			fireChange("A.md");
			clock.advance(100);
			expect(emittedFiles).toStrictEqual(["A.md"]);

			// B settles while A is still in-flight -> queued with snapshot "B.md".
			fireChange("B.md");
			clock.advance(100);

			// C arrives BEFORE A finishes (debouncing) -> must NOT overwrite queued "B.md"!
			fireChange("C.md");
			releaseA?.();
			await flushMicrotasks();
			expect(emittedFiles).toStrictEqual(["A.md", "B.md"]);

			// C settles after 100ms -> emitted once as "C.md"!
			clock.advance(100);
			await flushMicrotasks();
			expect(emittedFiles).toStrictEqual(["A.md", "B.md", "C.md"]);
			expect(errors).toStrictEqual([]);
		} finally {
			await handle.stop();
		}
	});

	test("1k, 1e, 2f, 2g, 2i: NodeShellRunner, cmd/antigravity AgentPorts, subFiles CLI deploy, unique emit IDs, shutdown hold, and leak-free server failure", async () => {
		const dir = makeTempDir("petrus-cli-reg-");
		const clock = createTestClock(70_000);

		// 1k: NodeShellRunner executes real command in shell handler transition
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("sh"),
				shellRunner: createNodeShellRunner({ defaultCwd: dir }),
			},
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "sh-wf",
				pnetSource: shellPnet,
				bindings: {
					run_cmd: {
						driver: "shell",
						config: { command: process.execPath, args: ["-e", "process.stdout.write('ok')"] },
					},
				},
			});
			const shInst = await host.start({ workflowId: "sh-wf", initialTokens: { [placeId("in_q")]: ["s-1"] } });
			await host.waitUntilQuiescent(ctx);
			expect((await host.snapshot(shInst.instanceId))?.state.marking[placeId("done")]).toStrictEqual(["s-1"]);
		} finally {
			await host.close();
		}

		// 1k: createCmdAgentPort & createAntigravityCliAgentPort
		const calls: { readonly cmd: string; readonly args: readonly string[] }[] = [];
		const fakeRunner: CommandRunner = (cmd, args) => {
			calls.push({ cmd, args });
			return Promise.resolve({ exitCode: 0, stdout: "conv-123\n", stderr: "" });
		};
		const agPort = createAntigravityCliAgentPort({ runCommand: fakeRunner });
		const ac = new AbortController();
		const spawned = await agPort.spawn(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-1"),
				transition: transitionId("review"),
				binding: {},
				prompt: "Review PR",
				allowedVariants: ["ok"],
				profile: "pr-reviewer",
			},
			ac.signal,
		);
		expect(spawned.conversationId).toBe("conv-123");
		expect(calls[0]).toMatchObject({
			cmd: "agentapi",
			args: [
				"new-conversation",
				"--profile=pr-reviewer",
				"[petrus:op:op-1] review".replace("[", "--title=["),
				"Review PR",
			],
		});
		expect(await agPort.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-1"), ac.signal)).toStrictEqual(
			spawned,
		);
		await agPort.send(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-2"),
				transition: transitionId("review"),
				binding: {},
				prompt: "Continue",
				allowedVariants: ["ok"],
				conversationId: spawned.conversationId,
			},
			ac.signal,
		);
		expect(calls[1]?.args[0]).toBe("send-message");

		const cmdPort = createCmdAgentPort({ command: "my-agent", runCommand: fakeRunner });
		const cmdSpawned = await cmdPort.spawn(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-3"),
				transition: transitionId("t"),
				binding: {},
				prompt: "hi",
				allowedVariants: ["ok"],
			},
			ac.signal,
		);
		expect(cmdSpawned.conversationId).toBe("conv-123");

		// 2g: CLI loads composed subFiles recursively on run --once
		const subPath = join(dir, "sub.pnet");
		const mainPath = join(dir, "main.pnet");
		writeFileSync(
			subPath,
			'net sub\ncolour Item = "a"\nplace (inp): Item\nplace (out): Item\n(inp) -x-> [step] -x-> (out)\n',
		);
		writeFileSync(
			mainPath,
			'net main\nuse s = "./sub.pnet"\ncolour Item = "a"\nplace (start): Item\nmarking initial (start) <- "a"\nfuse start = s.inp\n',
		);
		const paths = defaultHostPaths(dir);
		const cliEnv: CliEnv = {
			cwd: dir,
			defaultDbPath: paths.dbPath,
			defaultSocketPath: paths.socketPath,
			readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
			fileExists: existsSync,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("cli-reg"),
			runCommand: fakeRunner,
			openHost: openTestHost,
			openServer: openTestServer,
		};
		const composedRun = await runCli(["run", "main.pnet", "--once", "--adapter", "cmd"], cliEnv);
		expect(composedRun.exitCode).toBe(0);
		expect(composedRun.stdout).toContain('"s.out"');

		// 1e: run --view 0 without --once announces viewUrl via onReady and waits for shutdown!
		const viewReady: string[] = [];
		const viewRun = await runCli(["run", "main.pnet", "--view", "0"], {
			...cliEnv,
			onReady: (out) => viewReady.push(out),
			waitForShutdown: () => Promise.resolve(),
		});
		expect(viewRun.exitCode).toBe(0);
		expect(viewReady.join("")).toContain("viewUrl");

		// 2f: CLI emit without --request-id generates distinct IDs per call
		const emittedReqs: string[] = [];
		const emitEnv: CliEnv = {
			...cliEnv,
			createClient: () => ({
				health: () => Promise.resolve({ ok: true }),
				call: (_m, args) => {
					emittedReqs.push(String(args.deliveryKey));
					return Promise.resolve({ ok: true });
				},
			}),
		};
		await runCli(["emit", "1", "--source", "arrive", "--value", '"ord-1"'], emitEnv);
		await runCli(["emit", "1", "--source", "arrive", "--value", '"ord-2"'], emitEnv);
		expect(emittedReqs[0]).not.toBe(emittedReqs[1]);

		// 2i: server startup error closes opened host cleanly (no leaked lock)
		let hostClosedOnError = false;
		const failingServerEnv: CliEnv = {
			...cliEnv,
			openHost: async (opts) => {
				const h = await openTestHost(opts, ctx);
				return {
					...h,
					close: async (c) => {
						hostClosedOnError = true;
						await h.close(c);
					},
				};
			},
			openServer: () => Promise.reject(new Error("EADDRINUSE")),
		};
		const failedDaemon = await runCli(["daemon", "--port", "9999"], failingServerEnv);
		expect(failedDaemon.exitCode).toBe(1);
		expect(hostClosedOnError).toBe(true);

		// 1e: runBin prints startup JSON via onReady BEFORE shutdown resolves!
		let releaseShutdown: (() => void) | undefined;
		const readyLines: string[] = [];
		const binPromise = runBin(["ui", "--port", "0"], dir, {
			writeStdout: (line) => {
				readyLines.push(line);
				releaseShutdown?.();
			},
			writeStderr: () => undefined,
			openHost: openTestHost,
			openServer: openTestServer,
			waitForShutdown: () =>
				new Promise<void>((resolveStop) => {
					if (readyLines.length > 0) {
						resolveStop();
					} else {
						releaseShutdown = resolveStop;
					}
				}),
		});
		const binExit = await binPromise;
		expect(binExit).toBe(0);
		expect(readyLines.join("")).toContain("uiUrl");
	});
});
