import type { Context } from "@earendil-works/pi-roam/v1";
import { obj, str } from "@earendil-works/pi-roam/v1";
import type { NestedToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import { CodemodeSandbox, defineTask } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";

async function sandbox(signal: AbortSignal): Promise<unknown> {
	const vm = new CodemodeSandbox({
		tools: [{ name: "identity", execute: () => "injected" }],
		memoryLimitBytes: 64 * 1024 * 1024,
		timeoutMs: 30_000,
	});
	try {
		const result = await vm.execute(
			`return {
			tools: ALL_TOOLS.map(tool => tool.name), value: await tools.identity({}),
			bash: "bash" in tools, echo: "control__echo" in tools
		}`,
			{ signal },
		);
		if (!result.ok) throw new Error(result.error.message);
		return result.value;
	} finally {
		await vm.close();
	}
}

let saved: ((context: Context) => Promise<NestedToolExecutionResult>) | undefined;

/** The same nested call runs once in the invocation and once after the turn ends. */
export const capture = defineTool({
	name: "control__capture",
	description: "Save the call to test its lifetime.",
	direct: true,
	parameters: obj({}),
	structuredOutputSchema: str(),
	async execute(_, api, context) {
		saved = (ctx) => api.executeTool("control__echo", {}, ctx);
		return answered((await saved(context)).structuredOutput ?? null);
	},
});

async function previous(context: Context): Promise<unknown> {
	if (!saved) throw new Error("No saved call");
	const call = saved;
	saved = undefined;
	try {
		return await call(context);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return error.message;
	}
}

/** Run outside the agent turn in an ownerless Durable conversation. */
export const inspect = defineTask<"sandbox" | "previous", { readonly phase: "run" }, unknown>({
	name: "control.inspect",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		async run(task, runtime, context) {
			const result = task.input === "sandbox" ? await sandbox(runtime.signal) : await previous(context);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
		},
	},
	abort: (_, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
