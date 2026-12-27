import { request as httpRequest } from "node:http";
import { join } from "node:path";
import type { Reference } from "@earendil-works/chord";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { arr, int, obj, str, unknown } from "@earendil-works/pi-schema";
import { scriptedAgentPort } from "@petrus/drivers";
import type { LiveMessage } from "@petrus/net-view-model";
import { placeId, transitionId } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import {
	asConversationId,
	createLiveFrameManager,
	createPetrusClient,
	createPetrusFacet,
	createWebhookRouter,
	jsonValueSchema,
	PetrusHostContract,
	PetrusHostKind,
	PetrusLiveContract,
} from "../src/index.ts";
import {
	agentThenHumanPnet,
	createNonceSource,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	openTestHost,
	openTestServer,
	parseWith,
	pureOrderPnet,
} from "./helpers.ts";

const deployedSchema = obj({ versionId: str() }, { open: true });
const startedSchema = obj({ instanceId: int() }, { open: true });
const inboxOpsSchema = obj({ pendingOps: arr(obj({ operationId: str() }, { open: true })) }, { open: true });
const snapshotPublishedSchema = obj(
	{ state: obj({ marking: obj({ published: arr(jsonValueSchema) }, { open: true }) }, { open: true }) },
	{ open: true },
);
const listSchema = arr(unknown());

type TestPrincipal = { readonly kind: "test"; readonly id: string };

describe("On-demand followLog 30s idle teardown", () => {
	test("starts followLog on first subscriber, cancels teardown on reconnect, and stops 30s after last disconnect", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(5_000);
		const host = await openTestHost(
			{ storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("live"), liveIdleMs: 30_000 },
			ctx,
		);
		try {
			await host.deploy({
				workflowId: "gate",
				pnetSource: humanGatePnet,
				bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
			});
			const inst = await host.start({ workflowId: "gate", initialTokens: { [placeId("pending")]: ["ord-1"] } });
			await host.waitUntilQuiescent(ctx);

			// Inactive before any viewer subscribes.
			expect(host.liveSessionCount()).toBe(0);

			const seenA: LiveMessage[] = [];
			const unsubA = host.liveFrames(inst.instanceId, (msg) => {
				seenA.push(msg);
			});
			expect(host.liveSessionCount()).toBe(1);
			expect(seenA.length).toBeGreaterThanOrEqual(1);
			const initialSnapshot = seenA[0];
			expect(initialSnapshot?.type).toBe("recording");
			if (initialSnapshot?.type === "recording") {
				expect(initialSnapshot.recording.nodes.find((node) => node.name === "approve")?.variants).toStrictEqual([
					"publish",
					"hold",
				]);
			}

			// Deliver another source event -> follower wakes and emits incremental frames.
			await host.deliver({
				instanceId: inst.instanceId,
				deliveryKey: "second",
				events: [{ transition: transitionId("arrive"), result: { variant: "ok", value: "ord-2" } }],
			});
			await host.waitUntilQuiescent(ctx);
			await new Promise((r) => setTimeout(r, 20));
			expect(seenA.some((m) => m.type === "recording" || m.type === "frames")).toBe(true);

			// Disconnect last subscriber -> arms 30s idle timer (still alive at 20s).
			unsubA();
			expect(host.liveSessionCount()).toBe(1);
			clock.advance(20_000);
			expect(host.liveSessionCount()).toBe(1);

			// Reconnect before 30s -> cancels idle timer!
			const seenB: LiveMessage[] = [];
			const unsubB = host.liveFrames(inst.instanceId, (msg) => {
				seenB.push(msg);
			});
			clock.advance(20_000);
			expect(host.liveSessionCount()).toBe(1);

			// Now disconnect and let full 30s elapse -> follower stops!
			unsubB();
			// Double unsubscribe is a safe no-op.
			unsubB();
			clock.advance(29_999);
			expect(host.liveSessionCount()).toBe(1);
			clock.advance(1);
			expect(host.liveSessionCount()).toBe(0);

			// Unknown instance emits failed message; manager handles stopAll and throwing listeners safely.
			const directEvents: LiveMessage[] = [];
			const manager = createLiveFrameManager({
				setTimer: clock.setTimer,
				resolveTarget: () => undefined,
			});
			const stopUnknown = manager.subscribe("9999", (msg) => {
				directEvents.push(msg);
			});
			expect(directEvents).toStrictEqual([{ type: "failed", message: "unknown instance 9999" }]);
			expect(manager.hasSession("9999")).toBe(false);
			stopUnknown();
			manager.stopAll();
			const afterStop = manager.subscribe("9999", () => {
				throw new Error("should not run");
			});
			afterStop();
		} finally {
			await host.close();
		}
	});
});

describe("Chord v2 Facet (PetrusHostContract + PetrusLiveContract)", () => {
	test("mounts cleanly on a Chord host and serves commands, reactive inbox, and live frames over a Chord link", async () => {
		const storage = new MemoryStorage();
		const clock = createTestClock(10_000);
		const engine = await openTestHost(
			{ storage, clock, setTimer: clock.setTimer, nonce: createNonceSource("chord") },
			ctx,
		);
		const [serverLink, clientLink] = memoryLinkPair();
		const errors: unknown[] = [];
		const serverHost = createHost<TestPrincipal>({
			address: PetrusHostKind({ hostId: "main" }),
			principal: { kind: "test", id: "server" },
			onError: (err) => {
				errors.push(err);
			},
		});
		const clientHost = createHost<TestPrincipal>({
			principal: { kind: "test", id: "pi-client" },
			onError: (err) => {
				errors.push(err);
			},
		});
		try {
			const loadReport = await serverHost.load(
				[{ name: "petrus", facet: createPetrusFacet<TestPrincipal>(engine) }],
				ctx,
			);
			expect(loadReport.failed).toStrictEqual([]);
			await clientHost.load([], ctx);
			serverHost.accept(serverLink, { principal: { kind: "test", id: "pi-client" }, trusted: true }, ctx);
			clientHost.connect(clientLink, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);

			const ref = await clientHost.get(PetrusHostContract, { hostId: "main" }, ctx);
			expect(await ref.check({ pnetSource: pureOrderPnet }, ctx)).toMatchObject({ passed: true });

			const deployed = parseWith(
				deployedSchema,
				await ref.deploy(
					{
						workflowId: "gate",
						pnetSource: humanGatePnet,
						bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
					},
					ctx,
				),
			);
			expect(deployed.versionId).toMatch(/^gate@[0-9a-f]{12}$/);

			const started = parseWith(
				startedSchema,
				await ref.start({ workflowId: "gate", initialTokens: { pending: ["ord-1"] } }, ctx),
			);
			await engine.waitUntilQuiescent(ctx);

			const inbox = parseWith(inboxOpsSchema, await ref.inbox(ctx));
			expect(inbox.pendingOps).toHaveLength(1);
			await exerciseChordWatches(ref, clientHost, started.instanceId);

			const op1 = firstOp(inbox.pendingOps);
			expect(
				await ref.decide(
					{
						instanceId: String(started.instanceId),
						operationId: op1,
						decision: { variant: "publish", note: "ok" },
					},
					ctx,
				),
			).toStrictEqual({ accepted: true, status: "delivered" });
			await engine.waitUntilQuiescent(ctx);

			const snap = parseWith(
				snapshotPublishedSchema,
				await ref.snapshot({ instanceId: String(started.instanceId) }, ctx),
			);
			expect(snap.state.marking.published).toStrictEqual(["ord-1"]);

			await exerciseRemainingChordMethods(ref, engine, started.instanceId);
			await exerciseChordAgentSettle(clock);
			expect(() => asConversationId("not-a-number")).toThrow("invalid conversationId");
			expect(() => asConversationId(-1)).toThrow("invalid conversationId");
			ref.release();
			expect(errors).toStrictEqual([]);
		} finally {
			await clientHost.close(ctx);
			await serverHost.close(ctx);
			await engine.close(ctx);
		}
	});
});

async function exerciseChordWatches(
	ref: Reference<typeof PetrusHostContract>,
	clientHost: ReturnType<typeof createHost<TestPrincipal>>,
	instanceId: number,
): Promise<void> {
	const inboxWatch = await ref.inboxState.watch(ctx);
	expect(inboxWatch.value).toBeDefined();
	await inboxWatch.stop();

	const liveRef = await clientHost.get(PetrusLiveContract, { hostId: "main", instanceId: String(instanceId) }, ctx);
	const liveWatch = await liveRef.latest.watch(ctx);
	expect(liveWatch.value).toBeDefined();
	await liveWatch.stop();
	liveRef.release();
}

async function exerciseRemainingChordMethods(
	ref: Reference<typeof PetrusHostContract>,
	engine: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: number,
): Promise<void> {
	expect(
		await ref.play(
			{
				pnetSource: pureOrderPnet,
				playSource: 'play p\nnet "pure.pnet"\nfire [finish] x = "a"\nexpect (done) == "a"\n',
			},
			ctx,
		),
	).toMatchObject({ passed: true });
	await ref.deliver(
		{
			instanceId: String(instanceId),
			deliveryKey: "chord-enq-2",
			events: [{ transition: "arrive", result: { variant: "ok", value: "ord-2" } }],
		},
		ctx,
	);
	await engine.waitUntilQuiescent(ctx);
	const op2 = firstOp(parseWith(inboxOpsSchema, await ref.inbox(ctx)).pendingOps);
	await ref.raiseStartLimit({ instanceId: String(instanceId), ceiling: 600 }, ctx);
	await ref.abort({ instanceId: String(instanceId), operationId: op2 }, ctx);
	await engine.waitUntilQuiescent(ctx);
	await ref.resolve(
		{ instanceId: String(instanceId), operationId: op2, result: { variant: "hold", value: null } },
		ctx,
	);
	await engine.waitUntilQuiescent(ctx);
	expect(parseWith(listSchema, await ref.listInstances({}, ctx))).toHaveLength(1);
	await ref.archive({ instanceId: String(instanceId) }, ctx);
	expect(parseWith(listSchema, await ref.listInstances({}, ctx))).toHaveLength(0);
}

async function exerciseChordAgentSettle(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const port = scriptedAgentPort();
	const agentEngine = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("ag"),
			agentPort: port,
		},
		ctx,
	);
	try {
		await agentEngine.deploy({
			workflowId: "ag",
			pnetSource: agentThenHumanPnet,
			bindings: {
				review: { driver: "agent", config: { prompt: "R {{x}}" } },
				approve: { driver: "human", config: { prompt: "A {{x}}" } },
			},
		});
		const agInst = await agentEngine.start({ workflowId: "ag", initialTokens: { [placeId("incoming")]: ["pr-1"] } });
		await agentEngine.waitUntilQuiescent(ctx);
		const agOp = firstOp((await agentEngine.inbox()).pendingOps);
		const agSrv = createHost<TestPrincipal>({
			address: PetrusHostKind({ hostId: "ag" }),
			principal: { kind: "test", id: "server" },
			onError: () => undefined,
		});
		const agCli = createHost<TestPrincipal>({ principal: { kind: "test", id: "c" }, onError: () => undefined });
		const [sl, cl] = memoryLinkPair();
		await agSrv.load([{ name: "petrus", facet: createPetrusFacet<TestPrincipal>(agentEngine) }], ctx);
		await agCli.load([], ctx);
		agSrv.accept(sl, { principal: { kind: "test", id: "c" }, trusted: true }, ctx);
		agCli.connect(cl, { principal: { kind: "test", id: "server" }, trusted: true }, ctx);
		const agRef = await agCli.get(PetrusHostContract, { hostId: "ag" }, ctx);
		expect(
			await agRef.settle(
				{
					instanceId: String(agInst.instanceId),
					operationId: agOp,
					result: { variant: "ok", summary: "ok", value: null },
				},
				ctx,
			),
		).toStrictEqual({ accepted: true, status: "delivered" });
		agRef.release();
		await agCli.close(ctx);
		await agSrv.close(ctx);
	} finally {
		await agentEngine.close(ctx);
	}
}

function firstOp(ops: readonly { readonly operationId: string }[]): string {
	const op = ops[0];
	if (op === undefined) {
		throw new Error("expected at least one pending op");
	}
	return op.operationId;
}

describe("Loopback HTTP + Unix IPC PetrusServer and PetrusClient", () => {
	test("serves RPC over Unix socket IPC and 127.0.0.1 HTTP, streams SSE, serves UI, and enforces Host header", async () => {
		const dir = makeTempDir();
		const socketPath = join(dir, "petrus.sock");
		const clock = createTestClock(50_000);
		const engine = await openTestHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("srv") },
			ctx,
		);
		const webhooks = createWebhookRouter();
		const server = await openTestServer({ host: engine, port: 0, socketPath, webhooks });
		try {
			const baseUrl = requireServerUrl(server.url);
			const ipcClient = createPetrusClient({ socketPath });
			const httpClient = createPetrusClient({ baseUrl });

			expect(await ipcClient.health()).toMatchObject({ liveSessions: 0 });
			const deployed = parseWith(
				deployedSchema,
				await ipcClient.call("deploy", {
					workflowId: "gate",
					pnetSource: humanGatePnet,
					bindings: { approve: { driver: "human", config: { prompt: "Approve {{x}}" } } },
				}),
			);
			expect(deployed.versionId).toMatch(/^gate@/);

			const started = parseWith(
				startedSchema,
				await httpClient.call("start", { workflowId: "gate", initialTokens: { pending: ["ord-1"] } }),
			);
			await engine.waitUntilQuiescent(ctx);

			expect(parseWith(listSchema, await ipcClient.call("listInstances", {}))).toHaveLength(1);
			expect(parseWith(listSchema, await ipcClient.call("listVersions", {}))).toHaveLength(1);

			await assertServerHttpAndSse(baseUrl, server.port ?? 0, started.instanceId, httpClient, engine);

			const opId = firstOp((await engine.inbox()).pendingOps);
			await httpClient.call("decide", {
				instanceId: String(started.instanceId),
				operationId: opId,
				decision: { variant: "publish" },
			});
			await engine.waitUntilQuiescent(ctx);

			await ipcClient.call("archive", { instanceId: String(started.instanceId) });
			expect(parseWith(listSchema, await ipcClient.call("listInstances", {}))).toHaveLength(0);
		} finally {
			await server.close();
			await engine.close(ctx);
		}
	});
});

function requireServerUrl(url: string | undefined): string {
	if (url === undefined) {
		throw new Error("expected server url");
	}
	return url;
}

async function assertServerHttpAndSse(
	baseUrl: string,
	port: number,
	instanceId: number,
	httpClient: ReturnType<typeof createPetrusClient>,
	engine: Awaited<ReturnType<typeof openTestHost>>,
): Promise<void> {
	expect(await (await fetch(`${baseUrl}/`)).text()).toContain("Petrus Control Panel");
	await assertSseFirstChunk(`${baseUrl}/events/${String(instanceId)}`, "data: ");
	await assertSseFirstChunk(`${baseUrl}/inbox/events`, "pendingOps");
	expect(await sendForgedHostRequest(port)).toBe(403);
	expect((await fetch(`${baseUrl}/health`, { method: "DELETE" })).status).toBe(405);
	expect((await fetch(`${baseUrl}/missing.js`)).status).toBe(404);
	expect((await fetch(`${baseUrl}/unknown-post`, { method: "POST", body: "{}" })).status).toBe(404);
	expect((await fetch(`${baseUrl}/rpc/check`, { method: "POST", body: "{broken" })).status).toBe(400);
	await assertExtraRpcAndUi(httpClient, engine, instanceId);
}

async function assertSseFirstChunk(url: string, needle: string): Promise<void> {
	const controller = new AbortController();
	const res = await fetch(url, { signal: controller.signal });
	expect(res.status).toBe(200);
	const chunk = await res.body?.getReader().read();
	expect(Buffer.from(chunk?.value ?? []).toString("utf8")).toContain(needle);
	controller.abort();
}

function sendForgedHostRequest(port: number): Promise<number> {
	return new Promise((resolveStatus, rejectStatus) => {
		const req = httpRequest(
			{ hostname: "127.0.0.1", port, path: "/health", method: "GET", headers: { host: "evil.example:9999" } },
			(res) => {
				res.resume();
				resolveStatus(res.statusCode ?? 0);
			},
		);
		req.on("error", rejectStatus);
		req.end();
	});
}

async function assertExtraRpcAndUi(
	httpClient: ReturnType<typeof createPetrusClient>,
	engine: Awaited<ReturnType<typeof openTestHost>>,
	instanceId: number,
): Promise<void> {
	await expect(httpClient.call("noSuchMethod", {})).rejects.toThrow("unknown RPC method");
	await expect(httpClient.call("check", { maxStates: -5 })).rejects.toThrow("invalid arguments");
	expect(await httpClient.call("check", { pnetSource: pureOrderPnet })).toMatchObject({ passed: true });
	expect(
		await httpClient.call("play", {
			pnetSource: pureOrderPnet,
			playSource: 'play p\nnet "pure.pnet"\nfire [finish] x = "a"\nexpect (done) == "a"\n',
		}),
	).toMatchObject({ passed: true });
	expect(await httpClient.call("inbox", {})).toMatchObject({ pausedBudgets: [] });
	await httpClient.call("raiseStartLimit", { instanceId: String(instanceId), ceiling: 600 });
	expect(
		await httpClient.call("settle", {
			instanceId: String(instanceId),
			operationId: "missing",
			result: { variant: "ok", value: null, summary: "none" },
		}),
	).toMatchObject({ accepted: false });
	await expect(openTestServer({ host: engine })).rejects.toThrow("requires port, socketPath");
	const customUi = new Map([["/index.html", { type: "text/html", body: Buffer.from("<h1>Custom UI</h1>", "utf8") }]]);
	const srvErrors: unknown[] = [];
	const failingWebhooks = createWebhookRouter();
	failingWebhooks.register("/boom", () => Promise.reject(new Error("boom handler")));
	const uiSrv = await openTestServer({
		host: engine,
		port: 0,
		uiFiles: customUi,
		webhooks: failingWebhooks,
		maxBodyBytes: 16,
		onError: (err) => srvErrors.push(err),
	});
	try {
		const uiUrl = requireServerUrl(uiSrv.url);
		expect(await (await fetch(`${uiUrl}/`)).text()).toBe("<h1>Custom UI</h1>");
		// Throwing webhook handler returns 500 via reportRequestFailure + onError.
		const boomRes = await fetch(`${uiUrl}/boom`, { method: "POST", body: "{}" });
		expect(boomRes.status).toBe(500);
		// Body exceeding maxBodyBytes triggers error cleanly.
		await fetch(`${uiUrl}/rpc/check`, {
			method: "POST",
			body: JSON.stringify({ pnetSource: "012345678901234567890123456789" }),
		}).catch(() => undefined);
		expect(srvErrors.length).toBeGreaterThanOrEqual(2);
	} finally {
		await uiSrv.close();
	}
}
