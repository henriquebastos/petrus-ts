import type { Context } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/pi-roam/v1";
import type { JsonObject, ToolExecutionApi } from "@earendil-works/pi-roam/v1/worker";
import { expect, expectTypeOf, test } from "vitest";
import type { Script } from "../worker/sandbox.ts";
import { runScript } from "../worker/sandbox.ts";

type Invocation = Parameters<typeof runScript>[0];
type Call = { readonly name: string; readonly args: JsonObject; readonly key: string | undefined };

const done = 'return { variant: "done", value: null };';
const script: Script = { code: done, allowedTools: ["read"], timeoutMs: 30_000 };
const offered = [{ name: "codemode" }];
const callable = [{ name: "read" }, { name: "write" }];

function invocation(calls: Call[] = []): Invocation {
	return {
		agent: () => Promise.resolve({ tools: offered, callable }),
		executeTool: (name, args, _ctx, options) => {
			calls.push({ name, args, key: options.key });
			return Promise.resolve({ isError: false, structuredOutput: args });
		},
	};
}

function run(
	code: string,
	api: Invocation = invocation(),
	ctx: Context = BACKGROUND_CONTEXT,
): ReturnType<typeof runScript> {
	return runScript(api, ctx, undefined, { ...script, code }, {});
}

test("passes input as data and exposes only approved tools, without model globals", async () => {
	expectTypeOf<ToolExecutionApi>().toExtend<Invocation>();
	const input = { text: '`; await tools.read({}); // ${input} \\ "\n', nested: { ["__proto__"]: "data" } };
	const calls: Call[] = [];
	const code = 'return {variant: "read", value: [input, typeof models, typeof tools.read, "write" in tools]};';
	await expect(
		runScript(invocation(calls), BACKGROUND_CONTEXT, undefined, { ...script, code }, input),
	).resolves.toEqual({
		variant: "read",
		value: [input, "undefined", "function", false],
	});
	expect(calls).toEqual([]);
});

test("assigns stable, distinct nested keys in script order before parallel dispatch", async () => {
	const calls: Call[] = [];
	const base = invocation(calls);
	const firstCheck = Promise.withResolvers<Awaited<ReturnType<Invocation["agent"]>>>();
	let checks = 0;
	const api: Invocation = {
		agent: (ctx) => (++checks === 2 ? firstCheck.promise : base.agent(ctx)),
		executeTool: (name, args, ctx, options) => {
			firstCheck.resolve({ tools: offered, callable });
			return base.executeTool(name, args, ctx, options);
		},
	};
	const code = 'return {variant: "read", value: await Promise.all([tools.read({path:"a"}),tools.read({path:"b"})])};';
	await expect(run(code, api)).resolves.toEqual({ variant: "read", value: [{ path: "a" }, { path: "b" }] });
	expect(calls).toEqual([
		{ name: "read", args: { path: "b" }, key: "petrus-2" },
		{ name: "read", args: { path: "a" }, key: "petrus-1" },
	]);
});

test("requires an active invocation with code mode even for scripts without tools", async () => {
	const empty = { ...script, allowedTools: [] };
	const expired = { ...invocation(), agent: () => Promise.reject(new Error("ended")) };
	const disabled = { ...invocation(), agent: () => Promise.resolve({ tools: [], callable }) };
	await expect(runScript(expired, BACKGROUND_CONTEXT, undefined, empty, {})).rejects.toThrow("ended");
	await expect(runScript(disabled, BACKGROUND_CONTEXT, undefined, empty, {})).rejects.toThrow(/code mode/i);
});

test.each([
	"codemode",
	"petrus__execute",
	"petrus__list",
	"henriquebastos__petrus__runs__start",
	"pi__model_tools__tools__classify",
	"pi.codemode.models.classify",
	"models.generateImages",
	"subagent",
	"pi__subagents__tools__spawn",
	"pi__agent_to_agent__messages__send",
])("denies %s even if callable and approved", async (name) => {
	const api = { ...invocation(), agent: () => Promise.resolve({ tools: offered, callable: [{ name }] }) };
	await expect(runScript(api, BACKGROUND_CONTEXT, undefined, { ...script, allowedTools: [name] }, {})).rejects.toThrow(
		/forbidden/i,
	);
});

test("rechecks the callable tools before each nested dispatch", async () => {
	const calls: Call[] = [];
	const api = {
		...invocation(calls),
		agent: () => Promise.resolve({ tools: offered, callable: calls.length === 0 ? callable : [] }),
	};
	await expect(run(`await tools.read({}); await tools.read({}); ${done}`, api)).rejects.toThrow(/callable/i);
	expect(calls).toHaveLength(1);
});

test("refuses non-object arguments before a nested call", async () => {
	const calls: Call[] = [];
	await expect(run(`await tools.read([]); ${done}`, invocation(calls))).rejects.toThrow(/arguments/i);
	expect(calls).toEqual([]);
});

test("stops after a nested error even if the script catches it and tries another call", async () => {
	let calls = 0;
	const api: Invocation = {
		...invocation(),
		executeTool: () => {
			calls++;
			return Promise.resolve({ isError: true, structuredOutput: "partial" });
		},
	};
	await expect(run(`try { await tools.read({}); } catch { await tools.read({}); } ${done}`, api)).rejects.toThrow(
		/nested/i,
	);
	expect(calls).toBe(1);
});

test("fails on a nested rejection or absent output instead of returning success", async () => {
	const code = `try { await tools.read({}); } catch {} ${done}`;
	await expect(run(code, { ...invocation(), executeTool: () => Promise.reject(new Error("lost")) })).rejects.toThrow();
	await expect(
		run(code, { ...invocation(), executeTool: () => Promise.resolve({ isError: false }) }),
	).rejects.toThrow();
});

test("rejects a returned result while a nested call is still pending", async () => {
	const api = { ...invocation(), executeTool: () => new Promise<never>(() => undefined) };
	await expect(run(`tools.read({}); ${done}`, api)).rejects.toThrow(/nested/i);
});

test("aborts the sandbox and the nested wait when the invocation ends", async () => {
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	const started = Promise.withResolvers<Context>();
	const api: Invocation = {
		...invocation(),
		executeTool: (_name, _args, nested) => {
			started.resolve(nested);
			return new Promise<never>(() => undefined);
		},
	};
	const result = run(`await tools.read({}); ${done}`, api, context);
	const nested = await started.promise;
	cancel(new Error("stopped"));
	await expect(result).rejects.toThrow(/stopped/);
	expect(nested.abortSignal?.aborted).toBe(true);
});

test("never dispatches a tool after a late permissions check", async () => {
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	const calls: Call[] = [];
	let started = false;
	const api: Invocation = {
		...invocation(calls),
		agent: () => {
			if (started) cancel(new Error("stopped"));
			started = true;
			return Promise.resolve({ tools: offered, callable });
		},
	};
	await expect(run(`await tools.read({}); ${done}`, api, context)).rejects.toThrow(/stopped/);
	expect(calls).toEqual([]);
});

test("limits a script to 32 nested calls", async () => {
	const calls: Call[] = [];
	const code = `for (let i=0; i<33; i++) await tools.read({}); ${done}`;
	await expect(run(code, invocation(calls))).rejects.toThrow(/32/);
	expect(calls).toHaveLength(32);
});

test.each([0, 1.5, 30_001, Number.POSITIVE_INFINITY])("refuses a timeout of %s milliseconds", async (timeoutMs) => {
	await expect(runScript(invocation(), BACKGROUND_CONTEXT, undefined, { ...script, timeoutMs }, {})).rejects.toThrow(
		/timeout/i,
	);
});

test("terminates a script that exceeds its deadline", async () => {
	const spinning = { ...script, code: "while (true) {}", timeoutMs: 100 };
	await expect(runScript(invocation(), BACKGROUND_CONTEXT, undefined, spinning, {})).rejects.toThrow(
		/timeout|timed out/i,
	);
});

test("fails without a fallback if the supplied worker cannot start", async () => {
	const unavailable = new URL("data:text/javascript,throw new Error('unavailable')");
	await expect(runScript(invocation(), BACKGROUND_CONTEXT, unavailable, script, {})).rejects.toThrow(/sandbox/i);
});

test("limits the VM heap to 64 MiB", async () => {
	await expect(run(`new ArrayBuffer(65 * 1024 * 1024); ${done}`)).rejects.toThrow(/script/i);
	await expect(run(`new ArrayBuffer(1024 * 1024); ${done}`)).resolves.toEqual({ variant: "done", value: null });
});

test.each(['{variant:"done"}', "{variant:1,value:null}", '{variant:"done",value:1,extra:0}', "undefined"])(
	"rejects an invalid result: %s",
	async (value) => {
		await expect(run(`return ${value};`)).rejects.toThrow(/result/i);
	},
);

test("limits the result to 64 KiB of UTF-8 JSON", async () => {
	const bytes = 65_536 - Buffer.byteLength(JSON.stringify({ variant: "done", value: "" }));
	const exact = `return {variant:"done",value:"a".repeat(${String(bytes)})};`;
	await expect(run(exact)).resolves.toEqual({ variant: "done", value: "a".repeat(bytes) });
	await expect(run('return {variant:"done",value:"é".repeat(32768)};')).rejects.toThrow(/64 KiB/i);
});
