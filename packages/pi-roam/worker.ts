import { defineFacet, contribute, untilAborted } from "@earendil-works/pi-roam/v1";
import type { Extension } from "@earendil-works/pi-roam/v1/worker";
import { defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { petrus } from "./plugin.ts";
import { workflowTools } from "./worker/tools.ts";
import { serveConsole } from "./worker/console.ts";
import { instances } from "./worker/instances.ts";
import { createAssistant } from "./worker/assisted.ts";
import type { Definitions } from "./worker/definitions.ts";
import { openDefinitions } from "./worker/definitions.ts";
import { makeAgentPort } from "./worker/agents.ts";
import { repositoryDriver, repositoryReader } from "./worker/repository.ts";
import { sessionAccess } from "./worker/restoration.ts";

const facet = defineFacet((host) => {
	let current: () => OpenHarness | undefined = () => undefined;
	const access = sessionAccess<OpenHarness, Definitions>(() => current());
	function open(): OpenHarness {
		const value = current();
		if (!value) throw new Error("Workflow session unavailable");
		return value;
	}
	serveConsole(host, async () => {
		const definitions = await access.read();
		return instances(open().durable, definitions.get);
	});
	contribute(host, petrus.id("workflows"), (self) => {
		const session = self.registry(SessionHarness);
		const lifetime = new AbortController();
		self.onLive(async (ctx) => {
			await untilAborted(ctx);
			lifetime.abort();
		});
		current = () => (lifetime.signal.aborted ? undefined : session.value);
		const worker = self.registry(WorkerRuntime);
		const tools = defineExtension({
			name: petrus.id("workflows"),
			tools: workflowTools(
				open,
				access.read,
				createAssistant(worker.value.codemode.worker, worker.value.session, lifetime.signal),
			),
		});
		const native = [repositoryDriver(repositoryReader(self, worker.value.session, open))];
		const plugins = self.writable<readonly Extension[]>([tools]);
		self.contribute(HarnessPlugins, plugins);
		self.on(session, async ({ value }, ctx) => {
			plugins.set([tools]);
			if (!value) return;
			await access.restore(value, () =>
				openDefinitions(
					{
						harness: value.durable,
						env: { clock: { now: Date.now }, agentPort: makeAgentPort(value, lifetime.signal) },
						native,
						publish(extensions) {
							if (value !== open()) throw new Error("Workflow harness changed");
							plugins.set([tools, ...extensions]);
						},
					},
					ctx,
				),
			);
		});
	});
});
export { facet as default };
