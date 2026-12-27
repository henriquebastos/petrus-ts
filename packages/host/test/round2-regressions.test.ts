import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Principal } from "@earendil-works/chord";
import { createHost } from "@earendil-works/chord";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { operationId } from "@petrus/drivers";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { currentTestScope } from "../../../test/test-scope.ts";
import type { CliEnv, CommandRunner, IngressExtension, SetTimer, WatchDirectory } from "../src/index.ts";
import {
	connectSocketLink,
	createAntigravityCliAgentPort,
	createDefaultIngressRegistry,
	createPiAgentPort,
	defaultAcquireLock,
	defaultHostPaths,
	defineIngress,
	gitCursorKey,
	gitLocalConfigSchema,
	hostLockNameForPath,
	MAX_TIMER_SLICE_MS,
	PetrusHostContract,
	runCli,
	scopedCursorKey,
	SensorCursorsDoc,
	sensorIntegrationScope,
	WorkflowCatalogDoc,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	openTestHost,
	openTestServer,
	pureOrderPnet,
	registerTestChild,
} from "./helpers.ts";
import { SIGKILL_LOCK_HOLDER_PATH } from "./sigkill-lock-holder.ts";

const okOrErrPnet = `
net ok_or_err
colour Item = "x-1"
place (in_q): Item
place (ok_out): Item
place (err_out): Item
(in_q) -x-> [check_item]
handler [check_item]
  variant ok: -x-> (ok_out)
  variant err: -x-> (err_out)
`;

const okOnlyPnet = `
net ok_only
colour Item = "x-1"
place (in_q): Item
place (ok_out): Item
(in_q) -x-> [check_item]
handler [check_item]
  variant ok: -x-> (ok_out)
`;

const delayPnet = `
net long_delay
colour Item = "d-1"
place (in_q): Item
place (done): Item
(in_q) -x-> [sleep_long]
handler [sleep_long]
  variant done: -x-> (done)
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

const savesPnet = `
net saves_flow
colour File = "a.md" | "b.md"
colour Seq = 1 | 2
colour Save = { file: File, seq: Seq }
place (SavesA): Save
place (SavesB): Save
handler [save_a]
  variant ok(s: Save): -s-> (SavesA)
handler [save_b]
  variant ok(s: Save): -s-> (SavesB)
`;

function createFauxReplyModels(reply: string): {
	readonly models: ReturnType<typeof createModels>;
	readonly ref: { readonly provider: string; readonly modelId: string };
} {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const step = (): ReturnType<typeof fauxAssistantMessage> => {
		faux.appendResponses([step]);
		return fauxAssistantMessage(reply);
	};
	faux.setResponses([step]);
	return { models, ref: { provider: model.provider, modelId: model.id } };
}

async function waitUntil(check: () => Promise<boolean>, limit = 100): Promise<void> {
	for (let i = 0; i < limit; i += 1) {
		if (await check()) {
			return;
		}
		await new Promise<void>((resolveTick) => {
			setTimeout(resolveTick, 5);
		});
	}
}

async function spawnSigkillLockHolder(sqlitePath: string): Promise<void> {
	const child = spawn(process.execPath, [SIGKILL_LOCK_HOLDER_PATH, sqlitePath], { stdio: ["ignore", "pipe", "pipe"] });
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
			rejectReady(new Error(`lock holder exited early (${String(code)})`));
		});
	});
	child.kill("SIGKILL");
	await new Promise<void>((resolveExit) => {
		child.once("exit", () => {
			resolveExit();
		});
	});
}

describe("Stage 3 Round 2 review regressions (#162)", () => {
	test("1a: invalid/undeclared structured JSON replies never coerce into ok", async () => {
		// Reply has extra/invalid key `reason` with variant `err`: must NOT coerce into `ok`!
		const badReply = JSON.stringify({ variant: "err", reason: "tests failed" });
		const fake1 = createFauxReplyModels(badReply);
		const clock = createTestClock(10_000);
		const pi1 = createPiAgentPort({ defaultAgent: { model: fake1.ref } });
		const host1 = await openTestHost(
			{
				storage: new MemoryStorage(),
				models: fake1.models,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r2-1a"),
				agentPort: pi1,
				extraExtensions: [pi1.extension],
			},
			ctx,
		);
		pi1.attach(host1.harness);
		try {
			// Case 1: net only allows `ok` -> invalid structured reply stays unsettled (never coerced to ok!)
			await host1.deploy({
				workflowId: "ok-only",
				pnetSource: okOnlyPnet,
				bindings: { check_item: { driver: "agent", config: { prompt: "Check {{x}}" } } },
			});
			const i1 = await host1.start({ workflowId: "ok-only", initialTokens: { [placeId("in_q")]: ["x-1"] } });
			await host1.waitUntilQuiescent(ctx);
			const s1 = await host1.snapshot(i1.instanceId);
			expect(s1?.state.marking[placeId("ok_out")]).toBeUndefined();
			expect(s1?.pendingOps).toHaveLength(1);

			// Case 2: net declares `ok` and `err` -> invalid structured reply routes to `err`, NOT `ok`!
			await host1.deploy({
				workflowId: "ok-err",
				pnetSource: okOrErrPnet,
				bindings: { check_item: { driver: "agent", config: { prompt: "Check {{x}}" } } },
			});
			const i2 = await host1.start({ workflowId: "ok-err", initialTokens: { [placeId("in_q")]: ["x-1"] } });
			await host1.waitUntilQuiescent(ctx);
			const s2 = await host1.snapshot(i2.instanceId);
			expect(s2?.state.marking[placeId("ok_out")]).toBeUndefined();
			expect(s2?.state.marking[placeId("err_out")]).toStrictEqual(["x-1"]);
		} finally {
			await host1.close();
		}

		// Markdown-fenced invalid JSON and JSON array replies must also never coerce to `ok`!
		await assertNeverCoercedToOk('```json\n{"variant":"err"}\n```', clock, "r2-1a-fence");
		await assertNeverCoercedToOk('[{"variant":"err"}]', clock, "r2-1a-arr");
	});

	test("1b: clamps durable sleep timers to MAX_TIMER_SLICE_MS and re-arms across >24.8 day deadlines", async () => {
		const clock = createTestClock(1_000);
		const seenDelays: number[] = [];
		const clampedTimer: SetTimer = (cb, ms) => {
			seenDelays.push(ms);
			return clock.setTimer(cb, ms);
		};
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clampedTimer, nonce: createNonceSource("r2-1b") },
			ctx,
		);
		try {
			const thirtyDaysMs = 30 * 86_400_000;
			await host.deploy({
				workflowId: "long-sleep",
				pnetSource: delayPnet,
				bindings: { sleep_long: { driver: "delay", config: { delayMs: thirtyDaysMs, variant: "done" } } },
			});
			const inst = await host.start({ workflowId: "long-sleep", initialTokens: { [placeId("in_q")]: ["d-1"] } });
			await host.waitUntilQuiescent(ctx);

			expect(seenDelays.length).toBeGreaterThan(0);
			expect(Math.max(...seenDelays)).toBeLessThanOrEqual(MAX_TIMER_SLICE_MS);

			// Advancing first slice (MAX_TIMER_SLICE_MS) re-arms for remaining days without firing early!
			clock.advance(MAX_TIMER_SLICE_MS);
			await host.waitUntilQuiescent(ctx);
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("done")]).toBeUndefined();

			// Advancing remaining time completes the 30-day delay!
			clock.advance(thirtyDaysMs - MAX_TIMER_SLICE_MS);
			await host.waitUntilQuiescent(ctx);
			expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("done")]).toStrictEqual(["d-1"]);
		} finally {
			await host.close();
		}
	});

	test("1f: competing starters serialize stale-lock recovery so neither unlinks the winner's live lock", async () => {
		const dir = makeTempDir("petrus-race-lock-");
		const sqlitePath = join(dir, "race.sqlite");
		await spawnSigkillLockHolder(sqlitePath);

		const lockName = hostLockNameForPath(sqlitePath);
		let acquiredCount = 0;
		const first = defaultAcquireLock(lockName, ctx).then((lock) => {
			acquiredCount += 1;
			return lock;
		});
		const second = defaultAcquireLock(lockName, ctx).then((lock) => {
			acquiredCount += 1;
			return lock;
		});

		const winner = await Promise.race([first, second]);
		try {
			// While winner holds the live lock, the competing starter must wait (never acquire concurrently or unlink it).
			await new Promise<void>((r) => {
				setTimeout(r, 40);
			});
			expect(acquiredCount).toBe(1);
		} finally {
			await winner.release();
		}
		// After winner releases, the waiting starter acquires the lock cleanly!
		const [l1, l2] = await Promise.all([first, second]);
		expect(acquiredCount).toBe(2);
		const runnerUp = l1 === winner ? l2 : l1;
		await runnerUp.release();
	});

	test("2a, 1i, 1h, 3f: validates ingress config on deploy, activates sensors before init, replays uninitialized instances, and cleans up failed boot sensors", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r2-lifecycle-");
		const sqlitePath = join(dir, "life.sqlite");
		const clock = createTestClock(20_000);
		const host = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("r2-life") },
			ctx,
		);
		try {
			// 2a: webhook.http missing `path` fails BEFORE updating WorkflowCatalogDoc!
			await expect(
				host.deploy({
					workflowId: "wh-bad",
					pnetSource: webhookPnet,
					bindings: {},
					ingress: [{ id: "bad", kind: "webhook.http", source: "webhook_in", config: {} }],
				}),
			).rejects.toThrow("invalid config for ingress");
			expect(await host.listVersions()).toHaveLength(0);

			// 2a: duplicate webhook path in same manifest (including trailing slash /dup vs /dup/) and duplicate sensor id rejected!
			await expect(
				host.deploy({
					workflowId: "wh-dup",
					pnetSource: webhookPnet,
					bindings: {},
					ingress: [
						{ id: "w1", kind: "webhook.http", source: "webhook_in", config: { path: "/dup" } },
						{ id: "w2", kind: "webhook.http", source: "webhook_in", config: { path: "/dup/" } },
					],
				}),
			).rejects.toThrow("duplicate webhook.http path");
			await expect(
				host.deploy({
					workflowId: "wh-dup-id",
					pnetSource: webhookPnet,
					bindings: {},
					ingress: [
						{ id: "same-id", kind: "webhook.http", source: "webhook_in", config: { path: "/a" } },
						{ id: "same-id", kind: "webhook.http", source: "webhook_in", config: { path: "/b" } },
					],
				}),
			).rejects.toThrow("duplicate ingress sensor id");

			// 1i: deploy valid webhook workflow; starting a second instance hits duplicate webhook route BEFORE init admission & rolls back cleanly!
			await host.deploy({
				workflowId: "wh-ok",
				pnetSource: webhookPnet,
				bindings: {},
				ingress: [{ id: "w1", kind: "webhook.http", source: "webhook_in", config: { path: "/unique-hook" } }],
			});
			const first = await host.start({
				workflowId: "wh-ok",
				initialTokens: { [placeId("Events")]: [{ status: "ok" }] },
			});
			expect(first.instanceId).toBeDefined();
			await expect(
				host.start({ workflowId: "wh-ok", initialTokens: { [placeId("Events")]: [{ status: "ok" }] } }),
			).rejects.toThrow("already registered");
			expect(await host.listInstances({ includeArchived: true })).toHaveLength(1);

			// 1h: simulate crash leaving an uninitialized instance record -> boot replays pendingInitialTokens idempotently!
			const vPure = await host.deploy({ workflowId: "pure", pnetSource: pureOrderPnet, bindings: {} });
			const crashConv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			await host.harness.commit(async (tx) => {
				const cat = await tx.doc(WorkflowCatalogDoc, ROOT_CONVERSATION_ID);
				cat.instances[String(crashConv.id)] = {
					instanceId: crashConv.id,
					workflowId: "pure",
					versionId: vPure.versionId,
					createdAt: 20_000,
					initialized: false,
					initRequestId: `init:${String(crashConv.id)}`,
					pendingInitialTokens: { ready: ["a"] },
				};
			}, ctx);
			await host.close(ctx);

			const restarted = await openTestHost(
				{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("r2-life-2") },
				ctx,
				scope,
			);
			try {
				await restarted.waitUntilQuiescent(ctx);
				const snap = await restarted.snapshot(crashConv.id);
				expect(snap?.state.marking[placeId("done")]).toStrictEqual(["a"]);
				const catAfter = await restarted.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, ctx);
				expect(catAfter?.instances[String(crashConv.id)]?.initialized).toBe(true);
			} finally {
				await restarted.close(ctx);
			}
		} finally {
			await host.close(ctx).catch(() => undefined);
		}

		// 3f: failed boot rehydration stops all previously started sensors so none leak!
		await assertBootSensorFailureStopsEarlierSensors(clock, scope);
	});

	test("1k: external CLI AgentPort persists dispatch handles durably across SQLite restart", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r2-1k-");
		const sqlitePath = join(dir, "ext-agent.sqlite");
		const clock = createTestClock(30_000);
		let calls = 0;
		const runner: CommandRunner = () => {
			calls += 1;
			return Promise.resolve({ exitCode: 0, stdout: `ag-conv-${String(calls)}\n`, stderr: "" });
		};
		const port1 = createAntigravityCliAgentPort({ runCommand: runner });
		const host1 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("1k-1"), agentPort: port1 },
			ctx,
			scope,
		);
		port1.attach(host1.harness);
		const ac = new AbortController();
		const spawned = await port1.spawn(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-durable-1"),
				transition: transitionId("review"),
				binding: {},
				prompt: "Review",
				allowedVariants: ["ok"],
			},
			ac.signal,
		);
		expect(spawned.conversationId).toBe("ag-conv-1");
		await host1.close(ctx);

		// Restart with a fresh port instance -> findByOperationId recovers from ExternalAgentBindingsDoc in SQLite!
		const port2 = createAntigravityCliAgentPort({ runCommand: runner });
		const host2 = await openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("1k-2"), agentPort: port2 },
			ctx,
			scope,
		);
		port2.attach(host2.harness);
		try {
			const recovered = await port2.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-durable-1"), ac.signal);
			expect(recovered).toStrictEqual(spawned);
			expect(calls).toBe(1);
		} finally {
			await host2.close(ctx);
		}
	});

	test("2d: git.local recovers from crash between emit and cursor commit without RequestConflict", async () => {
		const scope = currentTestScope();
		const dir = makeTempDir("petrus-r2-2d-");
		const sqlitePath = join(dir, "git-crash.sqlite");
		const clock = createTestClock(40_000);
		const errors: unknown[] = [];
		let headSha = "sha-1";
		const runner: CommandRunner = () => Promise.resolve({ exitCode: 0, stdout: `${headSha}\n`, stderr: "" });

		const host1 = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("2d-1"),
				runCommand: runner,
				onIngressError: (err) => errors.push(err),
			},
			ctx,
			scope,
		);
		await host1.deploy({
			workflowId: "git-crash",
			pnetSource: commitsPnet,
			bindings: {},
			ingress: [
				{
					id: "g1",
					kind: "git.local",
					source: "git_commit",
					config: { repoPath: "/tmp/repo", repoId: "r", pollIntervalMs: 500 },
				},
			],
		});
		const inst = await host1.start({ workflowId: "git-crash" });
		await waitUntil(
			async () => ((await host1.snapshot(inst.instanceId))?.state.marking[placeId("Commits")]?.length ?? 0) >= 1,
		);

		// Simulate crash right after commit:r:1 was delivered, BEFORE the scoped cursor cleared `pending`!
		const actualKey = scopedCursorKey(sensorIntegrationScope("git.local", "g1"), gitCursorKey("r", "HEAD", "g1"));
		await host1.harness.commit(async (tx) => {
			const doc = await tx.doc(SensorCursorsDoc, inst.instanceId);
			doc.cursors[actualKey] = {
				lastSha: "",
				seq: 0,
				pending: { seq: 1, sha: "sha-1", base: "" },
			};
		}, ctx);
		await host1.close(ctx);

		// HEAD moved to sha-2 while host was down -> restart replays pending seq=1 idempotently, then emits seq=2 (sha-2)!
		headSha = "sha-2";
		const host2 = await openTestHost(
			{
				sqlitePath,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("2d-2"),
				runCommand: runner,
				onIngressError: (err) => errors.push(err),
			},
			ctx,
			scope,
		);
		try {
			await waitUntil(
				async () => ((await host2.snapshot(inst.instanceId))?.state.marking[placeId("Commits")]?.length ?? 0) >= 2,
			);
			expect(errors).toStrictEqual([]);
			expect((await host2.snapshot(inst.instanceId))?.state.marking[placeId("Commits")]).toStrictEqual([
				{ seq: 1, sha: "sha-1", base: "" },
				{ seq: 2, sha: "sha-2", base: "sha-1" },
			]);
			const recoveredCursors = await host2.harness.snapshot(SensorCursorsDoc, inst.instanceId, ctx);
			expect(recoveredCursors?.cursors[actualKey]).toStrictEqual({ lastSha: "sha-2", seq: 2 });
		} finally {
			await host2.close(ctx);
		}
	});

	test("2h: rejects archiving paused instances and serializes concurrent archive vs enqueue", async () => {
		const clock = createTestClock(50_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r2-2h") },
			ctx,
		);
		try {
			// Paused instance (startLimit: 0 on a handler net) cannot be archived until resumed/settled.
			await host.deploy({
				workflowId: "paused-wf",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
				startLimit: 0,
			});
			const paused = await host.start({
				workflowId: "paused-wf",
				initialTokens: { [placeId("pending")]: ["ord-1"] },
			});
			await host.waitUntilQuiescent(ctx);
			await expect(host.archive(paused.instanceId)).rejects.toThrow("cannot archive paused instance");

			// Concurrent archive + enqueue on an idle gate instance: NEVER both succeed!
			await host.deploy({
				workflowId: "race-gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
			});
			const idle = await host.start({ workflowId: "race-gate" });
			const [archRes, enqRes] = await Promise.allSettled([
				host.archive(idle.instanceId),
				host.deliver({
					instanceId: idle.instanceId,
					deliveryKey: "race-req",
					events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-1" } }],
				}),
			]);
			expect(archRes.status === "fulfilled" && enqRes.status === "fulfilled").toBe(false);
		} finally {
			await host.close(ctx);
		}
	});

	test("2i, 3e, 3h: validates CLI port before opening host, disambiguates fs.watch sensorIds, and validates --adapter pi", async () => {
		const dir = makeTempDir("petrus-r2-cli-");
		const clock = createTestClock(60_000);
		const paths = defaultHostPaths(dir);
		writeFileSync(join(dir, "ok.pnet"), okOnlyPnet);
		writeFileSync(join(dir, "pure.pnet"), pureOrderPnet);
		let hostOpenedCount = 0;
		const baseEnv: CliEnv = {
			cwd: dir,
			defaultDbPath: paths.dbPath,
			defaultSocketPath: paths.socketPath,
			readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
			fileExists: existsSync,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r2-cli"),
			openHost: (opts) => {
				hostOpenedCount += 1;
				return openTestHost(opts, ctx);
			},
			openServer: openTestServer,
		};

		// 2i & 2c: negative, out-of-range, missing, or non-numeric --port/--view fails BEFORE opening host (0 opens!)
		expect((await runCli(["ui", "--port", "70000"], baseEnv)).exitCode).toBe(1);
		expect((await runCli(["ui", "--port", "-1"], baseEnv)).exitCode).toBe(1);
		expect((await runCli(["ui", "--port"], baseEnv)).exitCode).toBe(1);
		expect((await runCli(["ui", "--port", "nope"], baseEnv)).exitCode).toBe(1);
		expect((await runCli(["run", "pure.pnet", "--view", "-1"], baseEnv)).exitCode).toBe(1);
		expect((await runCli(["daemon", "--port", "99999"], baseEnv)).exitCode).toBe(1);
		expect(hostOpenedCount).toBe(0);

		// 3h: --adapter pi fails fast without models/piDefaultAgent, and works when configured!
		const noModelPi = await runCli(["run", "pure.pnet", "--once", "--adapter", "pi"], baseEnv);
		expect(noModelPi.exitCode).toBe(1);
		expect(hostOpenedCount).toBe(0);
		const fakePi = createFauxReplyModels(JSON.stringify({ variant: "ok", value: null }));
		const configuredPi = await runCli(["run", "pure.pnet", "--once", "--adapter", "pi"], {
			...baseEnv,
			models: fakePi.models,
			piDefaultAgent: { model: fakePi.ref },
		});
		expect(configuredPi.exitCode).toBe(0);

		// 3e: two fs.watch sensors on the same instance produce distinct requestIds without colliding!
		await assertDistinctFsWatchSensorRequestIds(clock);
	});

	test("2j & 3g: serves Chord v2 over Unix socket Link and refuses to overwrite a live daemon socket", async () => {
		const dir = makeTempDir("petrus-r2-ipc-");
		const socketPath = join(dir, "daemon.sock");
		const clock = createTestClock(70_000);
		const host = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r2-ipc") },
			ctx,
		);
		const server = await openTestServer({ host, socketPath });
		try {
			// 3g: a second daemon attempting to bind the same live Unix socket fails cleanly without replacing it!
			await expect(openTestServer({ host, socketPath })).rejects.toThrow("already in use by a live daemon");

			// 2j: connect directly with a real Chord v2 Host over connectSocketLink(socketPath)!
			type LocalP = Principal & { readonly kind: "local"; readonly id: string };
			const link = await connectSocketLink(socketPath);
			const clientHost = createHost<LocalP>({
				principal: { kind: "local", id: "direct" },
				onError: () => undefined,
			});
			try {
				await clientHost.load([], ctx);
				clientHost.connect(link, { principal: { kind: "local", id: "daemon" }, trusted: true }, ctx);
				const ref = await clientHost.get(PetrusHostContract, { hostId: "daemon" }, ctx);
				expect(await ref.health(ctx)).toMatchObject({ ok: true, liveSessions: 0, activeIngress: 0 });
				expect(await ref.listInstances({}, ctx)).toStrictEqual([]);
			} finally {
				link.close();
				await clientHost.close(ctx);
			}
		} finally {
			await server.close();
			await host.close(ctx);
		}

		// 1d safety: regular file at socketPath MUST be rejected and NEVER unlinked!
		const regularFile = join(dir, "do-not-delete.txt");
		writeFileSync(regularFile, "precious data", "utf8");
		const host2 = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("r2-ipc2") },
			ctx,
		);
		try {
			await expect(openTestServer({ host: host2, socketPath: regularFile })).rejects.toThrow(
				"not a Unix domain socket",
			);
			expect(readFileSync(regularFile, "utf8")).toBe("precious data");

			// 3g: real stale Unix domain socket (left by a SIGKILLed listener) IS safely reclaimed!
			const staleSock = join(dir, "stale.sock");
			await spawnSigkillUnixSocketHolder(staleSock);
			const reclaimed = await openTestServer({ host: host2, socketPath: staleSock });
			await reclaimed.close();
		} finally {
			await host2.close(ctx);
		}
	});

	test("1b & 2b (#166): gates early sensor emissions on failed activation and isolates multi-ref git.local requestIds", async () => {
		const clock = createTestClock(80_000);
		// 1b: Sensor #1 emits immediately during start() while Sensor #2 throws -> ZERO admissions occur!
		let admittedCount = 0;
		const eagerSensor: IngressExtension = defineIngress({
			kind: "test.eager",
			configSchema: gitLocalConfigSchema,
			start: (_cfg, emit) => {
				void emit({
					requestId: "eager-1",
					events: [
						{
							transition: transitionId("git_commit"),
							result: { variant: "ok", value: { seq: 1, sha: "sha-1", base: "" } },
						},
					],
				}).then(
					() => {
						admittedCount += 1;
					},
					() => undefined,
				);
				return { stop: () => Promise.resolve() };
			},
		});
		const failSensor: IngressExtension = defineIngress({
			kind: "test.fail",
			configSchema: gitLocalConfigSchema,
			start: () => {
				throw new Error("second sensor failed");
			},
		});
		const reg = createDefaultIngressRegistry().register(eagerSensor).register(failSensor);
		const host1 = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r2-1b-gate"),
				ingressRegistry: reg,
			},
			ctx,
		);
		try {
			await host1.deploy({
				workflowId: "gated-wf",
				pnetSource: commitsPnet,
				bindings: {},
				ingress: [
					{ id: "e1", kind: "test.eager", source: "git_commit", config: { repoPath: "/tmp/e" } },
					{ id: "f2", kind: "test.fail", source: "git_commit", config: { repoPath: "/tmp/f" } },
				],
			});
			await expect(host1.start({ workflowId: "gated-wf" })).rejects.toThrow("second sensor failed");
			await new Promise<void>((r) => {
				setTimeout(r, 15);
			});
			expect(admittedCount).toBe(0);
			expect(await host1.listInstances({ includeArchived: true })).toHaveLength(0);
		} finally {
			await host1.close(ctx);
		}

		// 2b: Two git.local sensors watching different refs on the same repo emit cleanly without colliding!
		await assertMultiRefGitLocalSensors(clock);
	});
});

async function assertNeverCoercedToOk(
	reply: string,
	clock: ReturnType<typeof createTestClock>,
	prefix: string,
): Promise<void> {
	const fake = createFauxReplyModels(reply);
	const pi = createPiAgentPort({ defaultAgent: { model: fake.ref } });
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			models: fake.models,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource(prefix),
			agentPort: pi,
			extraExtensions: [pi.extension],
		},
		ctx,
	);
	pi.attach(host.harness);
	try {
		await host.deploy({
			workflowId: "ok-only",
			pnetSource: okOnlyPnet,
			bindings: { check_item: { driver: "agent", config: { prompt: "Check {{x}}" } } },
		});
		const inst = await host.start({ workflowId: "ok-only", initialTokens: { [placeId("in_q")]: ["x-1"] } });
		await host.waitUntilQuiescent(ctx);
		const snap = await host.snapshot(inst.instanceId);
		expect(snap?.state.marking[placeId("ok_out")]).toBeUndefined();
		expect(snap?.pendingOps).toHaveLength(1);
	} finally {
		await host.close(ctx);
	}
}

async function spawnSigkillUnixSocketHolder(socketPath: string): Promise<void> {
	const script = `import { createServer } from "node:net"; const s = createServer(); s.listen(process.argv[1], () => process.stdout.write("READY\\n"));`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script, socketPath], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	registerTestChild(child);
	await new Promise<void>((resolveReady, rejectReady) => {
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
			if (out.includes("READY")) {
				resolveReady();
			}
		});
		child.once("exit", (code) => {
			rejectReady(new Error(`unix socket holder exited early (${String(code)})`));
		});
	});
	child.kill("SIGKILL");
	await new Promise<void>((resolveExit) => {
		child.once("exit", () => {
			resolveExit();
		});
	});
}

async function assertMultiRefGitLocalSensors(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const errors: unknown[] = [];
	const runner: CommandRunner = (_cmd, args) => {
		const ref = args[1] ?? "HEAD";
		return Promise.resolve({ exitCode: 0, stdout: ref === "main" ? "sha-1\n" : "sha-2\n", stderr: "" });
	};
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r2-2b-git"),
			runCommand: runner,
			onIngressError: (err) => errors.push(err),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "multi-ref",
			pnetSource: commitsPnet,
			bindings: {},
			ingress: [
				{
					id: "g-main",
					kind: "git.local",
					source: "git_commit",
					config: { repoPath: "/tmp/r", repoId: "r", ref: "main" },
				},
				{
					id: "g-dev",
					kind: "git.local",
					source: "git_commit",
					config: { repoPath: "/tmp/r", repoId: "r", ref: "dev" },
				},
			],
		});
		const inst = await host.start({ workflowId: "multi-ref" });
		await waitUntil(
			async () => ((await host.snapshot(inst.instanceId))?.state.marking[placeId("Commits")]?.length ?? 0) >= 2,
		);
		expect(errors).toStrictEqual([]);
		expect((await host.snapshot(inst.instanceId))?.state.marking[placeId("Commits")]).toHaveLength(2);
	} finally {
		await host.close(ctx);
	}
}

async function assertBootSensorFailureStopsEarlierSensors(
	clock: ReturnType<typeof createTestClock>,
	scope: ReturnType<typeof currentTestScope>,
): Promise<void> {
	const dir = scope.makeTempDir("petrus-r2-3f-");
	const sqlitePath = join(dir, "boot-fail.sqlite");
	let stoppedCount = 0;
	let failSecondBoot = false;
	const okSensor: IngressExtension = defineIngress({
		kind: "test.ok",
		configSchema: gitLocalConfigSchema,
		start: () => ({
			stop: () => {
				stoppedCount += 1;
				return Promise.resolve();
			},
		}),
	});
	const flakySensor: IngressExtension = defineIngress({
		kind: "test.flaky",
		configSchema: gitLocalConfigSchema,
		start: () => {
			if (failSecondBoot) {
				throw new Error("boom on boot rehydration");
			}
			return { stop: () => Promise.resolve() };
		},
	});
	const registry = createDefaultIngressRegistry().register(okSensor).register(flakySensor);
	const h1 = await openTestHost(
		{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("3f-1"), ingressRegistry: registry },
		ctx,
		scope,
	);
	await h1.deploy({
		workflowId: "wf-1",
		pnetSource: commitsPnet,
		bindings: {},
		ingress: [
			{ id: "s1", kind: "test.ok", source: "git_commit", config: { repoPath: "/tmp/a" } },
			{ id: "s2", kind: "test.flaky", source: "git_commit", config: { repoPath: "/tmp/b" } },
		],
	});
	await h1.start({ workflowId: "wf-1" });
	await h1.close(ctx);

	stoppedCount = 0;
	failSecondBoot = true;
	await expect(
		openTestHost(
			{ sqlitePath, clock, setTimer: clock.setTimer, nonce: createNonceSource("3f-2"), ingressRegistry: registry },
			ctx,
			scope,
		),
	).rejects.toThrow("boom on boot rehydration");
	expect(stoppedCount).toBe(1);
}

async function assertDistinctFsWatchSensorRequestIds(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const handlers = new Map<string, (name: string | null) => void>();
	const watchDirectory: WatchDirectory = (dir, onChange) => {
		handlers.set(dir, onChange);
		return () => undefined;
	};
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r2-3e"),
			watchDirectory,
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "dual-fs",
			pnetSource: savesPnet,
			bindings: {},
			ingress: [
				{ id: "s1", kind: "fs.watch", source: "save_a", config: { directory: "/tmp/dir-a", settleMs: 10 } },
				{ id: "s2", kind: "fs.watch", source: "save_b", config: { directory: "/tmp/dir-b", settleMs: 10 } },
			],
		});
		const inst = await host.start({ workflowId: "dual-fs" });
		handlers.get("/tmp/dir-a")?.("a.md");
		handlers.get("/tmp/dir-b")?.("b.md");
		clock.advance(10);
		await waitUntil(async () => {
			const snap = await host.snapshot(inst.instanceId);
			const m = snap?.state.marking;
			return m?.[placeId("SavesA")] !== undefined && m[placeId("SavesB")] !== undefined;
		});
		const snap = await host.snapshot(inst.instanceId);
		expect(snap?.state.marking[placeId("SavesA")]).toStrictEqual([{ file: "a.md", seq: 1 }]);
		expect(snap?.state.marking[placeId("SavesB")]).toStrictEqual([{ file: "b.md", seq: 1 }]);
	} finally {
		await host.close(ctx);
	}
}
