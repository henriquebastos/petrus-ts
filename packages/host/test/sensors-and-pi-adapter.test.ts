import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { operationId } from "@petrus/drivers";
import { placeId, transitionId } from "@petrus/petri-net";
import type { Committed } from "@petrus/runtime";
import { describe, expect, test } from "vitest";
import type { CommandRunner, IngressEmit, WatchDirectory } from "../src/index.ts";
import {
	asConversationId,
	createDefaultIngressRegistry,
	createIngressRegistry,
	createNodeShellRunner,
	createPiAgentPort,
	createWebhookRouter,
	defineIngress,
	fsWatchIngress,
	gitLocalIngress,
	nodeCommandRunner,
	openPetrusHost,
	openPetrusServer,
	signWebhookPayload,
	webhookHttpIngress,
} from "../src/index.ts";
import { agentThenHumanPnet, createNonceSource, createTestClock, ctx, makeTempDir } from "./helpers.ts";

async function flushMicrotasks(turns = 16): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

function fakeCommitted(requestId: string): Committed {
	return { ingress: { kind: "ingress", requestId, tokens: {}, at: 0 }, fired: [], reserved: [] };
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
		const emitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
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
			{ directory: "/tmp/watch", place: "Saves", suffix: ".md", settleMs: 100, requestIdPrefix: "md" },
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
		expect(emitted[0]).toStrictEqual({
			requestId: "md:b1:1",
			tokens: { [placeId("Saves")]: [{ file: "CHAT.MD", seq: 1 }] },
		});

		// Change arriving while emit 1 is still running triggers emit 2 once emit 1 completes
		fireChange("chat.md");
		clock.advance(100);
		expect(emitted).toHaveLength(1);
		releaseFirst?.();
		await flushMicrotasks();
		expect(emitted).toHaveLength(2);
		expect(emitted[1]?.requestId).toBe("md:b1:2");

		await handle.stop();
		expect(stopped).toBe(true);

		// Unit token mode + emitInitial + filename filter + null change name + ingress registry contracts
		const unitEmitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
		let fireUnit: (name: string | null) => void = () => undefined;
		const unitHandle = await fsWatchIngress.start(
			{ directory: "/tmp/u", place: "Tick", filename: "doc.md", emitInitial: true, tokenMode: "unit", settleMs: 10 },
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
		expect(unitEmitted[0]?.tokens).toStrictEqual({ [placeId("Tick")]: [null] });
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
			webhookHttpIngress.start({ path: "/wh", place: "P" }, emit, {
				clock,
				setTimer: clock.setTimer,
				bootId: "x",
				onError: () => undefined,
			}),
		).toThrow("requires registerWebhook");
	});

	test("webhook.http verifies HMAC-SHA256 on loopback server and extracts deterministic requestIds", async () => {
		const clock = createTestClock(2000);
		const engine = await openPetrusHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("wh") },
			ctx,
		);
		const webhooks = createWebhookRouter();
		const server = await openPetrusServer({ host: engine, port: 0, webhooks });
		const emitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
		const handle = await webhookHttpIngress.start(
			{
				path: "/webhooks/ci",
				place: "CiEvents",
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
		const emitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
		const handle = await gitLocalIngress.start(
			{ repoPath: "/tmp/demo-repo", repoId: "demo", ref: "HEAD", pollIntervalMs: 500 },
			(event) => {
				emitted.push(event);
				return Promise.resolve(fakeCommitted(event.requestId));
			},
			{ clock, setTimer: clock.setTimer, bootId: "b3", runCommand, onError: () => undefined },
		);

		await flushMicrotasks();
		expect(emitted).toStrictEqual([
			{ requestId: "commit:demo:1", tokens: { [placeId("Commits")]: [{ seq: 1, sha: "aaa111", base: "" }] } },
		]);

		// Second poll sees same sha -> emits nothing
		clock.advance(500);
		await flushMicrotasks();
		expect(emitted).toHaveLength(1);

		// Third poll sees new sha -> emits seq 2 with base = aaa111
		clock.advance(500);
		await flushMicrotasks();
		expect(emitted[1]).toStrictEqual({
			requestId: "commit:demo:2",
			tokens: { [placeId("Commits")]: [{ seq: 2, sha: "bbb222", base: "aaa111" }] },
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
		const emitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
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
		expect(emitted).toStrictEqual([
			{
				requestId: "commit:realrepo:1",
				tokens: { [placeId("Commits")]: [{ seq: 1, sha: expectedSha, base: "" }] },
			},
		]);
	});

	test("git.local tokenMode seq persists commit-meta and createNodeShellRunner injects PETRUS_* env vars", async () => {
		const clock = createTestClock(5000);
		const cursors = new Map<string, JsonValue>();
		const seqEmitted: { readonly requestId: string; readonly tokens: unknown }[] = [];
		const seqHandle = await gitLocalIngress.start(
			{ repoPath: "/tmp/seq-repo", repoId: "seqdemo", place: "Commits", tokenMode: "seq", pollIntervalMs: 500 },
			(event) => {
				seqEmitted.push(event);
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
		expect(seqEmitted).toStrictEqual([{ requestId: "commit:seqdemo:1", tokens: { [placeId("Commits")]: [1] } }]);
		expect(cursors.get("commit-meta:1")).toStrictEqual({ seq: 1, sha: "deadbeef1234", base: "" });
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
		const host = await openPetrusHost(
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
		const host = await openPetrusHost(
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
	emitted: readonly { readonly requestId: string; readonly tokens: unknown }[],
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
	const host3 = await openPetrusHost(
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
