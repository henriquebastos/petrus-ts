import { join } from "node:path";
import type { Schema, Static } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, map, obj, opt, str } from "@earendil-works/pi-schema";
import { validateCustomAgentFrontmatter } from "./custom-agents.ts";
import type { AntigravityEnvironment } from "./environment.ts";
import type { ReadTextFile } from "./net-files.ts";
import type { AntigravityPaths } from "./plugin-bundle.ts";
import { PETRUS_PLUGIN_NAME, SETTLE_ACCESS_GRANT, STOP_HOOK_TIMEOUT_SECONDS } from "./plugin-bundle.ts";

/** One check of the doctor: `fail` breaks dispatch, `warn` needs the user's attention. */
export type DoctorCheck = {
	readonly name: string;
	readonly status: "pass" | "warn" | "fail";
	readonly detail: string;
};

/** The doctor's report: `ok` when no check failed. */
export type DoctorReport = { readonly ok: boolean; readonly checks: readonly DoctorCheck[] };

/** The seams of `runAntigravityDoctor`. */
export type DoctorOptions = {
	readonly paths: AntigravityPaths;
	readonly readFile: ReadTextFile;
	readonly fileExists: (path: string) => boolean;
	readonly listDir: (path: string) => readonly string[];
	readonly environment: AntigravityEnvironment;
	/** Probes the sidecar's host over its socket; `true` when it answers `health`. */
	readonly probe?: () => Promise<boolean>;
};

const SIDECAR_ID = `${PETRUS_PLUGIN_NAME}/${PETRUS_PLUGIN_NAME}`;

const pluginSchema = obj({ name: str() }, { open: true });
const sidecarSchema = obj(
	{
		args: arr(str()),
		env: opt(map(str())),
		restart_policy: opt(str()),
		has_web_ui: opt(bool()),
		agent_permissions: opt(obj({ access_grants: opt(arr(str())) }, { open: true })),
		ui_config: opt(obj({ views: arr(obj({ entrypoint: str() }, { open: true })) }, { open: true })),
	},
	{ open: true },
);
const mcpSchema = obj({ mcpServers: map(obj({ args: opt(arr(str())) }, { open: true })) }, { open: true });
const hooksSchema = map(obj({ Stop: opt(arr(obj({ timeout: opt(int()) }, { open: true }))) }, { open: true }));
const configSchema = obj(
	{ sidecars: opt(map(obj({ enabled: opt(bool()), projectId: opt(str()) }, { open: true }))) },
	{ open: true },
);

/**
 * Checks an installed Petrus plugin: the manifest, the sidecar (Web UI in the aux pane, restart policy, the
 * `petrus_settle` grant, the built UI), the MCP server, the Stop hook's timeout, every Custom Agent's frontmatter,
 * whether the user enabled the sidecar and gave it a `projectId` (without one, `agentapi` cannot start
 * conversations), and whether the sidecar answers.
 */
export async function runAntigravityDoctor(options: DoctorOptions): Promise<DoctorReport> {
	const checks = [
		checkPlugin(options),
		checkSidecar(options),
		checkUiBundle(options),
		checkMcp(options),
		checkHooks(options),
		...checkAgents(options),
		checkEnablement(options),
		await checkRunning(options),
	];
	return { ok: checks.every((check) => check.status !== "fail"), checks };
}

function pass(name: string, detail: string): DoctorCheck {
	return { name, status: "pass", detail };
}

function fail(name: string, detail: string): DoctorCheck {
	return { name, status: "fail", detail };
}

function warn(name: string, detail: string): DoctorCheck {
	return { name, status: "warn", detail };
}

/** Reads and validates a JSON file of the plugin; a missing or invalid file is the error text. */
function readJson<T>(options: DoctorOptions, path: string, schema: Schema<T>): T | string {
	const text = options.readFile(path);
	if (text === undefined) {
		return `missing ${path}`;
	}
	const value = parseOrUndefined(text);
	const parsed = compile(schema).validate(value);
	return parsed.ok ? parsed.value : `invalid ${path}`;
}

function parseOrUndefined(text: string): unknown {
	try {
		const value: unknown = JSON.parse(text);
		return value;
	} catch {
		return undefined;
	}
}

function checkPlugin(options: DoctorOptions): DoctorCheck {
	const manifest = readJson(options, join(options.paths.pluginDir, "plugin.json"), pluginSchema);
	if (typeof manifest === "string") {
		return fail("plugin", `${manifest}: run "petrus-antigravity install"`);
	}
	return manifest.name === PETRUS_PLUGIN_NAME
		? pass("plugin", `installed at ${options.paths.pluginDir}`)
		: fail("plugin", `plugin.json names "${manifest.name}", expected "${PETRUS_PLUGIN_NAME}"`);
}

type SidecarConfig = Static<typeof sidecarSchema>;

function sidecarConfigOf(options: DoctorOptions): SidecarConfig | string {
	return readJson(options, join(options.paths.pluginDir, "sidecars", "petrus", "sidecar.json"), sidecarSchema);
}

function checkSidecar(options: DoctorOptions): DoctorCheck {
	const config = sidecarConfigOf(options);
	if (typeof config === "string") {
		return fail("sidecar", config);
	}
	const problems = sidecarProblems(config, options);
	return problems.length === 0
		? pass("sidecar", "Web UI in the aux pane, restart always")
		: fail("sidecar", problems.join("; "));
}

function sidecarProblems(config: SidecarConfig, options: DoctorOptions): readonly string[] {
	const rules: readonly (readonly [boolean, string])[] = [
		[config.has_web_ui === true, "has_web_ui is not true"],
		[viewsOf(config).some((view) => view.entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"), "no AUX_PANE view"],
		[config.restart_policy === "always", 'restart_policy is not "always"'],
		[grantsOf(config).includes(SETTLE_ACCESS_GRANT), `access_grants lacks ${SETTLE_ACCESS_GRANT}`],
		[fileListed(config.args[0], options), "the sidecar script does not exist"],
	];
	return rules.filter(([holds]) => !holds).map(([, problem]) => problem);
}

function viewsOf(config: SidecarConfig): readonly { readonly entrypoint: string }[] {
	return config.ui_config?.views ?? [];
}

function grantsOf(config: SidecarConfig): readonly string[] {
	return config.agent_permissions?.access_grants ?? [];
}

function fileListed(path: string | undefined, options: DoctorOptions): boolean {
	return path !== undefined && options.fileExists(path);
}

function checkUiBundle(options: DoctorOptions): DoctorCheck {
	const config = sidecarConfigOf(options);
	const uiDir = typeof config === "string" ? undefined : config.env?.PETRUS_UI_DIR;
	if (uiDir !== undefined && options.fileExists(join(uiDir, "index.html"))) {
		return pass("ui", `built at ${uiDir}`);
	}
	return warn("ui", 'the Control Panel is not built: run "pnpm --filter @petrus/antigravity build:ui"');
}

function checkMcp(options: DoctorOptions): DoctorCheck {
	const config = readJson(options, join(options.paths.pluginDir, "mcp_config.json"), mcpSchema);
	if (typeof config === "string") {
		return fail("mcp", config);
	}
	const script = mcpScript(config);
	return fileListed(script, options)
		? pass("mcp", `server "${PETRUS_PLUGIN_NAME}" runs ${script ?? ""}`)
		: fail("mcp", `server "${PETRUS_PLUGIN_NAME}" is missing or its script does not exist`);
}

function mcpScript(config: Static<typeof mcpSchema>): string | undefined {
	return config.mcpServers[PETRUS_PLUGIN_NAME]?.args?.[0];
}

function checkHooks(options: DoctorOptions): DoctorCheck {
	const config = readJson(options, join(options.paths.pluginDir, "hooks.json"), hooksSchema);
	if (typeof config === "string") {
		return fail("hooks", config);
	}
	const stops = Object.values(config).flatMap((hook) => hook.Stop ?? []);
	const bounded = stops.length > 0 && stops.every((stop) => (stop.timeout ?? 30) <= STOP_HOOK_TIMEOUT_SECONDS);
	return bounded
		? pass("hooks", `Stop hook with a ${String(STOP_HOOK_TIMEOUT_SECONDS)} s timeout`)
		: fail("hooks", `no Stop hook, or one with a timeout above ${String(STOP_HOOK_TIMEOUT_SECONDS)} s`);
}

function checkAgents(options: DoctorOptions): readonly DoctorCheck[] {
	const dir = join(options.paths.pluginDir, "agents");
	const files = options.listDir(dir).filter((name) => name.endsWith(".md"));
	if (files.length === 0) {
		return [warn("agents", `no Custom Agents in ${dir}`)];
	}
	return files.map((file) => checkAgent(file, options.readFile(join(dir, file)) ?? ""));
}

function checkAgent(file: string, markdown: string): DoctorCheck {
	const result = validateCustomAgentFrontmatter(markdown);
	return result.ok
		? pass(`agent ${file}`, `"${result.frontmatter.name}" is valid`)
		: fail(`agent ${file}`, result.problems.join("; "));
}

function checkEnablement(options: DoctorOptions): DoctorCheck {
	const entry = sidecarEntry(options) ?? {};
	const projectId = projectIdOf(options.environment.projectId, entry.projectId);
	if (projectId === "") {
		return fail("project", `enable the "${SIDECAR_ID}" sidecar and choose its project: agentapi needs a projectId`);
	}
	return entry.enabled === false
		? warn("project", `the "${SIDECAR_ID}" sidecar is disabled`)
		: pass("project", `conversations start in project ${projectId}`);
}

function projectIdOf(fromEnvironment: string | undefined, fromConfig: string | undefined): string {
	return fromEnvironment ?? fromConfig ?? "";
}

function sidecarEntry(options: DoctorOptions): { readonly enabled?: boolean; readonly projectId?: string } | undefined {
	const config = readJson(options, options.paths.configPath, configSchema);
	return typeof config === "string" ? undefined : config.sidecars?.[SIDECAR_ID];
}

async function checkRunning(options: DoctorOptions): Promise<DoctorCheck> {
	const answers = options.probe !== undefined && (await options.probe().catch(() => false));
	return answers
		? pass("running", `the host answers at ${options.paths.socketPath}`)
		: warn("running", `no host answers at ${options.paths.socketPath}`);
}
