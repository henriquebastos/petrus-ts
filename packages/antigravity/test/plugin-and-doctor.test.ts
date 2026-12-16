import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { arr, bool, int, map, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import {
	CI_FIXER_AGENT,
	defaultAntigravityPaths,
	PETRUS_PLUGIN_NAME,
	PR_REVIEWER_AGENT,
	readAntigravityEnvironment,
	runAntigravityDoctor,
	SETTLE_ACCESS_GRANT,
	STOP_HOOK_TIMEOUT_SECONDS,
	validateCustomAgentFrontmatter,
	writeAntigravityPlugin,
} from "../src/index.ts";
import { makeTempDir, parseWith, requireDefined } from "./helpers.ts";

const pluginJsonSchema = obj({
	name: str(),
	displayName: str(),
	description: str(),
	suggestedPrompts: arr(str()),
});
const sidecarJsonSchema = obj({
	command: str(),
	args: arr(str()),
	env: map(str()),
	restart_policy: str(),
	display_name: str(),
	description: str(),
	has_web_ui: bool(),
	agent_permissions: obj({ workspace_uris: arr(str()), access_grants: arr(str()) }),
	ui_config: obj({ display_name: str(), views: arr(obj({ path: str(), entrypoint: str(), title: str() })) }),
});
const mcpJsonSchema = obj({
	mcpServers: map(obj({ command: str(), args: arr(str()), env: map(str()) })),
});
const hooksJsonSchema = map(obj({ Stop: arr(obj({ type: str(), command: str(), timeout: int() })) }));

function readText(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function listFiles(path: string): readonly string[] {
	return existsSync(path) ? readdirSync(path) : [];
}

describe("writeAntigravityPlugin", () => {
	test("writes the full Antigravity plugin bundle with valid manifests, hooks, skill and Custom Agents", async () => {
		const root = makeTempDir();
		const paths = defaultAntigravityPaths(root);
		const pkgDir = join(root, "pkg");
		mkdirSync(join(pkgDir, "bin"), { recursive: true });
		mkdirSync(join(pkgDir, "dist", "ui"), { recursive: true });
		for (const bin of ["petrus-sidecar.ts", "petrus-mcp.ts", "petrus-stop-hook.ts"]) {
			writeFileSync(join(pkgDir, "bin", bin), "");
		}
		writeFileSync(join(pkgDir, "dist", "ui", "index.html"), "<html></html>");

		const written = await writeAntigravityPlugin(paths.pluginDir, {
			packageDir: pkgDir,
			socketPath: paths.socketPath,
			alertsPath: paths.alertsPath,
			workspaceUris: ["file:///repo"],
			accessGrants: ["command(pnpm test)"],
			mcpAutoStartDb: paths.sqlitePath,
		});

		expect(written).toStrictEqual([
			"plugin.json",
			"sidecars/petrus/sidecar.json",
			"mcp_config.json",
			"hooks.json",
			"skills/petrus-architect/SKILL.md",
			"agents/pr-reviewer.md",
			"agents/ci-fixer.md",
		]);

		const plugin = parseWith(
			pluginJsonSchema,
			JSON.parse(readFileSync(join(paths.pluginDir, "plugin.json"), "utf8")),
		);
		expect(plugin.name).toBe(PETRUS_PLUGIN_NAME);
		expect(plugin.displayName).toBe("Petrus");
		expect(plugin.suggestedPrompts).toHaveLength(3);

		const sidecar = parseWith(
			sidecarJsonSchema,
			JSON.parse(readFileSync(join(paths.pluginDir, "sidecars/petrus/sidecar.json"), "utf8")),
		);
		expect(sidecar.has_web_ui).toBe(true);
		expect(sidecar.restart_policy).toBe("always");
		expect(requireDefined(sidecar.ui_config.views[0], "view").entrypoint).toBe("SIDECAR_UI_ENTRYPOINT_AUX_PANE");
		expect(sidecar.agent_permissions.workspace_uris).toStrictEqual(["file:///repo"]);
		expect(sidecar.agent_permissions.access_grants).toContain(SETTLE_ACCESS_GRANT);
		expect(sidecar.agent_permissions.access_grants).toContain("command(pnpm test)");

		const mcp = parseWith(mcpJsonSchema, JSON.parse(readFileSync(join(paths.pluginDir, "mcp_config.json"), "utf8")));
		const mcpServer = requireDefined(mcp.mcpServers.petrus, "petrus mcp");
		expect(mcpServer.env).toStrictEqual({
			PETRUS_PLUGIN_ROOT: "${PLUGIN_ROOT}",
			PETRUS_PLUGIN_DATA: "${PLUGIN_DATA}",
		});
		expect(mcpServer.args).toContain("--auto-start");

		const hooks = parseWith(hooksJsonSchema, JSON.parse(readFileSync(join(paths.pluginDir, "hooks.json"), "utf8")));
		const stopHook = requireDefined(requireDefined(hooks["petrus-settle-guard"], "hook").Stop[0], "stop");
		expect(stopHook.timeout).toBe(STOP_HOOK_TIMEOUT_SECONDS);
		expect(stopHook.command).toContain("petrus-stop-hook.ts");

		expect(readFileSync(join(paths.pluginDir, "skills/petrus-architect/SKILL.md"), "utf8")).toContain("petrus_check");
		expect(
			validateCustomAgentFrontmatter(readFileSync(join(paths.pluginDir, "agents/pr-reviewer.md"), "utf8")).ok,
		).toBe(true);
		expect(validateCustomAgentFrontmatter(readFileSync(join(paths.pluginDir, "agents/ci-fixer.md"), "utf8")).ok).toBe(
			true,
		);
	});
});

describe("validateCustomAgentFrontmatter", () => {
	test("accepts the bundled pr-reviewer and ci-fixer agents and supports literal blocks and inline lists", () => {
		const reviewer = validateCustomAgentFrontmatter(PR_REVIEWER_AGENT);
		expect(reviewer.ok).toBe(true);
		if (reviewer.ok) {
			expect(reviewer.frontmatter.name).toBe("pr-reviewer");
			expect(reviewer.frontmatter.commandExecutionPolicy).toBe("off");
			expect(reviewer.frontmatter.model).toBe("pro");
			expect(reviewer.frontmatter.tools).toStrictEqual(["read_file", "run_command", "send_message"]);
		}

		const fixer = validateCustomAgentFrontmatter(CI_FIXER_AGENT);
		expect(fixer.ok).toBe(true);
		if (fixer.ok) {
			expect(fixer.frontmatter.name).toBe("ci-fixer");
			expect(fixer.frontmatter.commandExecutionPolicy).toBe("sandbox");
		}

		const inline = validateCustomAgentFrontmatter(
			[
				"---",
				"name: custom_1",
				"description: |",
				"  Line one",
				"  Line two",
				"tools: [read_file, 'custom_mcp_tool']",
				"excludeDefaultComponents: true",
				"mainAgent: false",
				"---",
				"# Body",
			].join("\n"),
			{ extraTools: ["custom_mcp_tool"] },
		);
		expect(inline.ok).toBe(true);
		if (inline.ok) {
			expect(inline.frontmatter.description).toBe("Line one\nLine two");
			expect(inline.frontmatter.excludeDefaultComponents).toBe(true);
			expect(inline.frontmatter.mainAgent).toBe(false);
		}
	});

	test("rejects missing frontmatter, unknown keys, bad enums and unknown Antigravity tools", () => {
		expect(validateCustomAgentFrontmatter("# No frontmatter").ok).toBe(false);
		expect(validateCustomAgentFrontmatter("---\nname: a\n").ok).toBe(false);

		const unknownTool = validateCustomAgentFrontmatter(
			"---\nname: buggy\ndescription: hangs subagent\ntools:\n  - read_file\n  - bash_exec\n---\n",
		);
		expect(unknownTool).toStrictEqual({
			ok: false,
			problems: ['tool "bash_exec" is not a known Antigravity tool'],
		});

		const badField = validateCustomAgentFrontmatter(
			"---\nname: bad\ndescription: x\nunknownKey: yes\nmodel: turbo\n---\n",
		);
		expect(badField.ok).toBe(false);

		const columnZeroInvalid = validateCustomAgentFrontmatter(
			[
				"---",
				"name: colzero",
				"description: column-zero YAML list",
				"tools:",
				"- read_file",
				"- bad_tool_name",
				"model: pro",
				"---",
			].join("\n"),
		);
		expect(columnZeroInvalid).toStrictEqual({
			ok: false,
			problems: ['tool "bad_tool_name" is not a known Antigravity tool'],
		});

		const columnZeroWithComment = validateCustomAgentFrontmatter(
			[
				"---",
				"name: colzero-comment",
				"description: comment inside column-zero YAML list",
				"tools:",
				"- read_file",
				"# comment",
				"- bad_tool_name",
				"model: pro",
				"---",
			].join("\n"),
		);
		expect(columnZeroWithComment).toStrictEqual({
			ok: false,
			problems: ['tool "bad_tool_name" is not a known Antigravity tool'],
		});

		const columnZeroValid = validateCustomAgentFrontmatter(
			[
				"---",
				"name: colzero-ok",
				"description: valid column-zero list",
				"tools:",
				"- read_file",
				"- send_message",
				"model: pro",
				"---",
			].join("\n"),
		);
		expect(columnZeroValid.ok).toBe(true);
		if (columnZeroValid.ok) {
			expect(columnZeroValid.frontmatter.tools).toStrictEqual(["read_file", "send_message"]);
			expect(columnZeroValid.frontmatter.model).toBe("pro");
		}
	});
});

describe("runAntigravityDoctor", () => {
	test("passes every check on a complete, enabled, running installation", async () => {
		const root = makeTempDir();
		const paths = defaultAntigravityPaths(root);
		const pkgDir = join(root, "pkg");
		mkdirSync(join(pkgDir, "bin"), { recursive: true });
		mkdirSync(join(pkgDir, "dist", "ui"), { recursive: true });
		for (const bin of ["petrus-sidecar.ts", "petrus-mcp.ts", "petrus-stop-hook.ts"]) {
			writeFileSync(join(pkgDir, "bin", bin), "");
		}
		writeFileSync(join(pkgDir, "dist", "ui", "index.html"), "<html></html>");
		await writeAntigravityPlugin(paths.pluginDir, {
			packageDir: pkgDir,
			socketPath: paths.socketPath,
			alertsPath: paths.alertsPath,
		});
		mkdirSync(join(root, ".gemini", "config"), { recursive: true });
		writeFileSync(
			paths.configPath,
			JSON.stringify({ sidecars: { "petrus/petrus": { enabled: true, projectId: "proj-1" } } }),
		);

		const report = await runAntigravityDoctor({
			paths,
			readFile: readText,
			fileExists: existsSync,
			listDir: listFiles,
			environment: readAntigravityEnvironment({}),
			probe: () => Promise.resolve(true),
		});

		expect(report.ok).toBe(true);
		expect(report.checks.every((check) => check.status === "pass")).toBe(true);
	});

	test("reports missing installation, invalid configs, bad agents, disabled sidecar and probe errors", async () => {
		const root = makeTempDir();
		const paths = defaultAntigravityPaths(root);

		const checkStatus = (
			report: { readonly checks: readonly { readonly name: string; readonly status: string }[] },
			name: string,
		): string =>
			requireDefined(
				report.checks.find((c) => c.name === name),
				name,
			).status;

		const emptyReport = await runAntigravityDoctor({
			paths,
			readFile: readText,
			fileExists: existsSync,
			listDir: listFiles,
			environment: readAntigravityEnvironment({}),
			probe: () => Promise.reject(new Error("down")),
		});
		expect(emptyReport.ok).toBe(false);
		expect(checkStatus(emptyReport, "plugin")).toBe("fail");
		expect(checkStatus(emptyReport, "ui")).toBe("warn");
		expect(checkStatus(emptyReport, "agents")).toBe("warn");
		expect(checkStatus(emptyReport, "project")).toBe("fail");
		expect(checkStatus(emptyReport, "running")).toBe("warn");

		mkdirSync(join(paths.pluginDir, "sidecars", "petrus"), { recursive: true });
		mkdirSync(join(paths.pluginDir, "agents"), { recursive: true });
		mkdirSync(join(root, ".gemini", "config"), { recursive: true });
		writeFileSync(join(paths.pluginDir, "plugin.json"), JSON.stringify({ name: "other" }));
		writeFileSync(
			join(paths.pluginDir, "sidecars", "petrus", "sidecar.json"),
			JSON.stringify({ args: ["/missing"], has_web_ui: false, restart_policy: "never" }),
		);
		writeFileSync(join(paths.pluginDir, "mcp_config.json"), JSON.stringify({ mcpServers: {} }));
		writeFileSync(join(paths.pluginDir, "hooks.json"), JSON.stringify({ g: { Stop: [{ timeout: 10 }] } }));
		writeFileSync(join(paths.pluginDir, "agents", "broken.md"), "---\nname: b\ndescription: d\ntools: [nope]\n---\n");
		writeFileSync(
			paths.configPath,
			JSON.stringify({ sidecars: { "petrus/petrus": { enabled: false, projectId: "proj-2" } } }),
		);

		const brokenReport = await runAntigravityDoctor({
			paths,
			readFile: readText,
			fileExists: existsSync,
			listDir: listFiles,
			environment: readAntigravityEnvironment({}),
		});
		expect(brokenReport.ok).toBe(false);
		expect(checkStatus(brokenReport, "plugin")).toBe("fail");
		expect(
			requireDefined(
				brokenReport.checks.find((c) => c.name === "sidecar"),
				"sidecar",
			).detail,
		).toContain("has_web_ui is not true");
		expect(checkStatus(brokenReport, "mcp")).toBe("fail");
		expect(checkStatus(brokenReport, "hooks")).toBe("fail");
		expect(checkStatus(brokenReport, "agent broken.md")).toBe("fail");
		expect(checkStatus(brokenReport, "project")).toBe("warn");

		// Invalid JSON files fail cleanly without throwing.
		writeFileSync(join(paths.pluginDir, "plugin.json"), "{bad");
		const invalidJson = await runAntigravityDoctor({
			paths,
			readFile: readText,
			fileExists: existsSync,
			listDir: listFiles,
			environment: readAntigravityEnvironment({ ANTIGRAVITY_PROJECT_ID: "env-proj" }),
		});
		expect(
			requireDefined(
				invalidJson.checks.find((c) => c.name === "plugin"),
				"plugin",
			).detail,
		).toContain("invalid");
	});

	test("petrus-antigravity CLI supports positional <pluginDir> and strict flags without touching HOME", async () => {
		const root = makeTempDir();
		const fakeHome = join(root, "isolated-home");
		mkdirSync(fakeHome, { recursive: true });
		const targetDir = join(root, "custom-plugin");
		const targetEqDir = join(root, "custom-plugin-eq");
		const targetSplitDir = join(root, "custom-plugin-split");
		const sockPath = join(root, "sidecar.sock");
		const alertsPath = join(root, "alerts.jsonl");
		const binPath = resolve(import.meta.dirname, "..", "bin", "petrus-antigravity.ts");
		const isolatedEnv: NodeJS.ProcessEnv = {
			...process.env,
			HOME: fakeHome,
			ANTIGRAVITY_PROJECT_ID: "proj-cli-test",
		};
		Reflect.deleteProperty(isolatedEnv, "PETRUS_SOCKET");
		Reflect.deleteProperty(isolatedEnv, "PETRUS_ALERTS");

		const runBinAsync = (args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string }> =>
			new Promise((resolveRun) => {
				execFile(process.execPath, [binPath, ...args], { encoding: "utf8", env: isolatedEnv }, (err, stdout) => {
					const exitCode = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
					resolveRun({ exitCode, stdout });
				});
			});

		const [installRes, eqRes, splitRes, ...badResults] = await Promise.all([
			runBinAsync(["install", targetDir, "--socket", sockPath, "--alerts", alertsPath]),
			runBinAsync(["install", `--target=${targetEqDir}`]),
			runBinAsync(["install", `--socket=${sockPath}`, targetSplitDir]),
			runBinAsync(["install", "--target"]),
			runBinAsync(["install", "--target", "--socket", sockPath]),
			runBinAsync(["install", "--unknown", "x"]),
			runBinAsync(["doctor", "--target"]),
		]);

		expect(installRes.exitCode).toBe(0);
		expect(JSON.parse(installRes.stdout)).toMatchObject({ installed: targetDir });
		expect(existsSync(join(targetDir, "plugin.json"))).toBe(true);
		expect(existsSync(join(targetDir, "sidecars", "petrus", "sidecar.json"))).toBe(true);
		expect(eqRes.exitCode).toBe(0);
		expect(JSON.parse(eqRes.stdout)).toMatchObject({ installed: targetEqDir });
		expect(splitRes.exitCode).toBe(0);
		expect(JSON.parse(splitRes.stdout)).toMatchObject({ installed: targetSplitDir });
		for (const res of badResults) {
			expect(res.exitCode).not.toBe(0);
		}
		expect(existsSync(join(fakeHome, ".gemini", "config", "plugins", "petrus"))).toBe(false);

		const doctorRes = await runBinAsync(["doctor", targetDir]);
		expect(doctorRes.exitCode).toBe(0);
		const doctorJson = parseWith(
			obj({ ok: bool(), checks: arr(obj({ name: str(), status: str(), detail: str() })) }),
			JSON.parse(doctorRes.stdout),
		);
		expect(doctorJson.ok).toBe(true);
		expect(doctorJson.checks.some((c) => c.status === "fail")).toBe(false);
		expect(doctorJson.checks.find((c) => c.name === "running")?.detail).toContain(sockPath);
	}, 20_000);
});
