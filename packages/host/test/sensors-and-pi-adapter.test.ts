import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, ROOT_CONVERSATION_ID, StorageRequestError } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { operationId, PendingOpsDoc } from "@petrus/drivers";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import type {
	AbortInput,
	PetrusHost,
	WorkflowVersionId,
	CommandRunner,
	IngressEmit,
	IngressEvent,
	ScopedDeliveryResult,
	WatchDirectory,
} from "../src/index.ts";
import {
	asConversationId,
	createAntigravityCliAgentPort,
	createDefaultIngressRegistry,
	createIngressRegistry,
	createNodeShellRunner,
	createPiAgentPort,
	createWebhookRouter,
	defineIngress,
	fsWatchIngress,
	gitCommitMetadataKey,
	gitCommitRequestId,
	gitCursorKey,
	gitLocalIngress,
	gitSensorScopeKey,
	nodeCommandRunner,
	signWebhookPayload,
	webhookHttpIngress,
	workflowExtensionName,
} from "../src/index.ts";
import {
	agentThenHumanPnet,
	createNonceSource,
	createTestClock,
	ctx,
	makeTempDir,
	openTestHost,
	openTestServer,
} from "./helpers.ts";

async function flushMicrotasks(turns = 16): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

function assertFirstFsSaveEvent(event: IngressEvent | undefined): void {
	expect(event?.requestId).toMatch(/^md:b1:\d+:1$/);
	expect(event?.events).toStrictEqual([
		{ transition: transitionId("fs_save"), result: { variant: "ok", value: { file: "CHAT.MD", seq: 1 } } },
	]);
}

function assertSecondFsSaveEvent(first: IngressEvent | undefined, second: IngressEvent | undefined): void {
	expect(second?.requestId).toMatch(/^md:b1:\d+:2$/);
	expect(second?.requestId).not.toBe(first?.requestId);
}

function fakeCommitted(_deliveryKey: string): ScopedDeliveryResult {
	return { kind: "applied", at: 0, firingIds: [] };
}

function createFakeModels(
	replyText: () => string,
	fail?: boolean,
): { readonly models: Models; readonly ref: { readonly provider: string; readonly modelId: string } } {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const step = (): AssistantMessage => {
		faux.appendResponses([step]);
		if (fail === true) {
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "simulated model failure" });
		}
		return fauxAssistantMessage(replyText());
	};
	faux.setResponses([step]);
	return { models, ref: { provider: model.provider, modelId: model.id } };
}

describe("Built-in IngressExtension sensors", () => {
	test("fs.watch debounces bursts, filters by filename/suffix, and queues changes during in-flight emit", async () => {
		const registry = createDefaultIngressRegistry();
		expect(registry.list().map((s) => s.kind)).toStrictEqual(["fs.watch", "webhook.http", "git.local"]);

		const clock = createTestClock(1000);
		let fireChange: (name: string | null) => void = () => undefined;
		let stopped = false;
		const watchDirectory: WatchDirectory = (_dir, onChange) => {
			fireChange = onChange;
			return () => {
				stopped = true;
			};
		};
		const emitted: IngressEvent[] = [];
		let releaseFirst: (() => void) | undefined;
		const emit: IngressEmit = async (event) => {
			emitted.push(event);
			if (emitted.length === 1) {
				await new Promise<void>((r) => {
					releaseFirst = r;
				});
			}
			return fakeCommitted(event.requestId);
		};

		const handle = await fsWatchIngress.start(
			{ directory: "/tmp/watch", source: "fs_save", suffix: ".md", settleMs: 100, requestIdPrefix: "md" },
			emit,
			{ clock, setTimer: clock.setTimer, bootId: "b1", watchDirectory, onError: () => undefined },
		);

		// Ignored non-.md file
		fireChange("notes.txt");
		clock.advance(200);
		expect(emitted).toHaveLength(0);

		// Burst of edits debounces to one emit after 100ms
		fireChange("chat.md");
		clock.advance(50);
		fireChange("CHAT.MD");
		clock.advance(50);
		expect(emitted).toHaveLength(0);
		clock.advance(50);
		expect(emitted).toHaveLength(1);
		assertFirstFsSaveEvent(emitted[0]);

		// Change arriving while emit 1 is still running triggers emit 2 once emit 1 completes
		fireChange("chat.md");
		clock.advance(100);
		expect(emitted).toHaveLength(1);
		releaseFirst?.();
		await flushMicrotasks();
		expect(emitted).toHaveLength(2);
		assertSecondFsSaveEvent(emitted[0], emitted[1]);

		await handle.stop();
		expect(stopped).toBe(true);

		// Unit token mode + emitInitial + filename filter + null change name + ingress registry contracts
		const unitEmitted: IngressEvent[] = [];
		let fireUnit: (name: string | null) => void = () => undefined;
		const unitHandle = await fsWatchIngress.start(
			{
				directory: "/tmp/u",
				source: "fs_tick",
				filename: "doc.md",
				emitInitial: true,
				tokenMode: "unit",
				settleMs: 10,
			},
			(ev) => {
				unitEmitted.push(ev);
				return Promise.resolve(fakeCommitted(ev.requestId));
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "u1",
				watchDirectory: (_d, onChange) => {
					fireUnit = onChange;
					return () => undefined;
				},
				onError: () => undefined,
			},
		);
		await flushMicrotasks();
		expect(unitEmitted).toHaveLength(1);
		expect(unitEmitted[0]?.events).toStrictEqual([
			{ transition: transitionId("fs_tick"), result: { variant: "done", value: null } },
		]);
		fireUnit("other.md");
		clock.advance(20);
		await flushMicrotasks();
		expect(unitEmitted).toHaveLength(1);
		fireUnit(null);
		clock.advance(20);
		await flushMicrotasks();
		expect(unitEmitted).toHaveLength(2);
		await unitHandle.stop();

		// Ingress registry & defineIngress validation errors
		expect(() =>
			defineIngress({ kind: "  ", configSchema: obj({}), start: () => ({ stop: () => Promise.resolve() }) }),
		).toThrow("non-empty");
		const custom = defineIngress({
			kind: "custom.ping",
			configSchema: obj({ name: str() }),
			start: () => ({ stop: () => Promise.resolve() }),
		});
		expect(() =>
			custom.start({ name: 123 }, emit, { clock, setTimer: clock.setTimer, bootId: "x", onError: () => undefined }),
		).toThrow("invalid config");
		const extended = registry.register(custom);
		expect(extended.get("custom.ping")).toBe(custom);
		expect(() => extended.register(custom)).toThrow("duplicate ingress");
		expect(() => createIngressRegistry([custom, custom])).toThrow("duplicate ingress");

		const router = createWebhookRouter();
		const unreg = router.register("hooks/test/", () => Promise.resolve({ status: 200, body: { ok: true } }));
		expect(router.paths()).toStrictEqual(["/hooks/test"]);
		expect(() => router.register("/hooks/test", () => Promise.resolve({ status: 200, body: { ok: true } }))).toThrow(
			"already registered",
		);
		unreg();
		expect(router.paths()).toStrictEqual([]);
		expect(() =>
			webhookHttpIngress.start({ path: "/wh", source: "wh_in" }, emit, {
				clock,
				setTimer: clock.setTimer,
				bootId: "x",
				onError: () => undefined,
			}),
		).toThrow("requires registerWebhook");
	});

	test("webhook.http verifies HMAC-SHA256 on loopback server and extracts deterministic requestIds", async () => {
		const clock = createTestClock(2000);
		const engine = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("wh") },
			ctx,
		);
		const webhooks = createWebhookRouter();
		const server = await openTestServer({ host: engine, port: 0, webhooks });
		const emitted: IngressEvent[] = [];
		const handle = await webhookHttpIngress.start(
			{
				path: "/webhooks/ci",
				source: "ci_event",
				secret: "top-secret",
				requestIdHeader: "x-delivery-id",
				requestIdField: "meta.id",
			},
			(event) => {
				emitted.push(event);
				return Promise.resolve(fakeCommitted(event.requestId));
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "b2",
				registerWebhook: webhooks.register,
				onError: () => undefined,
			},
		);
		try {
			const baseUrl = server.url ?? "";
			const payload = Buffer.from(JSON.stringify({ meta: { id: "run-42" }, status: "passed" }), "utf8");
			await assertWebhookScenarios(baseUrl, payload, emitted);
		} finally {
			await handle.stop();
			await server.close();
			await engine.close(ctx);
		}
	});

	test("git.local watches refs deterministically and emits Commits({ seq, sha, base }) under commit:<repo>:<seq>", async () => {
		const clock = createTestClock(3000);
		const shas = ["aaa111", "aaa111", "bbb222"];
		let callCount = 0;
		const runCommand: CommandRunner = () => {
			const sha = shas[Math.min(callCount, shas.length - 1)] ?? "bbb222";
			callCount += 1;
			return Promise.resolve({ exitCode: 0, stdout: `${sha}\n`, stderr: "" });
		};
		const emitted: IngressEvent[] = [];
		const handle = await gitLocalIngress.start(
			{ repoPath: "/tmp/demo-repo", repoId: "demo", ref: "HEAD", pollIntervalMs: 500 },
			(event) => {
				emitted.push(event);
				return Promise.resolve(fakeCommitted(event.requestId));
			},
			{ clock, setTimer: clock.setTimer, bootId: "b3", runCommand, onError: () => undefined },
		);

		const demoScope = gitSensorScopeKey("demo", "HEAD");
		await flushMicrotasks();
		expect(emitted).toStrictEqual([
			{
				requestId: gitCommitRequestId(demoScope, 1),
				events: [
					{
						transition: transitionId("git_commit"),
						result: { variant: "ok", value: { seq: 1, sha: "aaa111", base: "" } },
					},
				],
				contentKey: { seq: 1, sha: "aaa111", base: "" },
				cursor: {
					key: gitCursorKey("demo", "HEAD"),
					value: { lastSha: "aaa111", seq: 1 },
					clearPendingMatching: { lastSha: "", seq: 0, pending: { seq: 1, sha: "aaa111", base: "" } },
				},
			},
		]);

		// Second poll sees same sha -> emits nothing
		clock.advance(500);
		await flushMicrotasks();
		expect(emitted).toHaveLength(1);

		// Third poll sees new sha -> emits seq 2 with base = aaa111
		clock.advance(500);
		await flushMicrotasks();
		expect(emitted[1]).toStrictEqual({
			requestId: gitCommitRequestId(demoScope, 2),
			events: [
				{
					transition: transitionId("git_commit"),
					result: { variant: "ok", value: { seq: 2, sha: "bbb222", base: "aaa111" } },
				},
			],
			contentKey: { seq: 2, sha: "bbb222", base: "aaa111" },
			cursor: {
				key: gitCursorKey("demo", "HEAD"),
				value: { lastSha: "bbb222", seq: 2 },
				clearPendingMatching: { lastSha: "aaa111", seq: 1, pending: { seq: 2, sha: "bbb222", base: "aaa111" } },
			},
		});

		await handle.stop();

		// emitInitial: false suppresses initial commit and only emits subsequent changes; error path reports to onError
		const errors: unknown[] = [];
		const seqShas = ["s1", "s2"];
		let idx = 0;
		const emitted2: { readonly requestId: string }[] = [];
		const handle2 = await gitLocalIngress.start(
			{ repoPath: "/tmp/r2", emitInitial: false, pollIntervalMs: 100 },
			(ev) => {
				emitted2.push(ev);
				return Promise.resolve(fakeCommitted(ev.requestId));
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "g2",
				runCommand: () => {
					const cur = seqShas[idx];
					idx += 1;
					if (cur === undefined) {
						return Promise.resolve({ exitCode: 128, stdout: "", stderr: "not a git repo" });
					}
					return Promise.resolve({ exitCode: 0, stdout: `${cur}\n`, stderr: "" });
				},
				onError: (err) => {
					errors.push(err);
				},
			},
		);
		await flushMicrotasks();
		expect(emitted2).toHaveLength(0);
		clock.advance(100);
		await flushMicrotasks();
		expect(emitted2).toHaveLength(1);
		clock.advance(100);
		await flushMicrotasks();
		expect(errors).toHaveLength(1);
		await handle2.stop();

		// nodeCommandRunner non-zero exit code
		const badGit = await nodeCommandRunner("git", ["rev-parse", "NON_EXISTENT_REF_XYZ"], { cwd: "/tmp" });
		expect(badGit.exitCode).not.toBe(0);
	});

	test("git.local runs real git rev-parse against a temporary local git repo", async () => {
		const dir = makeTempDir("petrus-git-");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "README.md"), "hello\n");
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
		const expectedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

		const clock = createTestClock(4000);
		const emitted: IngressEvent[] = [];
		const handle = await gitLocalIngress.start(
			{ repoPath: dir, repoId: "realrepo", pollIntervalMs: 60_000 },
			(event) => {
				emitted.push(event);
				return Promise.resolve(fakeCommitted(event.requestId));
			},
			{ clock, setTimer: clock.setTimer, bootId: "b4", onError: () => undefined },
		);
		await new Promise((r) => setTimeout(r, 150));
		await handle.stop();
		const realScope = gitSensorScopeKey("realrepo", "HEAD");
		expect(emitted).toStrictEqual([
			{
				requestId: gitCommitRequestId(realScope, 1),
				events: [
					{
						transition: transitionId("git_commit"),
						result: { variant: "ok", value: { seq: 1, sha: expectedSha, base: "" } },
					},
				],
				contentKey: { seq: 1, sha: expectedSha, base: "" },
				cursor: {
					key: gitCursorKey("realrepo", "HEAD"),
					value: { lastSha: expectedSha, seq: 1 },
					clearPendingMatching: { lastSha: "", seq: 0, pending: { seq: 1, sha: expectedSha, base: "" } },
				},
			},
		]);
	});

	test("git.local tokenMode seq persists commit-meta and createNodeShellRunner injects PETRUS_* env vars", async () => {
		const clock = createTestClock(5000);
		const cursors = new Map<string, JsonValue>();
		const seqEmitted: IngressEvent[] = [];
		const seqHandle = await gitLocalIngress.start(
			{ repoPath: "/tmp/seq-repo", repoId: "seqdemo", source: "git_commit", tokenMode: "seq", pollIntervalMs: 500 },
			(event) => {
				seqEmitted.push(event);
				if (event.cursor !== undefined) {
					cursors.set(event.cursor.key, event.cursor.value);
				}
				if (event.metadata !== undefined) {
					for (const [k, v] of Object.entries(event.metadata)) {
						cursors.set(k, v);
					}
				}
				return Promise.resolve(fakeCommitted(event.requestId));
			},
			{
				clock,
				setTimer: clock.setTimer,
				bootId: "b-seq",
				runCommand: () => Promise.resolve({ exitCode: 0, stdout: "deadbeef1234\n", stderr: "" }),
				readCursor: (key) => Promise.resolve(cursors.get(key)),
				writeCursor: (key, value) => {
					cursors.set(key, value);
					return Promise.resolve();
				},
				onError: () => undefined,
			},
		);
		await flushMicrotasks();
		const seqScope = gitSensorScopeKey("seqdemo", "HEAD");
		expect(seqEmitted).toStrictEqual([
			{
				requestId: gitCommitRequestId(seqScope, 1),
				events: [{ transition: transitionId("git_commit"), result: { variant: "ok", value: 1 } }],
				contentKey: { seq: 1, sha: "deadbeef1234", base: "" },
				cursor: {
					key: gitCursorKey("seqdemo", "HEAD"),
					value: { lastSha: "deadbeef1234", seq: 1 },
					clearPendingMatching: { lastSha: "", seq: 0, pending: { seq: 1, sha: "deadbeef1234", base: "" } },
				},
				metadata: { [gitCommitMetadataKey(seqScope, 1)]: { seq: 1, sha: "deadbeef1234", base: "" } },
			},
		]);
		expect(cursors.get(gitCommitMetadataKey(seqScope, 1))).toStrictEqual({
			seq: 1,
			sha: "deadbeef1234",
			base: "",
		});
		await seqHandle.stop();

		const shellRes = await createNodeShellRunner().run({
			instanceId: asConversationId(17),
			operationId: operationId("publish/3"),
			transition: transitionId("gate.publish"),
			binding: {},
			command: process.execPath,
			args: [
				"-e",
				"console.log([process.env.PETRUS_INSTANCE_ID, process.env.PETRUS_OPERATION_ID, process.env.PETRUS_TRANSITION].join('|'))",
			],
			timeoutMs: 5_000,
			signal: new AbortController().signal,
		});
		expect(shellRes.exitCode).toBe(0);
		expect(shellRes.stdout.trim()).toBe("17|publish/3|gate.publish");
	});
});

describe("Pi Coding Agent adapter (piAgentPort)", () => {
	test("submits input with notify and settles agent transition automatically via SubmissionSettled", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(60_000);
		const { models, ref } = createFakeModels(() =>
			JSON.stringify({ variant: "ok", value: null, summary: "PR reviewed cleanly" }),
		);
		const piPort = createPiAgentPort({
			defaultAgent: { model: ref },
		});
		const host = await openTestHost(
			{
				storage,
				models,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("pi"),
				agentPort: piPort,
				extraExtensions: [piPort.extension],
			},
			ctx,
		);
		piPort.attach(host.harness);
		try {
			await host.deploy({
				workflowId: "review",
				pnetSource: agentThenHumanPnet,
				bindings: {
					review: { driver: "agent", config: { prompt: "Review {{x}}" } },
					approve: { driver: "human", config: { prompt: "Approve {{x}}" } },
				},
			});
			const inst = await host.start({ workflowId: "review", initialTokens: { [placeId("incoming")]: ["pr-1"] } });
			await host.waitUntilQuiescent(ctx);

			// Agent transition should have been settled automatically via Pi SubmissionSettled -> now waiting at human approve!
			const inbox = await host.inbox();
			expect(inbox.pendingOps).toHaveLength(1);
			expect(inbox.pendingOps[0]).toMatchObject({ kind: "human" });

			const snap = await host.snapshot(inst.instanceId);
			expect(snap).toMatchObject({ inFlight: [{ transition: "approve" }] });
		} finally {
			await host.close();
		}
	});

	test("routes unanswered Pi submission to err variant via SubmissionSettled", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(70_000);
		const { models, ref } = createFakeModels(() => "", true);
		const piPort = createPiAgentPort({
			defaultAgent: { model: ref },
			errorVariant: "err",
		});
		const host = await openTestHost(
			{
				storage,
				models,
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("pi-err"),
				agentPort: piPort,
				extraExtensions: [piPort.extension],
			},
			ctx,
		);
		piPort.attach(host.harness);
		try {
			await host.deploy({
				workflowId: "review",
				pnetSource: agentThenHumanPnet,
				bindings: {
					review: { driver: "agent", config: { prompt: "Review {{x}}" } },
					approve: { driver: "human", config: { prompt: "Approve {{x}}" } },
				},
			});
			const inst = await host.start({ workflowId: "review", initialTokens: { [placeId("incoming")]: ["pr-2"] } });
			await host.waitUntilQuiescent(ctx);

			const snap = await host.snapshot(inst.instanceId);
			expect(snap?.state.marking[placeId("rejected")]).toStrictEqual(["pr-2"]);
			await exercisePiPortDedupAndSend(clock);
		} finally {
			await host.close();
		}
	});
});

async function assertWebhookScenarios(
	baseUrl: string,
	payload: Buffer,
	emitted: readonly IngressEvent[],
): Promise<void> {
	const payloadBody = payload.toString("utf8");
	const badRes = await fetch(`${baseUrl}/webhooks/ci`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
		body: payloadBody,
	});
	expect(badRes.status).toBe(401);

	const sig = signWebhookPayload("top-secret", payload);
	const okRes = await fetch(`${baseUrl}/webhooks/ci`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-hub-signature-256": sig, "x-delivery-id": "deliv-1" },
		body: payloadBody,
	});
	expect(okRes.status).toBe(200);
	expect(emitted[0]?.requestId).toBe("deliv-1");

	const fieldRes = await fetch(`${baseUrl}/webhooks/ci`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-hub-signature-256": sig },
		body: payloadBody,
	});
	expect(fieldRes.status).toBe(200);
	expect(emitted[1]?.requestId).toBe("run-42");

	const rawBadText = "{bad json";
	const rawBad = Buffer.from(rawBadText, "utf8");
	expect(
		(
			await fetch(`${baseUrl}/webhooks/ci`, {
				method: "POST",
				headers: { "x-hub-signature-256": signWebhookPayload("top-secret", rawBad) },
				body: rawBadText,
			})
		).status,
	).toBe(400);

	const hashBody = Buffer.from(JSON.stringify({ status: "ok" }), "utf8");
	expect(
		(
			await fetch(`${baseUrl}/webhooks/ci`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-hub-signature-256": signWebhookPayload("top-secret", hashBody),
				},
				body: hashBody,
			})
		).status,
	).toBe(200);
	expect(emitted[2]?.requestId).toMatch(/^webhook:\/webhooks\/ci:[0-9a-f]{16}$/);
}

async function exercisePiPortDedupAndSend(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const unattached = createPiAgentPort();
	await expect(
		unattached.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-x"), new AbortController().signal),
	).rejects.toThrow("not attached");

	const { models: plainModels, ref: plainRef } = createFakeModels(() => "plain text review summary");
	const profiledPort = createPiAgentPort({
		profiles: { "pr-reviewer": { model: plainRef } },
		defaultVariant: "ok",
	});
	const host3 = await openTestHost(
		{
			storage: new MemoryStorage(),
			models: plainModels,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("pi-plain"),
			agentPort: profiledPort,
			extraExtensions: [profiledPort.extension],
		},
		ctx,
	);
	profiledPort.attach(host3.harness);
	try {
		const ac = new AbortController();
		const h1 = await profiledPort.spawn(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-dedup"),
				transition: transitionId("review"),
				binding: {},
				prompt: "first",
				allowedVariants: ["ok", "err"],
				profile: "pr-reviewer",
			},
			ac.signal,
		);
		expect(
			await profiledPort.findByOperationId(ROOT_CONVERSATION_ID, operationId("op-dedup"), ac.signal),
		).toStrictEqual(h1);
		const h2 = await profiledPort.send(
			{
				instanceId: ROOT_CONVERSATION_ID,
				operationId: operationId("op-send"),
				transition: transitionId("review"),
				binding: {},
				prompt: "follow-up",
				allowedVariants: ["ok", "err"],
				conversationId: h1.conversationId,
			},
			ac.signal,
		);
		expect(h2.conversationId).toBe(h1.conversationId);
		await host3.waitUntilQuiescent(ctx);
	} finally {
		await host3.close();
	}
}

const resumeReview = {
	workflowId: "review",
	pnetSource: agentThenHumanPnet,
	bindings: {
		review: { driver: "agent", config: { prompt: "Review {{x}}" } },
		approve: { driver: "human", config: { prompt: "Approve {{x}}" } },
	},
};
const queuedReview = { workflowId: "review", initialTokens: { [placeId("incoming")]: ["pr-1"] } };

test("restart reads the committed external binding before attempting another command", async () => {
	const clock = createTestClock();
	const options = { clock, setTimer: clock.setTimer, sqlitePath: join(makeTempDir("resume-command-"), "run.db") };
	let calls = 0;
	const runCommand: CommandRunner = () =>
		Promise.resolve({ exitCode: 0, stdout: "external-" + String(++calls), stderr: "" });
	const port = createAntigravityCliAgentPort({ runCommand });
	const first = await openTestHost({
		...options,
		agentPort: port,
		autoResume: false,
		nonce: createNonceSource("first"),
	});
	port.attach(first.harness);
	await first.deploy(resumeReview);
	const { instanceId } = await first.start(queuedReview);
	// The command returned and its binding committed, but the dispatch task has not recorded the result.
	await port.spawn(
		{
			instanceId,
			operationId: operationId("review/1"),
			transition: transitionId("review"),
			binding: { x: "pr-1" },
			prompt: "Review pr-1",
			allowedVariants: ["ok", "err"],
		},
		new AbortController().signal,
	);
	await first.close();
	const second = await openTestHost({
		...options,
		agentPort: createAntigravityCliAgentPort({ runCommand }),
		nonce: createNonceSource("second"),
	});
	await second.waitUntilQuiescent(ctx);
	expect(calls).toBe(1);
	expect((await second.inbox()).pendingOps).toMatchObject([{ instanceId, conversationId: "external-1" }]);
});

test("restart attaches the Pi adapter before a queued review dispatch runs", async () => {
	const clock = createTestClock();
	let calls = 0;
	const { models, ref } = createFakeModels(() => {
		calls++;
		return JSON.stringify({ variant: "ok", value: null });
	});
	const options = { clock, models, setTimer: clock.setTimer, sqlitePath: join(makeTempDir("resume-pi-"), "run.db") };
	const port = createPiAgentPort({ defaultAgent: { model: ref } });
	const first = await openTestHost({
		...options,
		agentPort: port,
		extraExtensions: [port.extension],
		autoResume: false,
		nonce: createNonceSource("first"),
	});
	await first.deploy(resumeReview);
	const { instanceId } = await first.start(queuedReview);
	await first.close();
	const fresh = createPiAgentPort({ defaultAgent: { model: ref } });
	const second = await openTestHost({
		...options,
		agentPort: fresh,
		extraExtensions: [fresh.extension],
		nonce: createNonceSource("second"),
	});
	await second.waitUntilQuiescent(ctx);
	expect(calls).toBe(1);
	expect((await second.inbox()).pendingOps).toMatchObject([{ instanceId, transition: "approve" }]);
});

test("a Pi response cannot settle a different instance with the same operation ID", async () => {
	const clock = createTestClock();
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const started = Promise.withResolvers<undefined>();
	const next = Promise.withResolvers<undefined>();
	const reply = Promise.withResolvers<AssistantMessage>();
	const other = Promise.withResolvers<AssistantMessage>();
	faux.setResponses([
		() => {
			started.resolve(undefined);
			return reply.promise;
		},
		() => {
			next.resolve(undefined);
			return other.promise;
		},
	]);
	const port = createPiAgentPort({ defaultAgent: { model: { provider: model.provider, modelId: model.id } } });
	const host = await openTestHost({
		storage: new MemoryStorage(),
		models,
		clock,
		setTimer: clock.setTimer,
		agentPort: port,
		extraExtensions: [port.extension],
		nonce: createNonceSource("routing"),
	});
	port.attach(host.harness);
	await host.deploy(resumeReview);
	const first = await host.start(queuedReview);
	await started.promise;
	const second = await host.start({ workflowId: "review", initialTokens: { [placeId("incoming")]: ["pr-2"] } });
	await next.promise;
	try {
		await host.harness.commit(async (tx) => {
			const source = await tx.doc(PendingOpsDoc, first.instanceId);
			const target = await tx.doc(PendingOpsDoc, second.instanceId);
			const a = source.ops["review/1"];
			const b = target.ops["review/1"];
			if (!a || !b) throw new Error("missing review");
			a.taskId = b.taskId;
		}, ctx);
		reply.resolve(fauxAssistantMessage(JSON.stringify({ variant: "ok" })));
		await expect
			.poll(
				async () =>
					(await host.harness.inspect(ctx)).tasks.filter(({ record }) => record.kind.includes("bridge")).length,
			)
			.toBe(1);
	} finally {
		other.resolve(fauxAssistantMessage(JSON.stringify({ variant: "err" })));
	}
	await host.waitUntilQuiescent(ctx);
	expect((await host.snapshot(second.instanceId))?.state.marking).toStrictEqual({ rejected: ["pr-2"] });
	expect((await host.inbox()).brokenInstances).toMatchObject([{ instanceId: first.instanceId }]);
});

test.each(["defer", "approve"])("Pi validates the result colour before accepting %s", async (value) => {
	const clock = createTestClock();
	const { models, ref } = createFakeModels(() => JSON.stringify({ variant: "ok", value }));
	const port = createPiAgentPort({ defaultAgent: { model: ref } });
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		models,
		setTimer: clock.setTimer,
		nonce: createNonceSource("typed"),
		agentPort: port,
		extraExtensions: [port.extension],
	});
	const pnetSource = agentThenHumanPnet
		.replace("colour Item", 'colour Decision = "approve" | "reject"\ncolour Item')
		.replace("variant ok:", "variant ok(decision: Decision):");
	await host.deploy({ ...resumeReview, pnetSource });
	const { instanceId } = await host.start(queuedReview);
	await host.waitUntilQuiescent(ctx);
	if (value === "defer") {
		const receipt = await host.settle({
			instanceId,
			operationId: "review/1",
			result: { variant: "ok", value: "approve" },
		});
		expect(receipt.status).toBe("delivered");
		await host.waitUntilQuiescent(ctx);
	}
	expect((await host.inbox()).pendingOps).toMatchObject([{ instanceId, transition: "approve" }]);
});

test("an attached Harness takes precedence over a getter waiting for host startup", async () => {
	const clock = createTestClock();
	const port = createPiAgentPort({
		harness: () => {
			throw new Error("host not returned yet");
		},
	});
	const host = await openTestHost({
		storage: new MemoryStorage(),
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("getter"),
		agentPort: port,
		extraExtensions: [port.extension],
	});
	await expect(
		port.findByOperationId(ROOT_CONVERSATION_ID, operationId("unknown"), new AbortController().signal),
	).resolves.toBeUndefined();
	await host.close();
});

test("a deadline cannot enable paused scheduling on reopen", async () => {
	const clock = createTestClock();
	let calls = 0;
	const runCommand: CommandRunner = () =>
		Promise.resolve({ exitCode: 0, stdout: "external-" + String(++calls), stderr: "" });
	const options = { clock, setTimer: clock.setTimer, sqlitePath: join(makeTempDir("deadline-"), "run.db") };
	const first = await openTestHost({
		...options,
		agentPort: createAntigravityCliAgentPort({ runCommand }),
		nonce: createNonceSource("deadline"),
	});
	await first.deploy(resumeReview);
	await first.start(queuedReview);
	await first.waitUntilQuiescent(ctx);
	expect(calls).toBe(1);
	const deadline = first.harness.wake().at;
	if (deadline === undefined) throw new Error("missing agent deadline");
	await first.close();
	const host = await openTestHost({
		...options,
		agentPort: createAntigravityCliAgentPort({ runCommand }),
		autoResume: false,
		nonce: createNonceSource("paused"),
	});
	await host.start(queuedReview);
	clock.moveTo(deadline + 1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect((await host.harness.inspect(ctx)).scheduling).toBe("paused");
	expect(calls).toBe(1);
	host.harness.resume();
	await host.waitUntilQuiescent(ctx);
	expect(calls).toBe(2);
});

async function resolveOrphan(
	host: PetrusHost,
	operation: AbortInput,
	versionId: WorkflowVersionId,
	immediate: boolean,
): Promise<void> {
	const resolution = { ...operation, result: { variant: "err", value: null } };
	let resolved = false;
	const workflow = host.registry.snapshot().extension(workflowExtensionName(versionId));
	if (!workflow) throw new Error("missing workflow");
	host.registry.uninstall(workflow);
	try {
		await expect(host.abort(operation)).rejects.toThrow("Cannot withdraw queued agent submission");
		if (immediate) {
			resolved = await host.resolve(resolution).then(
				() => true,
				(error: unknown) => {
					expect(error).toBeInstanceOf(Error);
					expect(String(error)).toContain("has not ended");
					return false;
				},
			);
		}
		if (!resolved) await expect.poll(async () => (await host.inbox()).faultedOps).toHaveLength(1);
	} finally {
		host.registry.install(workflow);
	}
	if (!resolved) await host.resolve(resolution);
}

test.each(["abort", "orphan", "orphan race", "withdrawal error", "timeout"])(
	"a queued Pi submission cannot run after %s and archive",
	async (reason) => {
		const clock = createTestClock();
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const started = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<AssistantMessage>();
		let extra = 0;
		faux.setResponses([
			() => {
				started.resolve(undefined);
				return release.promise;
			},
			() => {
				extra++;
				return fauxAssistantMessage("second");
			},
		]);
		const port = createPiAgentPort();
		const fail = reason.startsWith("orphan") ? 2 : Number(reason === "withdrawal error");
		let attempts = 0;
		const host = await openTestHost({
			storage: new MemoryStorage(),
			models,
			clock,
			setTimer: clock.setTimer,
			agentPort: {
				...port,
				withdrawQueued: async (id, op) => {
					if (++attempts <= fail) throw new StorageRequestError("binding read failed");
					await port.withdrawQueued?.(id, op);
				},
			},
			extraExtensions: [port.extension],
			nonce: createNonceSource("shared"),
		});
		const shared = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		await shared.configure({ model: { provider: model.provider, modelId: model.id } }, ctx);
		const first = await shared.submit({ type: "input", content: "Hold the conversation." }, ctx);
		await started.promise;
		try {
			const config = {
				prompt: "Review {{x}}",
				conversationId: String(shared.id),
				abortVariant: "err",
				timeoutVariant: "err",
				timeoutMs: 2000,
			};
			await host.deploy({
				...resumeReview,
				bindings: { ...resumeReview.bindings, review: { driver: "agent", config } },
			});
			const { instanceId, versionId } = await host.start(queuedReview);
			await expect
				.poll(async () =>
					(await host.harness.inspect(ctx)).submissions.filter((s) => s.conversationId === shared.id),
				)
				.toHaveLength(2);
			const operation = { instanceId, operationId: "review/1" };
			if (reason.startsWith("orphan")) {
				await resolveOrphan(host, operation, versionId, reason === "orphan race");
				expect(attempts).toBeGreaterThanOrEqual(3);
			} else if (reason === "timeout") clock.advance(2001);
			else await host.abort(operation);
			await expect
				.poll(async () => (await host.snapshot(instanceId))?.state.marking)
				.toStrictEqual({ rejected: ["pr-1"] });
			await host.archive(instanceId);
		} finally {
			release.resolve(fauxAssistantMessage("first"));
		}
		await host.waitUntilQuiescent(ctx);
		expect((await first.wait(ctx)).status).toBe("done");
		await shared.waitForIdle(ctx);
		expect(extra).toBe(0);
	},
);

test("a Pi answer survives temporary removal of the workflow worker", async () => {
	const clock = createTestClock();
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const started = Promise.withResolvers<undefined>();
	const reply = Promise.withResolvers<AssistantMessage>();
	faux.setResponses([
		() => {
			started.resolve(undefined);
			return reply.promise;
		},
	]);
	const port = createPiAgentPort({ defaultAgent: { model: { provider: model.provider, modelId: model.id } } });
	const host = await openTestHost({
		storage: new MemoryStorage(),
		models,
		clock,
		setTimer: clock.setTimer,
		agentPort: port,
		extraExtensions: [port.extension],
		nonce: createNonceSource("worker"),
	});
	await host.deploy(resumeReview);
	const { instanceId, versionId } = await host.start(queuedReview);
	await started.promise;
	const workflow = host.registry.snapshot().extension(workflowExtensionName(versionId));
	if (workflow === undefined) throw new Error("missing workflow extension");
	host.registry.uninstall(workflow);
	try {
		reply.resolve(fauxAssistantMessage(JSON.stringify({ variant: "ok" })));
		await expect
			.poll(async () =>
				(await host.harness.inspect(ctx)).tasks.filter(({ record }) => record.kind.includes("bridge")),
			)
			.toHaveLength(0);
	} finally {
		host.registry.install(workflow);
	}
	await host.waitUntilQuiescent(ctx);
	expect((await host.inbox()).pendingOps).toMatchObject([{ instanceId, transition: "approve" }]);
});

class CatalogBootStorage extends MemoryStorage {
	onCatalogRead = (): void => undefined;
	override findDocument(
		...args: Parameters<MemoryStorage["findDocument"]>
	): ReturnType<MemoryStorage["findDocument"]> {
		if (args[0].kind === "petrus.host.workflow-catalog") this.onCatalogRead();
		return super.findDocument(...args);
	}
	override close(): Promise<void> {
		return Promise.resolve();
	}
}

test("the host arms no Durable deadline before it reads the workflow catalog", async () => {
	const clock = createTestClock();
	const storage = new CatalogBootStorage();
	const runCommand: CommandRunner = () => Promise.resolve({ exitCode: 0, stdout: "external", stderr: "" });
	const options = { clock, setTimer: clock.setTimer, storage };
	const first = await openTestHost({
		...options,
		agentPort: createAntigravityCliAgentPort({ runCommand }),
		nonce: createNonceSource("deadline"),
	});
	await first.deploy(resumeReview);
	await first.start(queuedReview);
	await first.waitUntilQuiescent(ctx);
	expect(first.harness.wake().at).toBeDefined();
	await first.close();
	let beforeCatalog: number | undefined;
	storage.onCatalogRead = () => {
		beforeCatalog ??= clock.pendingCount();
	};
	const second = await openTestHost({
		...options,
		agentPort: createAntigravityCliAgentPort({ runCommand }),
		nonce: createNonceSource("reopened"),
	});
	expect(beforeCatalog).toBe(0);
	expect(clock.pendingCount()).toBeGreaterThan(0);
	await second.close();
});
