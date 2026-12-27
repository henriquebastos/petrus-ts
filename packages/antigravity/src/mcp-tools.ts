import { basename, isAbsolute, resolve } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { WorkflowManifest } from "@petrus/host";
import { parseWorkflowManifest } from "@petrus/host";
import { messageOf } from "./secrets.ts";
import type { PetrusCaller } from "./connect.ts";
import type { NetFiles, ReadTextFile } from "./net-files.ts";
import { readNetFiles } from "./net-files.ts";

/** What a tool needs: the host, the files of the workspace, and the folder that relative paths start from. */
export type ToolContext = {
	readonly caller: () => Promise<PetrusCaller>;
	readonly readFile: ReadTextFile;
	readonly cwd: string;
};

/** One MCP tool: its name, its description for the model, its JSON Schema, and what it does. */
export type PetrusTool = {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Schema;
	readonly run: (args: unknown, context: ToolContext) => Promise<JsonValue>;
};

function defineTool<S extends Schema>(spec: {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: S;
	readonly run: (args: Static<S>, context: ToolContext) => Promise<JsonValue>;
}): PetrusTool {
	const validator = compile(spec.inputSchema);
	return {
		name: spec.name,
		description: spec.description,
		inputSchema: spec.inputSchema,
		run: (args, context) => {
			const parsed = validator.validate(args);
			if (!parsed.ok) {
				const problems = parsed.errors.map((error) => `"${error.path}" ${error.message}`).join("; ");
				return Promise.reject(new TypeError(`invalid arguments for ${spec.name}: ${problems}`));
			}
			return spec.run(parsed.value, context);
		},
	};
}

const netSource = {
	netFile: opt(str({ minLength: 1, description: "Path of the .pnet file, absolute or relative to the workspace." })),
	pnetSource: opt(str({ description: "The .pnet text, when there is no file." })),
};
const instanceIdSchema = union([int({ minimum: 0 }), str({ minLength: 1 })]);
const markingSchema = map(arr(unknown()));

function absolute(context: ToolContext, path: string): string {
	return isAbsolute(path) ? path : resolve(context.cwd, path);
}

/** The net of a tool call: the file and its sub-nets, or the inline text. */
function netOf(context: ToolContext, args: { readonly netFile?: string; readonly pnetSource?: string }): NetFiles {
	if (args.netFile !== undefined) {
		return readNetFiles(absolute(context, args.netFile), context.readFile);
	}
	if (args.pnetSource !== undefined) {
		return { netFile: "net.pnet", pnetSource: args.pnetSource, subFiles: undefined };
	}
	throw new TypeError("give netFile or pnetSource");
}

function netArgs(net: NetFiles): Record<string, unknown> {
	return {
		pnetSource: net.pnetSource,
		netFile: basename(net.netFile),
		...(net.subFiles !== undefined ? { subFiles: net.subFiles } : {}),
	};
}

const checkTool = defineTool({
	name: "petrus_check",
	description:
		"Check a .pnet net: parse errors with lines, boundedness (PA301), proper completion (PA302), dead transitions (PA303) and invariants (PA304/PA305).",
	inputSchema: obj({ ...netSource, maxStates: opt(int({ minimum: 1 })) }),
	run: async (args, context) => {
		const net = netOf(context, args);
		const caller = await context.caller();
		return caller.call("check", {
			...netArgs(net),
			...(args.maxStates !== undefined ? { maxStates: args.maxStates } : {}),
		});
	},
});

const playTool = defineTool({
	name: "petrus_play",
	description: "Run a .play scenario against a .pnet net and report each step that does not hold.",
	inputSchema: obj({
		...netSource,
		playFile: opt(str({ minLength: 1 })),
		playSource: opt(str()),
	}),
	run: async (args, context) => {
		const net = netOf(context, args);
		const playSource = args.playFile !== undefined ? readRequired(context, args.playFile) : args.playSource;
		if (playSource === undefined) {
			throw new TypeError("give playFile or playSource");
		}
		const caller = await context.caller();
		return caller.call("play", { ...netArgs(net), playSource });
	},
});

function readRequired(context: ToolContext, path: string): string {
	const full = absolute(context, path);
	const text = context.readFile(full);
	if (text === undefined) {
		throw new Error(`file not found: ${full}`);
	}
	return text;
}

const bindingSchema = obj({ driver: str({ minLength: 1 }), config: map(unknown()) });

const deploySchema = obj({
	manifestFile: opt(
		str({ minLength: 1, description: "workflow.toml or workflow.json with net, bindings and ingress." }),
	),
	...netSource,
	workflowId: opt(str({ minLength: 1 })),
	bindings: opt(map(bindingSchema)),
	startLimit: opt(int({ minimum: 0 })),
	start: opt(bool({ description: "Also start one instance of the deployed version." })),
	initialTokens: opt(markingSchema),
});

type DeployArgs = Static<typeof deploySchema>;

/** The `deploy` request of a tool call: from a manifest file, or from a net and its bindings. */
function deployRequest(
	context: ToolContext,
	args: DeployArgs,
): { readonly netFile: string; readonly body: Record<string, unknown> } {
	if (args.manifestFile !== undefined) {
		return manifestDeployRequest(context, absolute(context, args.manifestFile), args.workflowId);
	}
	if (args.workflowId === undefined) {
		throw new TypeError("give manifestFile, or workflowId with netFile or pnetSource");
	}
	const net = netOf(context, args);
	const body = {
		workflowId: args.workflowId,
		...deployNetArgs(net),
		bindings: args.bindings ?? {},
		...(args.startLimit !== undefined ? { startLimit: args.startLimit } : {}),
	};
	return { netFile: net.netFile, body };
}

function manifestDeployRequest(
	context: ToolContext,
	manifestFile: string,
	workflowOverride: string | undefined,
): { readonly netFile: string; readonly body: Record<string, unknown> } {
	const manifest = readManifest(context, manifestFile);
	if (manifest.net === undefined) {
		throw new Error(`manifest ${manifestFile} must name its .pnet file in "net"`);
	}
	const net = readNetFiles(resolve(manifestFile, "..", manifest.net), context.readFile);
	const body = {
		workflowId: workflowOverride ?? manifest.workflowId,
		...deployNetArgs(net),
		bindings: manifest.bindings,
		...manifestExtras(manifest),
	};
	return { netFile: net.netFile, body };
}

function deployNetArgs(net: NetFiles): Record<string, unknown> {
	return { pnetSource: net.pnetSource, ...(net.subFiles !== undefined ? { subFiles: net.subFiles } : {}) };
}

function readManifest(context: ToolContext, manifestFile: string): WorkflowManifest {
	const format = manifestFile.endsWith(".json") ? "json" : "toml";
	const parsed = parseWorkflowManifest(readRequired(context, manifestFile), format);
	if (!parsed.ok) {
		throw new Error(`invalid manifest ${manifestFile}: ${parsed.error}`);
	}
	return parsed.value;
}

function manifestExtras(manifest: WorkflowManifest): Record<string, unknown> {
	return {
		...(manifest.ingress !== undefined ? { ingress: manifest.ingress } : {}),
		...(manifest.startLimit !== undefined ? { startLimit: manifest.startLimit } : {}),
	};
}

const deployResult = compile(obj({ workflowId: str(), versionId: str() }, { open: true }));

const deployTool = defineTool({
	name: "petrus_deploy",
	description:
		"Deploy a workflow version (immutable, content-addressed) from a manifest or from a .pnet with driver bindings; optionally start an instance.",
	inputSchema: deploySchema,
	run: async (args, context) => {
		const request = deployRequest(context, args);
		const caller = await context.caller();
		const deployed = await caller.call("deploy", request.body);
		if (args.start !== true) {
			return deployed;
		}
		const version = deployResult.validate(deployed);
		if (!version.ok) {
			throw new Error("deploy answered without workflowId and versionId");
		}
		const started = await caller.call("start", {
			workflowId: version.value.workflowId,
			versionId: version.value.versionId,
			...(args.initialTokens !== undefined ? { initialTokens: args.initialTokens } : {}),
			metadata: { netFile: request.netFile },
		});
		return { deployed, started };
	},
});

const deliverTool = defineTool({
	name: "petrus_deliver",
	description: "Fire an ordered batch of source transitions. Retry the same events with the same deliveryKey.",
	inputSchema: obj({
		instanceId: instanceIdSchema,
		deliveryKey: str({ minLength: 1 }),
		events: arr(
			obj({
				transition: str({ minLength: 1 }),
				binding: opt(map(unknown())),
				result: opt(obj({ variant: str({ minLength: 1 }), value: unknown() })),
			}),
			{ minItems: 1 },
		),
	}),
	run: async (args, context) => {
		const caller = await context.caller();
		return caller.call("deliver", { ...args, instanceId: String(args.instanceId), integration: "antigravity.mcp" });
	},
});

const settleTool = defineTool({
	name: "petrus_settle",
	description:
		"Report the result of the Petrus operation you were dispatched for. Use the instanceId, operationId and one of the variants named in your prompt.",
	inputSchema: obj({
		instanceId: instanceIdSchema,
		operationId: str({ minLength: 1 }),
		variant: str({ minLength: 1 }),
		value: opt(unknown()),
		summary: opt(str()),
		artifactId: opt(str({ minLength: 1 })),
	}),
	run: async (args, context) => {
		const caller = await context.caller();
		const { instanceId, operationId, ...result } = args;
		return caller.call("settle", { instanceId: String(instanceId), operationId, result });
	},
});

const statusTool = defineTool({
	name: "petrus_status",
	description:
		"Show one instance (marking, in-flight and pending operations, budget) or, without instanceId, all instances and the inbox.",
	inputSchema: obj({ instanceId: opt(instanceIdSchema) }),
	run: async (args, context) => {
		const caller = await context.caller();
		if (args.instanceId !== undefined) {
			return caller.call("snapshot", { instanceId: String(args.instanceId) });
		}
		const inbox = await caller.call("inbox", {});
		try {
			const instances = await caller.call("listInstances", {});
			return { instances, inbox };
		} catch (error) {
			return { inbox, instanceListError: messageOf(error) };
		}
	},
});

/** The tools of the Petrus MCP server, in the order `tools/list` shows them. */
export const petrusTools: readonly PetrusTool[] = [
	checkTool,
	playTool,
	deployTool,
	deliverTool,
	settleTool,
	statusTool,
];
