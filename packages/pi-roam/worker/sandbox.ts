import type { Context, JsonObject as ToolArgs, JsonValue } from "@earendil-works/pi-roam/v1";
import { awaitWithContext, withAbortSignal, withCancel } from "@earendil-works/pi-roam/v1";
import type {
	JsonObject,
	NestedCallOptions,
	NestedToolExecutionResult,
	ToolRegistration,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { CODEMODE_TOOL_NAME, CodemodeSandbox } from "@earendil-works/pi-roam/v1/worker";
import { jsonValue as json } from "./json.ts";
import { compile, int, map, obj, str } from "@earendil-works/pi-schema";
import type { HandlerResult } from "@petrus/runtime";

/** The caller must restrict allowedTools to user-approved tools. A tool can call a model indirectly. */
export type Script = {
	readonly code: string;
	readonly allowedTools: readonly string[];
	readonly timeoutMs: number;
};

type Tools = readonly Pick<ToolRegistration, "name">[];
type NestedResult = Pick<NestedToolExecutionResult, "isError" | "structuredOutput">;
type Invocation = {
	agent(ctx: Context): Promise<{ readonly tools: Tools; readonly callable: Tools }>;
	executeTool(name: string, args: ToolArgs, ctx: Context, options: NestedCallOptions): Promise<NestedResult>;
};
type WorkerUrl = WorkerRuntime["codemode"]["worker"];

const forbiddenPrefixes = [
	"petrus__",
	"henriquebastos__petrus",
	"pi.codemode.",
	"models.",
	"pi__model_tools__",
	"pi__subagents__",
	"pi__agent_to_agent__",
];
const timeout = compile(int({ minimum: 1, maximum: 30_000 }));
const argumentsShape = compile(map(json));
const resultShape = compile(obj({ variant: str({ minLength: 1 }), value: json }));

function requireCallable(name: string, callable: Tools): void {
	if (
		name === CODEMODE_TOOL_NAME ||
		name === "subagent" ||
		forbiddenPrefixes.some((prefix) => name.startsWith(prefix))
	) {
		throw new Error(`Forbidden script tool: ${name}`);
	}
	if (!callable.some((tool) => tool.name === name)) throw new Error(`Tool is not callable: ${name}`);
}

async function checkInvocation(api: Invocation, ctx: Context, names: readonly string[]): Promise<void> {
	ctx.abortSignal?.throwIfAborted();
	const agent = await awaitWithContext(api.agent(ctx), ctx);
	if (!agent.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) throw new Error("Code mode is disabled.");
	for (const name of names) requireCallable(name, agent.callable);
}

async function dispatch(
	api: Invocation,
	ctx: Context,
	name: string,
	args: unknown,
	position: number,
): Promise<JsonValue> {
	if (position > 32) throw new Error("A script can make at most 32 nested calls.");
	if (!argumentsShape.check(args)) throw new Error("Nested tool arguments must be a JSON object.");
	await checkInvocation(api, ctx, [name]);
	ctx.abortSignal?.throwIfAborted();
	const result = await api.executeTool(name, args, ctx, { key: `petrus-${String(position)}` });
	return nestedOutput(name, result);
}

function nestedOutput(name: string, result: NestedResult): JsonValue {
	if (result.isError || result.structuredOutput === undefined) throw new Error(`Nested tool failed: ${name}`);
	return result.structuredOutput;
}

function approvedTools(
	api: Invocation,
	scope: ReturnType<typeof withCancel>,
	names: readonly string[],
): CodemodeSandbox["tools"] {
	let position = 0;
	return names.map((name) => ({
		name,
		async execute(args: unknown, { signal }: { readonly signal: AbortSignal }): Promise<JsonValue> {
			try {
				return await dispatch(api, withAbortSignal(signal, scope.context), name, args, ++position);
			} catch (error) {
				// A script must not catch a failed effect and report success or try again.
				scope.cancel(error);
				throw error;
			}
		},
	}));
}

function checkedResult(result: Awaited<ReturnType<CodemodeSandbox["execute"]>>): HandlerResult {
	if (!result.ok) throw new Error(`Script execution failed (${result.error.kind}).`);
	if (result.calls.some((call) => call.status !== "ok")) throw new Error("A nested call did not finish successfully.");
	if (!resultShape.check(result.value)) throw new TypeError("Expected a script result with variant and value.");
	if (Buffer.byteLength(JSON.stringify(result.value)) > 65_536) throw new RangeError("Script result exceeds 64 KiB.");
	return result.value;
}

/** Run one script during a live tool invocation. The caller owns authorization, concurrency and settlement. */
export async function runScript(
	api: Invocation,
	ctx: Context,
	workerUrl: WorkerUrl,
	script: Script,
	input: JsonObject,
): Promise<HandlerResult> {
	if (!timeout.check(script.timeoutMs)) throw new RangeError("Script timeout must be an integer from 1 to 30000 ms.");
	const scope = withCancel(withAbortSignal(AbortSignal.timeout(script.timeoutMs), ctx));
	const signal = scope.context.abortSignal;
	await checkInvocation(api, scope.context, script.allowedTools);
	let exited = Promise.resolve();
	const sandbox = new CodemodeSandbox({
		...(workerUrl === undefined ? {} : { workerUrl }),
		memoryLimitBytes: 64 * 1024 * 1024,
		timeoutMs: script.timeoutMs,
		tools: approvedTools(api, scope, script.allowedTools),
		acquireWorker() {
			// Loading wasm can outlive cancellation. Never start a late worker or release the session slot before exit.
			signal?.throwIfAborted();
			const worker = Promise.withResolvers<undefined>();
			exited = worker.promise;
			return () => {
				worker.resolve(undefined);
			};
		},
	});
	try {
		const result = await sandbox.execute('const input = load("input");\n' + script.code, {
			...(signal === undefined ? {} : { signal }),
			store: { input },
		});
		signal?.throwIfAborted();
		return checkedResult(result);
	} finally {
		scope.cancel();
		await sandbox.close();
		await exited;
	}
}
