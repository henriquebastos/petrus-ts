import { arr, bool, defineFacet, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-roam/v1";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { capture, inspect } from "./native.ts";
import { policyProbe } from "./policy.ts";

const echo = defineTool({
	name: "control__echo",
	description: "Report who called this tool.",
	parameters: obj({}),
	structuredOutputSchema: str(),
	execute: (_, api) => Promise.resolve(answered(`echo from ${api.caller}`)),
});

const calls = {
	codemode: { name: "codemode", args: { code: "return await tools.control__echo({})" } },
	bash: { name: "bash", args: { command: "printf written > marker; cat marker" } },
	blocked: { name: "bash", args: { command: "printf denied > marker" } },
	spawn: { name: "pi__subagents__tools__spawn", args: { name: "reader", task: "Reply once.", once: true, tools: [] } },
};

const invoke = defineTool({
	name: "control__invoke",
	direct: true,
	description: "Report the result of one nested tool call.",
	parameters: obj({ target: oneOf("codemode", "bash", "blocked", "spawn") }),
	structuredOutputSchema: obj({
		isError: bool(),
		diagnostics: arr(obj({ severity: str(), code: opt(str()), message: str() })),
		value: opt(unknown()),
	}),
	async execute({ target }, api, context) {
		const { name, args } = calls[target];
		const result = await api.executeTool(name, args, context);
		const { isError, diagnostics, structuredOutput } = result;
		return answered({
			isError,
			diagnostics: [...diagnostics],
			...(structuredOutput === undefined ? {} : { value: structuredOutput }),
		});
	},
});

const gate = hook(ToolTask, {
	beforeTool(call) {
		if (call.parent && call.name === "bash" && call.arguments.command === calls.blocked.args.command)
			return { block: "denied by control" };
		return undefined;
	},
});

const facet = defineFacet((host, self) => {
	policyProbe(host);
	self.contribute(HarnessPlugins, [
		defineExtension({ name: "control", tools: [invoke, echo, capture], hooks: [gate], tasks: [inspect] }),
	]);
});
export { facet as default };
