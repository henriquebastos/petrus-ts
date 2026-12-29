import type { Context, JsonObject } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as ctx, obj } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { Conversation, ConversationId, ToolExecutionApi } from "@earendil-works/pi-roam/v1/worker";
import { createModels } from "@earendil-works/pi-roam/v1/worker";
// Signal identity belongs to the drivers' copy of Durable. The packed plugin uses the host's copy throughout.
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
	agentDriver,
	attachDriverValidators,
	bindLoweredNet,
	createDriverRegistry,
	listPendingOps,
	PendingOpsDoc,
} from "@petrus/drivers";
import { readNet } from "@petrus/net-text";
import { definitionOrder } from "@petrus/petri-net";
import type { NetInstance } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { expect, expectTypeOf, onTestFinished, test, vi } from "vitest";
import { createAssistant, grantScript, scriptState } from "../worker/assisted.ts";

const source = `net inspection
colour File = {"name":"README.md"}
place (ready): File
(ready) -file-> [inspect]
handler [inspect]
  variant ok: -> (done)
marking initial (ready) <- {"name":"README.md"}
final (done)`;
const script = {
	target: String(ROOT_CONVERSATION_ID),
	timeoutMs: 5000,
	allowedTools: ["read"],
	code: 'await tools.read(input); return {variant:"ok", value:null};',
};
const session = ids.session("inspection");
const assist = createAssistant(undefined, session);
type Api = Parameters<typeof assist>[4];
const invalid = { accepted: false, status: "invalid" };
const closed = { accepted: false, status: "closed" };
const delivered = { accepted: true, status: "delivered" };
const clock = { now: () => 100 };

function tool(name: string): ReturnType<typeof defineTool> {
	return defineTool({
		name,
		parameters: obj({}),
		description: name,
		execute: () => Promise.reject(new Error("Unexpected tool")),
	});
}
const read = tool("read");
const codemode = tool("codemode");

type Run = {
	readonly run: ConversationId;
	readonly instance: NetInstance;
	readonly operation: string;
};

type Fixture = Run & {
	readonly h: Harness;
	readonly root: Conversation;
	readonly start: () => Promise<Run>;
	readonly api: Api;
	readonly inputs: readonly JsonObject[];
};

async function fixture(beforeDispatch = false, storage = new MemoryStorage()): Promise<Fixture> {
	const parsed = readNet(source);
	if (!parsed.ok) throw new Error("Invalid net");
	let ready = Promise.withResolvers<string>();
	const resumeDispatch = Promise.withResolvers<undefined>();
	const bound = bindLoweredNet(
		parsed.value,
		{
			inspect: { driver: "agent", config: { conversationId: script.target, prompt: "Run the stored binding" } },
		},
		createDriverRegistry([agentDriver]),
		{
			clock,
			agentPort: {
				findByOperationId: () => Promise.resolve(undefined),
				spawn: () => Promise.reject(new Error("No agent turn")),
				send: async ({ operationId, conversationId }) => {
					ready.resolve(operationId);
					if (beforeDispatch) await resumeDispatch.promise;
					return { conversationId };
				},
			},
		},
	);
	const runtime = createRuntime({
		...bound,
		name: "inspection",
		nonce: "test",
		policy: definitionOrder,
		clock,
		startLimit: 1,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	registry.install(defineExtension({ name: "test.tools", tools: [read, codemode] }));
	const h = await Harness.open(storage, { registry, models: createModels(), ...clock }, ctx);
	onTestFinished(() => h.close(ctx));
	attachDriverValidators(h, bound.executions);
	const root = await h.root(ctx);
	const start = async (): Promise<Run> => {
		const run = (await h.createConversation({ ownership: { kind: "ownerless" } }, ctx)).id;
		const instance = runtime.instance(h, run);
		await instance.initialize(parsed.value.initial, ctx);
		h.resume();
		const operation = await ready.promise;
		ready = Promise.withResolvers<string>();
		return { run, instance, operation };
	};
	const { run, instance, operation } = await start();
	if (beforeDispatch) {
		try {
			await grantScript(h, run, operation, ctx);
		} finally {
			resumeDispatch.resolve(undefined);
		}
	}
	const inputs: JsonObject[] = [];
	const cached = await root.agent(ctx);
	const api: Api = {
		...clock,
		conversationId: root.id,
		agent: () => Promise.resolve(cached),
		executeTool: (_name, args) => {
			inputs.push(args);
			return Promise.resolve({ isError: false, structuredOutput: null });
		},
	};
	return { h, root, run, operation, instance, api, inputs, start };
}

test("accepts a person grant before dispatch and supplies only the run, operation and stored binding", async () => {
	expectTypeOf<ToolExecutionApi>().toExtend<Api>();
	const { h, run, operation, api, inputs } = await fixture(true);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "granted" });
	await expect(grantScript(h, run, operation, ctx)).rejects.toThrow();
	expect(await assist(h, run, operation, script, api, ctx)).toEqual(delivered);
	expect(inputs).toEqual([{ run: String(run), operation, binding: { file: { name: "README.md" } } }]);
	await h.waitForIdle(ctx);
	expect(await listPendingOps(h, run, ctx)).toEqual([]);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
	expect(await assist(h, run, operation, script, api, ctx)).toEqual(closed);
	expect(inputs).toHaveLength(1);
});

test("refuses missing grants, unknown operations and foreign conversations without consuming permission", async () => {
	const { h, run, operation, api, inputs } = await fixture();
	expect(await scriptState(h, run, ctx)).toEqual({});
	expect(await assist(h, run, operation, script, api, ctx)).toEqual(invalid);
	await expect(grantScript(h, run, "__proto__", ctx)).rejects.toThrow();
	expect(await assist(h, run, "missing", script, api, ctx)).toEqual({ accepted: false, status: "not_found" });
	await grantScript(h, run, operation, ctx);
	const foreign = (await h.createConversation({ ownership: { kind: "ownerless" } }, ctx)).id;
	expect(await assist(h, run, operation, script, { ...api, conversationId: foreign }, ctx)).toEqual(invalid);
	expect(await assist(h, run, operation, { ...script, target: String(foreign) }, api, ctx)).toEqual(invalid);
	expect(
		await assist(h, run, operation, { ...script, target: String(foreign) }, { ...api, conversationId: foreign }, ctx),
	).toEqual(invalid);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "granted" });
	expect(inputs).toEqual([]);
});

test.each([
	'throw new Error("do not disclose")',
	'return {variant:"unknown",value:null}',
	'return {variant:"ok",value:123}',
])("leaves the operation claimed after a failed script or invalid result: %s", async (code) => {
	const { h, run, operation, api, inputs } = await fixture(true);
	expect(await assist(h, run, operation, { ...script, code }, api, ctx)).toEqual(invalid);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
	await expect(grantScript(h, run, operation, ctx)).rejects.toThrow();
	expect(await createAssistant(undefined, session)(h, run, operation, script, api, ctx)).toEqual({
		accepted: false,
		status: "duplicate",
	});
	expect(await listPendingOps(h, run, ctx)).toHaveLength(1);
	expect(inputs).toEqual([]);
});

test("checks the live conversation instead of the cached tool list before each dispatch", async () => {
	const { h, root, run, operation, api } = await fixture(true);
	let calls = 0;
	const revoke: Api = {
		...api,
		executeTool: async () => {
			calls++;
			await root.configure({ tools: [codemode] }, ctx);
			return { isError: false, structuredOutput: null };
		},
	};
	const twice = { ...script, code: `await tools.read({}); ${script.code}` };
	expect(await assist(h, run, operation, twice, revoke, ctx)).toEqual(invalid);
	expect(calls).toBe(1);
});

test("reserves one sandbox per session before claiming and stops on coordinator abort", async () => {
	const { h, run, operation, api, instance, inputs } = await fixture(true);
	const started = Promise.withResolvers<Context>();
	const waiting: Api = {
		...api,
		executeTool: (_name, _args, nested) => {
			started.resolve(nested);
			return new Promise<never>(() => undefined);
		},
	};
	const result = assist(h, run, operation, script, waiting, ctx);
	const nested = await started.promise;
	expect(await createAssistant(undefined, session)(h, run, operation, script, api, ctx)).toEqual(invalid);
	expect(await instance.abort(operation, ctx)).toBe("marked");
	expect(await result).toEqual(closed);
	expect(nested.abortSignal?.aborted).toBe(true);
	expect(inputs).toEqual([]);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
});

test("a reloaded plugin cannot claim a second script until the first sandbox exits", async () => {
	const { h, run, operation, api, inputs, start } = await fixture(true);
	const next = await start();
	await grantScript(h, next.run, next.operation, ctx);
	const entered = Promise.withResolvers<undefined>();
	const release = Promise.withResolvers<undefined>();
	const waiting: Api = {
		...api,
		executeTool: async () => {
			entered.resolve(undefined);
			await release.promise;
			return { isError: false, structuredOutput: null };
		},
	};
	const attempt = assist(h, run, operation, script, waiting, ctx);
	expect(await Promise.race([entered.promise, attempt])).toBeUndefined();
	vi.resetModules();
	const fresh = await import("../worker/assisted.ts");
	expect(fresh.createAssistant).not.toBe(createAssistant);
	const reloaded = fresh.createAssistant(undefined, session);
	try {
		expect(await reloaded(h, next.run, next.operation, script, api, ctx)).toEqual(invalid);
		expect(await scriptState(h, next.run, ctx)).toEqual({ [next.operation]: "granted" });
		expect(inputs).toEqual([]);
		const other = await fixture(true);
		const independent = fresh.createAssistant(undefined, ids.session("other"));
		expect(await independent(other.h, other.run, other.operation, script, other.api, ctx)).toEqual(delivered);
	} finally {
		release.resolve(undefined);
		expect(await attempt).toEqual(delivered);
	}
	expect(await reloaded(h, next.run, next.operation, script, api, ctx)).toEqual(delivered);
	expect(inputs).toHaveLength(1);
});

test("keeps an interrupted claim across harness reopen without repeating the effect", async () => {
	class Disk extends MemoryStorage {
		override close(): Promise<void> {
			return Promise.resolve();
		}
	}
	const storage = new Disk();
	const { h, run, operation, api, inputs } = await fixture(true, storage);
	const started = Promise.withResolvers<undefined>();
	const interrupted: Api = {
		...api,
		executeTool: () => {
			started.resolve(undefined);
			return new Promise<never>(() => undefined);
		},
	};
	const attempt = assist(h, run, operation, script, interrupted, ctx);
	await started.promise;
	await h.close(ctx);
	expect(await attempt).toEqual(closed);
	const reopened = await Harness.open(storage, { registry: createRegistry(), models: createModels(), ...clock }, ctx);
	onTestFinished(() => reopened.close(ctx));
	expect(await scriptState(reopened, run, ctx)).toEqual({ [operation]: "claimed" });
	expect(await assist(reopened, run, operation, script, api, ctx)).toEqual({ accepted: false, status: "duplicate" });
	expect(inputs).toEqual([]);
});

test("checks the operation deadline at claim and again before settlement", async () => {
	const { h, run, operation, api, inputs } = await fixture(true);
	let now = Number.MAX_SAFE_INTEGER;
	const timed = { ...api, now: () => now };
	expect(await assist(h, run, operation, script, timed, ctx)).toEqual(closed);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "granted" });
	now = clock.now();
	const late: Api = {
		...timed,
		executeTool: (...args) => {
			now = Number.MAX_SAFE_INTEGER;
			return api.executeTool(...args);
		},
	};
	expect(await assist(h, run, operation, script, late, ctx)).toEqual(closed);
	expect(inputs).toHaveLength(1);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
	expect(await listPendingOps(h, run, ctx)).toHaveLength(1);
});

test("refuses a grant when the ticket kind or binding no longer matches the worker", async () => {
	const { h, run, operation } = await fixture();
	for (const patch of [{ kind: "human" }, { kind: "agent", binding: { file: "another" } }]) {
		await h.commit(async (tx) => {
			const ticket = (await tx.doc(PendingOpsDoc, run)).ops[operation];
			if (!ticket) throw new Error("Missing ticket");
			Object.assign(ticket, patch);
		}, ctx);
		await expect(grantScript(h, run, operation, ctx)).rejects.toThrow();
	}
	expect(await scriptState(h, run, ctx)).toEqual({});
});

test("stops further calls when a pending operation closes inside a nested tool", async () => {
	const { h, run, operation, api } = await fixture(true);
	let calls = 0;
	const close: Api = {
		...api,
		executeTool: async () => {
			calls++;
			await h.commit(async (tx) => {
				const ticket = (await tx.doc(PendingOpsDoc, run)).ops[operation];
				if (!ticket) throw new Error("Missing ticket");
				ticket.dispatchFailed = true;
			}, ctx);
			return { isError: false, structuredOutput: null };
		},
	};
	const twice = { ...script, code: `await tools.read({}); ${script.code}` };
	expect(await assist(h, run, operation, twice, close, ctx)).toEqual(closed);
	expect(calls).toBe(1);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
});

test("does not start a granted script for a closed ticket", async () => {
	const { h, run, operation, api, inputs } = await fixture(true);
	await h.commit(async (tx) => {
		const ticket = (await tx.doc(PendingOpsDoc, run)).ops[operation];
		if (!ticket) throw new Error("Missing ticket");
		ticket.delivered = true;
	}, ctx);
	expect(await assist(h, run, operation, script, api, ctx)).toEqual(closed);
	expect(inputs).toEqual([]);
});

test("retiring the worker blocks the next nested call and leaves the script claimed", async () => {
	const { h, run, operation, api } = await fixture(true);
	const worker = new AbortController();
	let calls = 0;
	const retire: Api = {
		...api,
		executeTool: () => {
			calls++;
			worker.abort();
			return Promise.resolve({ isError: false, structuredOutput: null });
		},
	};
	const twice = { ...script, code: `await tools.read({}); ${script.code}` };
	const execute = createAssistant(undefined, session, worker.signal);
	expect(await execute(h, run, operation, twice, retire, ctx)).toEqual(closed);
	expect(calls).toBe(1);
	expect(await scriptState(h, run, ctx)).toEqual({ [operation]: "claimed" });
});
