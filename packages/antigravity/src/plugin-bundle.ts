import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CI_FIXER_AGENT, PETRUS_ARCHITECT_SKILL, PR_REVIEWER_AGENT } from "./plugin-content.ts";

/** The name of the plugin, of its sidecar and of its MCP server. */
export const PETRUS_PLUGIN_NAME = "petrus";

/** The access grant that lets conversations started by the sidecar call `petrus_settle` without asking. */
export const SETTLE_ACCESS_GRANT = "mcp(petrus_petrus/petrus_settle)";

/** The Stop hook's timeout in seconds: the hook itself waits at most 150 ms for the host and then fails open. */
export const STOP_HOOK_TIMEOUT_SECONDS = 2;

/** The settings of a generated plugin bundle. Every path is absolute. */
export type AntigravityPluginOptions = {
	/** The `packages/antigravity` folder, whose `bin/` scripts and `dist/ui` the bundle runs. */
	readonly packageDir: string;
	/** The Unix socket on which the sidecar serves the host to the MCP server and the Stop hook. */
	readonly socketPath: string;
	/** The JSON-lines file in which the Stop hook records alerts for the Control Panel. */
	readonly alertsPath: string;
	/** The Node.js executable (default `node`). */
	readonly nodeExecutable?: string;
	/** Workspace folders the sidecar's conversations may access (`agent_permissions.workspace_uris`). */
	readonly workspaceUris?: readonly string[];
	/** Pre-approved permissions besides `petrus_settle`, such as `command(git diff)`. */
	readonly accessGrants?: readonly string[];
	/** When set, the SQLite file of a local host that the MCP server opens if no sidecar answers (`agy` CLI, other clients). */
	readonly mcpAutoStartDb?: string;
};

/** One generated file: its path inside the plugin folder and its text. */
export type PluginFile = { readonly path: string; readonly text: string };

/** Where Antigravity looks for the plugin and where the Petrus sidecar keeps its state. */
export type AntigravityPaths = {
	readonly pluginDir: string;
	readonly configPath: string;
	readonly dataDir: string;
	readonly socketPath: string;
	readonly alertsPath: string;
	readonly sqlitePath: string;
};

/**
 * The default paths under a home folder. The data folder is the one Antigravity gives the `petrus/petrus` sidecar
 * as `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, so the sidecar, the MCP server and the Stop hook agree on the socket.
 */
export function defaultAntigravityPaths(homeDir: string): AntigravityPaths {
	const dataDir = join(homeDir, ".gemini", "antigravity", "sidecar_data", "petrus", "petrus", "data");
	return {
		pluginDir: join(homeDir, ".gemini", "config", "plugins", PETRUS_PLUGIN_NAME),
		configPath: join(homeDir, ".gemini", "config", "config.json"),
		dataDir,
		socketPath: join(dataDir, "petrus.sock"),
		alertsPath: join(dataDir, "stop-alerts.jsonl"),
		sqlitePath: join(dataDir, "petrus.sqlite"),
	};
}

/** Read-only git commands that the bundled reviewers may run unattended. */
const DEFAULT_ACCESS_GRANTS: readonly string[] = [
	SETTLE_ACCESS_GRANT,
	"mcp(petrus_petrus/petrus_status)",
	"command(git diff)",
	"command(git log)",
	"command(git show)",
	"command(git status)",
];

/**
 * The files of the Petrus plugin for Antigravity: `plugin.json`, the `petrus` sidecar with its Web UI in the aux
 * pane, the MCP server, the Stop hook, the `petrus-architect` skill and the `pr-reviewer` and `ci-fixer` agents.
 */
export function antigravityPluginFiles(options: AntigravityPluginOptions): readonly PluginFile[] {
	return [
		{ path: "plugin.json", text: json(pluginManifest()) },
		{ path: "sidecars/petrus/sidecar.json", text: json(sidecarConfig(options)) },
		{ path: "mcp_config.json", text: json(mcpConfig(options)) },
		{ path: "hooks.json", text: json(hooksConfig(options)) },
		{ path: "skills/petrus-architect/SKILL.md", text: PETRUS_ARCHITECT_SKILL },
		{ path: "agents/pr-reviewer.md", text: PR_REVIEWER_AGENT },
		{ path: "agents/ci-fixer.md", text: CI_FIXER_AGENT },
	];
}

/** Writes the plugin bundle into `targetDir` (for example `~/.gemini/config/plugins/petrus`) and lists the files. */
export async function writeAntigravityPlugin(
	targetDir: string,
	options: AntigravityPluginOptions,
): Promise<readonly string[]> {
	const files = antigravityPluginFiles(options);
	for (const file of files) {
		const path = join(targetDir, file.path);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, file.text, "utf8");
	}
	return files.map((file) => file.path);
}

function json(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function pluginManifest(): object {
	return {
		name: PETRUS_PLUGIN_NAME,
		displayName: "Petrus",
		description:
			"Durable coloured Petri net workflows for agents: author and verify .pnet nets, run them with agent, human and shell steps, and steer them from a live Control Panel.",
		suggestedPrompts: [
			"Design a Petrus workflow that reviews each commit, runs CI and asks me before publishing",
			"Check and play examples/pr-readiness/nets/readiness.pnet, then deploy it",
			"Show me what my running Petrus instances are waiting for",
		],
	};
}

function binPath(options: AntigravityPluginOptions, name: string): string {
	return join(options.packageDir, "bin", `${name}.ts`);
}

function sidecarConfig(options: AntigravityPluginOptions): object {
	return {
		// Must be `"node"` (not an absolute path) so Antigravity injects its `sidecar_sdk` loader hook (`preload.js`).
		command: "node",
		args: [binPath(options, "petrus-sidecar")],
		env: {
			PETRUS_SOCKET: options.socketPath,
			PETRUS_ALERTS: options.alertsPath,
			PETRUS_UI_DIR: join(options.packageDir, "dist", "ui"),
		},
		restart_policy: "always",
		display_name: "Petrus",
		description: "Runs the Petrus host and its Control Panel: decisions that need you, instances and the live net.",
		has_web_ui: true,
		agent_permissions: {
			workspace_uris: [...(options.workspaceUris ?? [])],
			access_grants: [...new Set([...DEFAULT_ACCESS_GRANTS, ...(options.accessGrants ?? [])])],
		},
		ui_config: {
			display_name: "Petrus",
			views: [{ path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", title: "Petrus" }],
		},
	};
}

function mcpConfig(options: AntigravityPluginOptions): object {
	const autoStart = options.mcpAutoStartDb !== undefined ? ["--auto-start", options.mcpAutoStartDb] : [];
	return {
		mcpServers: {
			[PETRUS_PLUGIN_NAME]: {
				command: options.nodeExecutable ?? "node",
				args: [binPath(options, "petrus-mcp"), "--socket", options.socketPath, ...autoStart],
				env: { PETRUS_PLUGIN_ROOT: "${PLUGIN_ROOT}", PETRUS_PLUGIN_DATA: "${PLUGIN_DATA}" },
			},
		},
	};
}

/** Quotes a word for `sh -c`, which runs hook commands. */
function shellWord(word: string): string {
	return `'${word.replaceAll("'", `'"'"'`)}'`;
}

function hooksConfig(options: AntigravityPluginOptions): object {
	const command = [
		options.nodeExecutable ?? "node",
		binPath(options, "petrus-stop-hook"),
		"--socket",
		options.socketPath,
		"--alerts",
		options.alertsPath,
	]
		.map((word) => shellWord(word))
		.join(" ");
	return {
		"petrus-settle-guard": {
			Stop: [{ type: "command", command, timeout: STOP_HOOK_TIMEOUT_SECONDS }],
		},
	};
}
