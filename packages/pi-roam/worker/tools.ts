import type { Context, JsonValue } from "@earendil-works/pi-roam/v1";
import { arr, bool, int, obj, opt, str, unknown } from "@earendil-works/pi-roam/v1";
import type { OpenHarness, HarnessTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { compile } from "@earendil-works/pi-schema";
import { jsonValue } from "./json.ts";
import { abort, inspect, pendingScript, report, agentOutcome } from "./operations.ts";
import type { createAssistant } from "./assisted.ts";
import { targetsOf } from "../src/manifest.ts";
import type { openDefinitions, Version } from "./definitions.ts";
import { validateTarget } from "./agents.ts";
import { deliver, instances, start } from "./instances.ts";
import { EXECUTION_VERSION } from "./execution-version.ts";

const json = compile(jsonValue);
function data(input: unknown): JsonValue {
	if (!json.check(input)) throw new TypeError("Expected a JSON value");
	return input;
}
function reply(result: unknown): ReturnType<typeof answered> {
	return answered(data(JSON.parse(JSON.stringify(result))));
}
const request = str({ min: 1, max: 256 });
const run = str({ min: 1, max: 16 });
const main = { scope: "main", replay: "safe", structuredOutputSchema: unknown() } as const;
const capabilities = defineTool({
	name: "petrus__capabilities",
	description: "Show the execution version, net bindings and autonomous script support.",
	scope: "main",
	parameters: obj({}),
	structuredOutputSchema: obj({
		drivers: arr(str()),
		autonomous: bool(),
		conversation: str(),
		executionVersion: int(),
	}),
	replay: "safe",
	execute: (_, api) =>
		Promise.resolve(
			answered({
				drivers: ["agent", "delay", "human", "repository", "script"],
				autonomous: false,
				executionVersion: EXECUTION_VERSION,
				conversation: String(api.conversationId),
			}),
		),
});

type Definitions = Awaited<ReturnType<typeof openDefinitions>>;
function authoring(definitions: () => Promise<Definitions>): HarnessTool[] {
	return ["check", "play", "define"].map((name) =>
		defineTool({
			...main,
			name: `petrus__${name}`,
			// Replaying define after an upgrade could save the bundle under a different execution version.
			replay: name === "define" ? "unsafe" : "safe",
			description: `${name} a captured {source, modules?, scenario?, plays?, bindings?, startLimit?} bundle. Only define saves a checked version. Each binding is {driver, config}.`,
			parameters: obj({ bundle: unknown(), acknowledge: opt(bool()) }),
			async execute({ bundle, acknowledge }, _, ctx) {
				return reply(await (await definitions()).check(bundle, name === "define", acknowledge === true, ctx));
			},
		}),
	);
}
async function targets(open: OpenHarness, version: Version, ctx: Context): Promise<void> {
	for (const target of targetsOf(version.bundle)) await validateTarget(open, target, ctx);
}
/** Session-bound tool handlers wait for definition restoration, not the completion of workflow work. */
export function workflowTools(
	open: () => OpenHarness,
	definitions: () => Promise<Definitions>,
	assistant: ReturnType<typeof createAssistant>,
): HarnessTool[] {
	const runs = async (): Promise<ReturnType<typeof instances>> => {
		const current = await definitions();
		return instances(open().durable, current.get);
	};
	return [
		capabilities,
		...authoring(definitions),
		defineTool({
			...main,
			name: "petrus__start",
			description: "Start a pinned definition once for this request.",
			parameters: obj({ definition: str(), request }),
			async execute({ definition, request }, api, ctx) {
				const version = (await definitions()).get(definition);
				return answered(
					await start(
						open().durable,
						{
							version,
							registry: api.registry,
							request: `${String(api.conversationId)}:${request}`,
							validate: async () => {
								await targets(open(), version, ctx);
								const active = (await definitions()).get(definition);
								if (active !== version) throw new Error("Workflow harness changed");
							},
						},
						ctx,
					),
				);
			},
		}),
		defineTool({
			...main,
			name: "petrus__list",
			description: "List workflow runs with their execution version. Only compatible runs can be opened.",
			parameters: obj({}),
			async execute(_, __, ctx) {
				return answered(await (await runs()).list(ctx));
			},
		}),
		defineTool({
			...main,
			name: "petrus__inspect",
			description: "Inspect a run and its pending work.",
			parameters: obj({ run }),
			async execute({ run }, _, ctx) {
				return reply(await inspect(await (await runs()).lookup(run, ctx), ctx));
			},
		}),
		defineTool({
			...main,
			name: "petrus__abort",
			replay: "unsafe",
			description: "Request cancellation of one active firing.",
			parameters: obj({ run, operation: str({ min: 1 }) }),
			async execute({ run, operation }, _, ctx) {
				const target = await (await runs()).lookup(run, ctx);
				return answered({ status: await abort(target, operation, ctx) });
			},
		}),
		defineTool({
			name: "petrus__execute",
			replay: "unsafe",
			structuredOutputSchema: unknown(),
			description: "Invoke the pending stored script once from its target after a person grants it.",
			parameters: obj({ run, operation: str({ min: 1 }) }),
			async execute({ run, operation }, api, ctx) {
				const target = await (await runs()).lookup(run, ctx);
				const script = await pendingScript(target, operation, ctx);
				if (!script) return answered({ accepted: false, status: "not_found" });
				await validateTarget(open(), script.target, ctx);
				return answered(await assistant(target.h, target.id, operation, script, api, ctx));
			},
		}),
		defineTool({
			name: "petrus__report",
			replay: "unsafe",
			structuredOutputSchema: unknown(),
			description:
				"Report a declared outcome from the requested agent, with an optional reference and short summary.",
			parameters: obj({
				run,
				operation: str({ min: 1 }),
				variant: str({ min: 1 }),
				value: unknown(),
				artifact: opt(str({ min: 1, max: 512 })),
				summary: opt(str({ max: 2048 })),
			}),
			async execute({ run, operation, variant, value, artifact, summary }, api, ctx) {
				const target = await (await runs()).lookup(run, ctx);
				await validateTarget(open(), String(api.conversationId), ctx);
				return answered(
					await report(target, operation, agentOutcome(variant, data(value), artifact, summary), api, ctx),
				);
			},
		}),
		defineTool({
			...main,
			name: "petrus__deliver",
			description: "Send one source event with a stable request key.",
			parameters: obj({ run, request, transition: str(), variant: str(), value: unknown() }),
			async execute({ run, request, transition, variant, value }, api, ctx) {
				const target = await (await runs()).lookup(run, ctx);
				return answered(
					await deliver(
						target,
						`tool:${String(api.conversationId)}:${request}`,
						transition,
						variant,
						data(value),
						ctx,
					),
				);
			},
		}),
	];
}
