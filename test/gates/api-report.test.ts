import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { repoRoot, runScript, sandbox } from "./tools.ts";

const script = "scripts/check-api.ts";

test.concurrent("the committed API reports match the real package roots", async () => {
	const run = await runScript(script, [], repoRoot);
	expect(run.exitCode).toBe(0);
});

test.concurrent("a new runtime export fails the default API check (all packages) until the report is updated", async () => {
	const root = sandbox({ "tsconfig.base.json": "tsconfig.base.json", packages: "packages" });
	appendFileSync(
		join(root, "packages/runtime/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/api/runtime-index-tail.ts")),
	);
	const changed = await runScript(script, [], root);
	expect(changed.exitCode).toBe(1);
	expect(changed.stderr).toContain("You have changed the API signature for this project");
	expect(changed.stderr).toContain("API check failed for: runtime.");

	const updated = await runScript(script, ["--package=runtime", "--update"], root);
	expect(updated.exitCode).toBe(0);
	expect(readFileSync(join(root, "packages/runtime/api/runtime.api.md"), "utf8")).toContain(
		"export const plantedRuntimeExport",
	);
	expect((await runScript(script, ["--package", "runtime"], root)).exitCode).toBe(0);
});

test.concurrent("a new drivers export fails the API check until the report is updated", async () => {
	const root = sandbox({ "tsconfig.base.json": "tsconfig.base.json", packages: "packages" });
	appendFileSync(
		join(root, "packages/drivers/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/api/drivers-index-tail.ts")),
	);
	const changed = await runScript(script, ["--package", "drivers"], root);
	expect(changed.exitCode).toBe(1);
	expect(changed.stderr).toContain("You have changed the API signature for this project");
	expect(changed.stderr).toContain("API check failed for: drivers.");

	const updated = await runScript(script, ["--package", "drivers", "--update"], root);
	expect(updated.exitCode).toBe(0);
	expect(readFileSync(join(root, "packages/drivers/api/drivers.api.md"), "utf8")).toContain(
		"export const jsonValueSchema",
	);
	expect((await runScript(script, ["--package", "drivers"], root)).exitCode).toBe(0);
});

test.concurrent("a new host export fails the API check until the report is updated", async () => {
	const root = sandbox({ "tsconfig.base.json": "tsconfig.base.json", packages: "packages" });
	appendFileSync(
		join(root, "packages/host/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/api/host-index-tail.ts")),
	);
	const changed = await runScript(script, ["--package", "host"], root);
	expect(changed.exitCode).toBe(1);
	expect(changed.stderr).toContain("You have changed the API signature for this project");
	expect(changed.stderr).toContain("API check failed for: host.");

	const updated = await runScript(script, ["--package", "host", "--update"], root);
	expect(updated.exitCode).toBe(0);
	expect(readFileSync(join(root, "packages/host/api/host.api.md"), "utf8")).toContain(
		"export const plantedHostExport",
	);
	expect((await runScript(script, ["--package", "host"], root)).exitCode).toBe(0);
});

test.concurrent("a new antigravity export fails the API check until the report is updated", async () => {
	const root = sandbox({ "tsconfig.base.json": "tsconfig.base.json", packages: "packages" });
	appendFileSync(
		join(root, "packages/antigravity/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/api/antigravity-index-tail.ts")),
	);
	const changed = await runScript(script, ["--package", "antigravity"], root);
	expect(changed.exitCode).toBe(1);
	expect(changed.stderr).toContain("You have changed the API signature for this project");
	expect(changed.stderr).toContain("API check failed for: antigravity.");

	const updated = await runScript(script, ["--package", "antigravity", "--update"], root);
	expect(updated.exitCode).toBe(0);
	expect(readFileSync(join(root, "packages/antigravity/api/antigravity.api.md"), "utf8")).toContain(
		"export const plantedAntigravityExport",
	);
	expect((await runScript(script, ["--package", "antigravity"], root)).exitCode).toBe(0);
});

test.concurrent("an exported name without a JSDoc line fails the API check, even with --update", async () => {
	const root = sandbox({
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
		"packages/petri-net/src/undocumented.ts": "fixtures/api/undocumented.ts",
	});
	appendFileSync(
		join(root, "packages/petri-net/src/index.ts"),
		readFileSync(join(repoRoot, "fixtures/api/petri-net-index-undocumented-tail.ts")),
	);
	const run = await runScript(script, ["--package", "petri-net", "--update"], root);
	expect(run.exitCode).toBe(1);
	expect(run.stdout + run.stderr).toContain('(ae-undocumented) Missing documentation for "retryLimit".');
});

test.concurrent("unknown or incomplete CLI options fail fast", async () => {
	const unknown = await runScript(script, ["--bogus"], repoRoot);
	expect(unknown.exitCode).toBe(1);
	expect(unknown.stderr).toContain("Unknown option: --bogus");
	const missing = await runScript(script, ["--package"], repoRoot);
	expect(missing.exitCode).toBe(1);
	expect(missing.stderr).toContain("--package requires a package name");
});
