/** What a process learns from Antigravity through its environment. Each field is absent outside Antigravity. */
export type AntigravityEnvironment = {
	/** `host:port` of the local language server (`ANTIGRAVITY_LS_ADDRESS`), without a scheme. */
	readonly lsAddress: string | undefined;
	/** The CSRF token the language server requires (`ANTIGRAVITY_CSRF_TOKEN`). A secret: never logged. */
	readonly csrfToken: string | undefined;
	/** The project in which new conversations start (`ANTIGRAVITY_PROJECT_ID`, set from the sidecar's `projectId`). */
	readonly projectId: string | undefined;
	/** The language server executable that serves `agentapi` (`ANTIGRAVITY_AGENTAPI_EXE`). */
	readonly agentapiExecutable: string | undefined;
	/** The sidecar's persistent data directory (`ANTIGRAVITY_EXECUTABLE_DATA_DIR`). */
	readonly dataDir: string | undefined;
	/** The loopback port on which the sidecar must serve its Web UI (`ANTIGRAVITY_SIDECAR_WEB_PORT`). */
	readonly webPort: string | undefined;
	/** The token that Antigravity's sidecar preload sends with every non-GET request (`ANTIGRAVITY_SIDECAR_UI_TOKEN`). */
	readonly uiToken: string | undefined;
};

/** Non-secret runtime variables forwarded to default sidecar shell commands alongside `PETRUS_DB_PATH`. */
const SAFE_SHELL_ENV_KEYS: readonly string[] = ["PATH", "PETRUS_CI_CMD", "PETRUS_REPO_PATH", "PETRUS_REPORT_PATH"];

/**
 * Builds the non-secret base environment for the default `ShellRunner` of a sidecar or local fallback host.
 * Always sets `PETRUS_DB_PATH` to `sqlitePath` and forwards only `SAFE_SHELL_ENV_KEYS` when non-empty.
 */
export function buildSafeShellBaseEnv(
	sqlitePath: string,
	source: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
	const base: Record<string, string> = {};
	for (const key of SAFE_SHELL_ENV_KEYS) {
		const value = source[key];
		if (value !== undefined && value !== "") {
			base[key] = value;
		}
	}
	base.PETRUS_DB_PATH = sqlitePath;
	return base;
}

/** Reads the Antigravity variables from a process environment. An empty variable counts as absent. */
export function readAntigravityEnvironment(env: Readonly<Record<string, string | undefined>>): AntigravityEnvironment {
	const read = (name: string): string | undefined => {
		const value = env[name];
		return value === undefined || value === "" ? undefined : value;
	};
	return {
		lsAddress: read("ANTIGRAVITY_LS_ADDRESS"),
		csrfToken: read("ANTIGRAVITY_CSRF_TOKEN"),
		projectId: read("ANTIGRAVITY_PROJECT_ID"),
		agentapiExecutable: read("ANTIGRAVITY_AGENTAPI_EXE"),
		dataDir: read("ANTIGRAVITY_EXECUTABLE_DATA_DIR"),
		webPort: read("ANTIGRAVITY_SIDECAR_WEB_PORT"),
		uiToken: read("ANTIGRAVITY_SIDECAR_UI_TOKEN"),
	};
}
