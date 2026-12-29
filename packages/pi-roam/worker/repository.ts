import type { Context, PiRoamPrincipal, Reference, SessionId } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { Vcs } from "@earendil-works/pi-roam/v1/vcs";
import { defineTask, ROOT_CONVERSATION_ID, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { obj } from "@earendil-works/pi-schema";
import type { DriverExtension } from "@petrus/drivers";
import { defineDriver } from "@petrus/drivers";
import type { ExecutionInput, HandlerResult, HandlerTransition } from "@petrus/runtime";
import { execution } from "@petrus/runtime";

type Read = (ctx: Context) => Promise<boolean>;
type StackScope = Context & {
	readonly principal: PiRoamPrincipal | undefined;
	get(contract: typeof Vcs, params: { readonly session: SessionId }): Promise<Pick<Reference<typeof Vcs>, "stack">>;
};
type WorkerHost = { root(call: (scope: StackScope) => Promise<boolean>, ctx: Context): Promise<boolean> };
type Worker = { registry(token: typeof WorkerRuntime): { readonly value: { readonly host: WorkerHost } } };
type RootHarness = Pick<OpenHarness, "location">;

/** Probe the root folder as the owner session worker. False means no backend detected a repository. */
export function repositoryReader(self: Worker, session: SessionId, open: () => RootHarness): Read {
	const runtime = self.registry(WorkerRuntime);
	return (ctx) =>
		runtime.value.host.root(async (scope) => {
			if (scope.principal?.kind !== "worker" || scope.principal.session !== session) {
				throw new Error("The repository reader requires the owner session worker.");
			}
			const at = await open().location(conversationKey(ROOT_CONVERSATION_ID), scope);
			if (!at) throw new Error("The root conversation has no working folder.");
			const review = await scope.get(Vcs, { session });
			return (await review.stack({ at }, scope)).kind === "repository";
		}, ctx);
}

function requireResults(transition: HandlerTransition): void {
	const { variants } = transition;
	const required = ["found", "undetected"];
	if (
		Object.keys(variants).length !== required.length ||
		required.some((name) => variants[name]?.value.name !== "UNIT")
	) {
		throw new TypeError(`${transition.id}: the repository driver requires the UNIT variants found and undetected.`);
	}
}

/** Bind a read-only repository probe. Do not publish a result if the read fails or the task stops. */
export function repositoryDriver(read: Read): DriverExtension {
	return defineDriver({
		kind: "repository",
		configSchema: obj({}),
		bind(transition, _, { namespace }) {
			requireResults(transition);
			const task = defineTask<ExecutionInput, { readonly phase: "probe" }, HandlerResult>({
				name: JSON.stringify(["petrus.driver", "repository", namespace, transition.id]),
				version: 1,
				initial: () => ({ phase: "probe" }),
				phases: {
					async probe(_task, runtime, ctx) {
						const result = { variant: (await read(ctx)) ? "found" : "undetected", value: null };
						await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
					},
				},
				abort: (_task, runtime, ctx) =>
					runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
			});
			return execution(transition, task);
		},
	});
}
