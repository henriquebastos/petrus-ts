import { BACKGROUND_CONTEXT as context, constant } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import type { AssistantMessage, ConversationId, SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import {
	createModels,
	createRegistry,
	defineExtension,
	defineTask,
	fauxAssistantMessage,
	fauxProvider,
	Harness,
	MemoryStorage,
	StorageRequestError,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { AgentPort, AgentSendRequest, OperationId } from "@petrus/drivers";
import { externalConversationId, operationId, PendingOpsDoc, recordPendingOp } from "@petrus/drivers";
import { transitionId } from "@petrus/petri-net";
import { expect, expectTypeOf, onTestFinished, test } from "vitest";
import { acceptsReport, makeAgentPort, validateTarget, withdrawBeforeAbort } from "../worker/agents.ts";

const waiting = defineTask<null, { phase: "wait" }, null>({
	name: "test.waiting",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: { wait: (_, runtime, ctx) => runtime.sleepUntil(runtime.now() + 60_000, { phase: "wait" }, ctx) },
	abort: () => Promise.reject(new Error("The missing worker cannot clean up.")),
});

const anchor = defineTask<null, { phase: "wait" }, null>({
	name: "test.anchor",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (_, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});
const signal = new AbortController().signal;
const operation = operationId("review/1");

type Input = Parameters<OpenHarness["submit"]>[1];

type Fixture = {
	readonly open: Parameters<typeof makeAgentPort>[0];
	readonly port: AgentPort;
	readonly answer: () => void;
	readonly generations: () => number;
	readonly root: ConversationId;
	readonly child: ConversationId;
	readonly run: ConversationId;
	readonly requests: readonly (Input & { readonly target: ConversationId; readonly id: SubmissionId })[];
	readonly pending: (
		target?: ConversationId,
		id?: OperationId,
		instance?: ConversationId,
	) => Promise<AgentSendRequest>;
	readonly accepts: (
		caller?: ConversationId,
		id?: string,
		instance?: ConversationId,
		now?: number,
	) => Promise<boolean>;
};

async function session(storage = new MemoryStorage()): Promise<Fixture> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const { provider, id: modelId } = faux.getModel();
	const reply = Promise.withResolvers<AssistantMessage>();
	faux.setResponses([() => reply.promise]);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "test.agents", tasks: [anchor, waiting] }));
	const durable = await Harness.open(storage, { models, registry }, context);
	const answer = (): void => {
		reply.resolve(fauxAssistantMessage('{"variant":"ok","value":null}'));
	};
	onTestFinished(() => {
		answer();
		return durable.close(context);
	});
	const root = await durable.root(context, { agent: { model: { provider, modelId } } });
	const child = await root.commit(async (tx) => {
		const taskId = await tx.createTask(anchor, null, { ownership: { kind: "conversation" }, background: true });
		return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
	}, context);
	const run = (await durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
	const requests: (Input & { readonly target: ConversationId; readonly id: SubmissionId })[] = [];
	const submit: OpenHarness["submit"] = async (key, input, ctx) => {
		if (key === undefined) throw new Error("Missing target");
		const target = await durable.conversation(conversationId(key), ctx);
		if (target === undefined) throw new Error("Missing conversation");
		const draft = inputDraft(input.author, input.text, []);
		const { id } = await target.submit({ ...draft, requestId: input.requestId }, ctx);
		requests.push({ ...input, target: target.id, id });
		return id;
	};
	const subagents = constant({ rows: [{ conversation: conversationKey(child) }] });
	const open = { durable, ready: () => Promise.resolve(), submit, objects: { agent: { subagents } } };
	async function pending(target = child, id = operation, instanceId = run): Promise<AgentSendRequest> {
		const conversationId = externalConversationId(String(target));
		const request = {
			instanceId,
			operationId: id,
			transition: transitionId("review"),
			conversationId,
			prompt: "Review this change.",
			binding: { patch: 'a"\n` ${notCode}' },
			allowedVariants: ["ok", "blocked"],
		};
		await durable.commit(async (tx) => {
			const taskId = await tx.createTask(waiting, null, {
				ownership: { kind: "conversation" },
				conversationId: instanceId,
			});
			await recordPendingOp(tx, instanceId, {
				...request,
				kind: "agent",
				targetConversationId: conversationId,
				taskId,
				createdAt: 0,
				deadlineAt: 100,
			});
		}, context);
		return request;
	}
	return {
		open,
		root: root.id,
		run,
		child,
		pending,
		requests,
		port: makeAgentPort(open),
		answer,
		generations: () => faux.state.callCount,
		accepts: (caller = child, id: string = operation, instance = run, now = 1) =>
			durable.commit((tx) => acceptsReport(tx, instance, id, caller, now), context),
	};
}

test("admits only the explicit root or a registered, task-owned session agent", async () => {
	expectTypeOf<OpenHarness>().toExtend<Parameters<typeof makeAgentPort>[0]>();
	const { open, root, child, run } = await session();
	await validateTarget(open, String(root), context);
	await validateTarget(open, String(child), context);
	const another = await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context);
	for (const invalid of [
		"",
		"0",
		"+1",
		"01",
		"1e0",
		" 1",
		"1000000000000000",
		"99000",
		String(another.id),
		String(run),
	]) {
		await expect(validateTarget(open, invalid, context)).rejects.toThrow();
	}
	await expect(validateTarget({ ...open, objects: undefined }, String(child), context)).rejects.toThrow();
	const archived = { agent: { subagents: constant({ rows: [] }) } };
	await expect(validateTarget({ ...open, objects: archived }, String(child), context)).rejects.toThrow();
});

test("never spawns, changes the pinned target or sends after revocation or cancellation", async () => {
	const { open, port, requests, pending, root, run } = await session();
	const request = await pending();
	await expect(port.spawn(request, signal)).rejects.toThrow();
	await expect(
		port.send({ ...request, conversationId: externalConversationId(String(root)) }, signal),
	).rejects.toThrow();
	await expect(makeAgentPort({ ...open, objects: undefined }).send(request, signal)).rejects.toThrow();
	await expect(port.send(request, AbortSignal.abort())).rejects.toThrow();
	await expect(port.send(await pending(run), signal)).rejects.toThrow();
	expect(requests).toEqual([]);
});

test("requests an explicit report and recovers the submission before the driver records dispatch", async () => {
	const { open, port, requests, pending, run, child, root, accepts } = await session();
	const request = await pending();
	expect(await port.findByOperationId(run, operation, signal)).toBeUndefined();
	expect(await accepts()).toBe(false);
	const handle = await port.send(request, signal);
	expect(handle).toEqual({ conversationId: String(child) });
	const recovered = makeAgentPort(open);
	expect(await recovered.findByOperationId(run, operation, signal)).toEqual(handle);
	expect(await recovered.send(request, signal)).toEqual(handle);
	expect(requests).toHaveLength(1);
	const input = requests[0];
	expect(input).toMatchObject({ target: child, author: { kind: "plugin", plugin: "henriquebastos.petrus" } });
	for (const part of [
		request.prompt,
		JSON.stringify(request.allowedVariants),
		JSON.stringify(request.binding),
		"tools.petrus__report(",
		JSON.stringify(String(run)),
		JSON.stringify(operation),
		"artifact",
		"summary",
	]) {
		expect(input?.text).toContain(part);
	}
	expect(await accepts()).toBe(true);
	expect(await accepts(root)).toBe(false);
	expect(await accepts(child, "review/2")).toBe(false);
	expect(await accepts(child, "__proto__")).toBe(false);
	await open.durable.commit(async (tx) => {
		const entry = (await tx.doc(PendingOpsDoc, run)).ops[operation];
		if (entry === undefined) throw new Error("Missing operation");
		entry.delivered = true;
	}, context);
	expect(await accepts()).toBe(false);
});

test("an assistant answer never replaces the explicit report", async () => {
	const { open, port, answer, pending, accepts, run, root } = await session();
	await port.send(await pending(root), signal);
	answer();
	await (await open.durable.root(context)).waitForIdle(context);
	expect(await accepts(root)).toBe(true);
	const state = await open.durable.snapshot(PendingOpsDoc, run, context);
	expect(state?.ops[operation]?.delivered).toBeUndefined();
	expect(state?.settled).toEqual({});
});

test("recovers the original prompt when admission succeeds but its receipt is lost", async () => {
	const { open, pending, run, child, requests } = await session();
	const error = new StorageRequestError("Lost receipt");
	const port = makeAgentPort({
		...open,
		submit: async (key, input, ctx) => {
			await open.submit(key, input, ctx);
			throw error;
		},
	});
	await expect(port.send(await pending(), signal)).rejects.toBe(error);
	expect(await makeAgentPort(open).findByOperationId(run, operation, signal)).toEqual({
		conversationId: String(child),
	});
	expect(requests).toHaveLength(1);
});

test("does not expose the prompt in a submission error", async () => {
	const { open, pending } = await session();
	const port = makeAgentPort({ ...open, submit: (_, input) => Promise.reject(new Error(input.text)) });
	await expect(port.send(await pending(), signal)).rejects.toThrow(/^Cannot submit the agent prompt\.$/);
});

test("rejects reports at and after the deadline even before the driver wakes", async () => {
	const { port, run, child, pending, accepts } = await session();
	await port.send(await pending(), signal);
	expect(await accepts(child, operation, run, 99)).toBe(true);
	expect(await accepts(child, operation, run, 100)).toBe(false);
	expect(await accepts(child, operation, run, 101)).toBe(false);
});

test("withdraws only the queued operation in the requested run and refuses its report", async () => {
	const { open, port, pending, requests, root, run, accepts } = await session();
	const otherRun = (await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
	const queued = await pending(root, operation, otherRun);
	await port.withdrawQueued?.(run, operation);
	await port.send(await pending(root), signal);
	await port.send(queued, signal);
	await port.send(await pending(root, operationId("review/2")), signal);
	expect(await accepts(root, operation, otherRun)).toBe(false);
	await port.withdrawQueued?.(run, operation);
	await port.withdrawQueued?.(otherRun, operation);
	await port.withdrawQueued?.(otherRun, operation);
	expect(await accepts(root)).toBe(true);
	expect(await accepts(root, operation, otherRun)).toBe(false);
	const results = await open.durable.commit((tx) => Promise.all(requests.map(({ id }) => tx.submission(id))), context);
	expect(results).toMatchObject([
		{ status: "placed" },
		{ status: "unanswered", reason: "aborted" },
		{ status: "queued" },
	]);
});

test("never adopts or withdraws someone else's input with a matching request ID", async () => {
	const { open, port, requests, root, run, pending, accepts } = await session();
	const request = await pending(root);
	const target = await open.durable.root(context);
	const first = await target.submit(
		{ type: "input", requestId: `henriquebastos.petrus:${String(run)}:${operation}`, content: "First" },
		context,
	);
	const next = await pending(root, operationId("review/2"));
	const second = await target.submit(
		{ type: "input", requestId: `henriquebastos.petrus:${String(run)}:${next.operationId}`, content: "Next" },
		context,
	);
	for (const item of [request, next]) {
		expect(await accepts(root, item.operationId)).toBe(false);
		expect(await port.findByOperationId(run, item.operationId, signal)).toBeUndefined();
		await expect(port.send(item, signal)).rejects.toThrow();
		await expect(withdrawBeforeAbort(open.durable, run, item.operationId, context)).rejects.toThrow();
		await port.withdrawQueued?.(run, item.operationId);
	}
	expect(requests).toEqual([]);
	expect((await first.status(context)).status).toBe("placed");
	expect((await second.status(context)).status).toBe("queued");
	await second.abort(context);
	await expect(withdrawBeforeAbort(open.durable, run, next.operationId, context)).rejects.toThrow();
	expect(await port.findByOperationId(run, next.operationId, signal)).toBeUndefined();
});

test("concurrent sends admit one prompt on the pinned conversation", async () => {
	const { open, port, pending, child } = await session();
	const request = await pending(child);
	await Promise.all([port.send(request, signal), makeAgentPort(open).send(request, signal)]);
	expect((await open.durable.inspect(context)).submissions).toHaveLength(1);
});

test("refuses abort before admission, then withdraws the queued input before submit returns", async () => {
	const { open, run, root, pending, accepts, generations, answer } = await session();
	const h = open.durable;
	const target = await h.root(context);
	await target.submit({ type: "input", content: "Busy" }, context);
	const request = await pending(root);
	const entered = Promise.withResolvers<undefined>();
	const proceed = Promise.withResolvers<undefined>();
	const admitted = Promise.withResolvers<SubmissionId>();
	const finish = Promise.withResolvers<undefined>();
	const port = makeAgentPort({
		...open,
		submit: async (key, input, ctx) => {
			entered.resolve(undefined);
			await proceed.promise;
			const id = await open.submit(key, input, ctx);
			admitted.resolve(id);
			await finish.promise;
			return id;
		},
	});
	const sending = port.send(request, signal);
	await entered.promise;
	try {
		await expect(withdrawBeforeAbort(h, run, operation, context)).rejects.toThrow(/admission/i);
		proceed.resolve(undefined);
		const id = await admitted.promise;
		await withdrawBeforeAbort(h, run, operation, context);
		expect(await h.commit((tx) => tx.submission(id), context)).toMatchObject({
			status: "unanswered",
			reason: "aborted",
		});
		expect(await accepts(root)).toBe(false);
	} finally {
		proceed.resolve(undefined);
		finish.resolve(undefined);
		await sending;
	}
	answer();
	await target.waitForIdle(context);
	expect(generations()).toBe(1);
});

test("retries abort after withdrawal and reopen without the worker definition or a second prompt", async () => {
	const storage = new MemoryStorage();
	storage.close = () => Promise.resolve();
	const { open, root, pending, run, port, answer, generations } = await session(storage);
	const target = await open.durable.root(context);
	await target.submit({ type: "input", content: "Busy" }, context);
	const request = await pending(root);
	await port.send(request, signal);
	await withdrawBeforeAbort(open.durable, run, operation, context);
	answer();
	await target.waitForIdle(context);
	expect(generations()).toBe(1);
	await open.durable.close(context);
	const h = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	onTestFinished(() => h.close(context));
	const recovered = makeAgentPort({
		...open,
		durable: h,
		submit: () => Promise.reject(new Error("Unexpected prompt")),
	});
	const original = { conversationId: String(root) };
	expect(await recovered.findByOperationId(run, operation, signal)).toEqual(original);
	expect(await recovered.send(request, signal)).toEqual(original);
	await withdrawBeforeAbort(h, run, operation, context);
	const id = (await h.snapshot(PendingOpsDoc, run, context))?.ops[operation]?.taskId;
	if (!id) throw new Error("Missing worker");
	await h.abortTask(id, context);
	expect((await h.waitForTask(id, context)).state.outcome.status).toBe("orphaned");
	expect(await h.commit((tx) => acceptsReport(tx, run, operation, root, 10), context)).toBe(false);
});

test("allows abort without admission only after a recorded dispatch failure", async () => {
	const { open, run, pending } = await session();
	const h = open.durable;
	await expect(withdrawBeforeAbort(h, run, operation, context)).rejects.toThrow();
	await pending();
	await expect(withdrawBeforeAbort(h, run, operation, context)).rejects.toThrow();
	await h.commit(async (tx) => {
		const op = (await tx.doc(PendingOpsDoc, run)).ops[operation];
		if (!op) throw new Error("Missing worker");
		op.dispatchFailed = true;
	}, context);
	await withdrawBeforeAbort(h, run, operation, context);
});

test("preparing to abort a placed prompt does not stop the agent or reject a report before the mark", async () => {
	const { open, pending, port, run, accepts, requests } = await session();
	await port.send(await pending(), signal);
	await withdrawBeforeAbort(open.durable, run, operation, context);
	expect(await accepts()).toBe(true);
	expect(requests).toHaveLength(1);
});

test("a retired worker cannot submit another prompt", async () => {
	const { open, pending, requests } = await session();
	const controller = new AbortController();
	const port = makeAgentPort(open, controller.signal);
	const request = await pending();
	controller.abort();
	await expect(port.send(request, signal)).rejects.toThrow();
	expect(requests).toEqual([]);
});
