import { awaitWithContext, bool, contribute, obj, plugin } from "@earendil-works/pi-roam/v1";
import type { Agent } from "@earendil-works/pi-roam/v1/worker";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";

const control = plugin("local.control");
const selection = obj({ codemode: bool(), bash: bool() });

/** Let the test change permissions between two reads in one invocation. */
export const MidCall = control.registry<never, { readonly started: Promise<void>; readonly resume: () => void }>(
	"mid-call",
	{ version: 1 },
);

function selected(agent: Agent): { readonly codemode: boolean; readonly bash: boolean } {
	return {
		codemode: agent.tools.some((tool) => tool.name === "codemode"),
		bash: agent.callable.some((tool) => tool.name === "bash"),
	};
}

/** Register a tool that compares the invocation snapshot with the current conversation. */
export function policyProbe(host: Parameters<typeof contribute>[0]): void {
	const started = Promise.withResolvers<undefined>();
	const resume = Promise.withResolvers<undefined>();
	host.serve(MidCall, {
		compose: () => ({
			started: started.promise,
			resume: () => {
				resume.resolve(undefined);
			},
		}),
	});
	contribute(host, control.id("policy"), (self) => {
		const harness = self.registry(SessionHarness);
		const policy = defineTool({
			name: "control__policy",
			direct: true,
			description: "Compare the tool selection before and after revocation.",
			parameters: obj({}),
			structuredOutputSchema: obj({ before: selection, invocation: selection, conversation: selection }),
			async execute(_, api, context) {
				const before = selected(await api.agent(context));
				started.resolve(undefined);
				await awaitWithContext(resume.promise, context);
				const current = await harness.value?.durable.conversation(api.conversationId, context);
				if (!current) throw new Error("The conversation closed");
				const conversation = selected(await current.agent(context));
				const invocation = selected(await api.agent(context));
				return answered({ before, invocation, conversation });
			},
		});
		self.contribute(HarnessPlugins, [defineExtension({ name: control.id("selection"), tools: [policy] })]);
	});
}
