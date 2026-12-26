import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { browserPortableEntries, checkBrowserSmoke } from "../../scripts/check-browser-smoke.ts";
import { repoRoot, runScript, sandbox } from "./tools.ts";

const smokeScript = "scripts/check-browser-smoke.ts";
const entryGraphScript = "scripts/check-entry-graphs.ts";

const expectedPortableEntries: readonly string[] = [
	"packages/petri-net/src/index.ts",
	"packages/net-analysis/src/index.ts",
	"packages/net-text/src/index.ts",
	"packages/net-play/src/index.ts",
	"packages/net-check/src/index.ts",
	"packages/runtime/src/index.ts",
	"packages/drivers/src/index.ts",
	"packages/net-view-model/src/index.ts",
	"packages/net-layout/src/index.ts",
	"packages/runtime-replay/src/index.ts",
	"packages/net-viewer-react/src/index.ts",
];

function createVendorLeakSandbox(fixtureName: "leaky-pkg" | "guarded-leaky-pkg", exportLine: string): string {
	const root = sandbox({
		".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
		"tsconfig.base.json": "tsconfig.base.json",
		packages: "packages",
		[`vendor/node_modules/${fixtureName}`]: `fixtures/browser-smoke/${fixtureName}`,
	});
	const driversNodeModules = join(root, "packages/drivers/node_modules");
	mkdirSync(driversNodeModules, { recursive: true });
	symlinkSync(join(root, "vendor/node_modules", fixtureName), join(driversNodeModules, fixtureName));
	appendFileSync(join(root, "packages/drivers/src/index.ts"), `\n${exportLine}\n`, "utf8");
	return root;
}

describe("browser portability smoke gate (esbuild)", () => {
	test.concurrent("bundles all 11 browser-portable package roots cleanly with zero external Node builtins", async () => {
		expect([...browserPortableEntries]).toStrictEqual(expectedPortableEntries);
		const run = await runScript(smokeScript, [], repoRoot);
		expect(run.stderr).toBe("");
		expect(run.exitCode).toBe(0);
	});

	test.concurrent("catches an unguarded transitive node:fs import that check-entry-graphs misses and attributes entry, vendor file, and builtin", async () => {
		const root = createVendorLeakSandbox("leaky-pkg", 'export { readHostFile } from "leaky-pkg";');
		try {
			const depGraph = await runScript(entryGraphScript, [], root);
			expect(depGraph.exitCode).toBe(0);

			const smoke = await runScript(smokeScript, [], root);
			expect(smoke.exitCode).toBe(1);
			expect(smoke.stderr.trim().split("\n")).toStrictEqual([
				'packages/drivers/src/index.ts: vendor/node_modules/leaky-pkg/index.js:1:29: Could not resolve "node:fs"',
				"1 browser-portability smoke violation(s).",
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.concurrent("catches a guarded try { require('node:fs') } catch {} transitive import via metafile and attributes entry, vendor file, and builtin", async () => {
		const root = createVendorLeakSandbox("guarded-leaky-pkg", 'export { loadFs } from "guarded-leaky-pkg";');
		try {
			const depGraph = await runScript(entryGraphScript, [], root);
			expect(depGraph.exitCode).toBe(0);

			const smoke = await runScript(smokeScript, [], root);
			expect(smoke.exitCode).toBe(1);
			expect(smoke.stderr.trim().split("\n")).toStrictEqual([
				'packages/drivers/src/index.ts: vendor/node_modules/guarded-leaky-pkg/index.js imports Node builtin "node:fs" (external)',
				"1 browser-portability smoke violation(s).",
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.concurrent("attributes only emitted external builtins (bare and node:-prefixed) and ignores tree-shaken exports in shared dependencies", async () => {
		const root = sandbox({
			".dependency-cruiser.cjs": ".dependency-cruiser.cjs",
			"tsconfig.base.json": "tsconfig.base.json",
			packages: "packages",
		});
		try {
			const vendorDir = join(root, "vendor/node_modules/shared-pkg");
			mkdirSync(vendorDir, { recursive: true });
			writeFileSync(
				join(vendorDir, "package.json"),
				JSON.stringify({
					name: "shared-pkg",
					version: "1.0.0",
					type: "module",
					main: "./index.js",
					browser: { path: false },
				}),
				"utf8",
			);
			writeFileSync(
				join(vendorDir, "index.js"),
				'export const safe = require("path");\nexport function loadBareFs() { try { return require("fs"); } catch { return undefined; } }\n',
				"utf8",
			);
			for (const pkg of ["runtime", "drivers"]) {
				const nm = join(root, "packages", pkg, "node_modules");
				mkdirSync(nm, { recursive: true });
				symlinkSync(vendorDir, join(nm, "shared-pkg"));
			}
			appendFileSync(join(root, "packages/runtime/src/index.ts"), '\nexport { safe } from "shared-pkg";\n', "utf8");
			appendFileSync(
				join(root, "packages/drivers/src/index.ts"),
				'\nexport { loadBareFs } from "shared-pkg";\n',
				"utf8",
			);

			// Only drivers emits bare "fs"; runtime tree-shakes loadBareFs and disables "path" via browser field.
			const withLeak = await runScript(smokeScript, [], root);
			expect(withLeak.exitCode).toBe(1);
			expect(withLeak.stderr.trim().split("\n")).toStrictEqual([
				'packages/drivers/src/index.ts: vendor/node_modules/shared-pkg/index.js imports Node builtin "fs" (external)',
				"1 browser-portability smoke violation(s).",
			]);

			// If runtime alone imports only `safe`, the bundle emits zero builtins and passes cleanly.
			expect(await checkBrowserSmoke(root, ["packages/runtime/src/index.ts"])).toStrictEqual([]);

			// Same-output attribution with both query suffix (`?browser`) and `browser: { path: false }` on shared-pkg:
			// ONLY live-pkg/index.js?browser is reported (never shared-pkg and never disabled "path").
			const liveDir = join(root, "vendor/node_modules/live-pkg");
			mkdirSync(liveDir, { recursive: true });
			writeFileSync(
				join(liveDir, "package.json"),
				JSON.stringify({ name: "live-pkg", version: "1.0.0", type: "module", main: "./index.js" }),
				"utf8",
			);
			writeFileSync(
				join(liveDir, "index.js"),
				'export function liveFs() { try { return require("fs"); } catch { return undefined; } }\n',
				"utf8",
			);
			symlinkSync(liveDir, join(root, "packages/runtime/node_modules/live-pkg"));
			appendFileSync(
				join(root, "packages/runtime/src/index.ts"),
				'export { liveFs } from "live-pkg/index.js?browser";\n',
				"utf8",
			);
			expect(await checkBrowserSmoke(root, ["packages/runtime/src/index.ts"])).toStrictEqual([
				'packages/runtime/src/index.ts: vendor/node_modules/live-pkg/index.js?browser imports Node builtin "fs" (external)',
			]);

			// Dual-variant attribution for the SAME file: safe from plain index.js + live builtin from index.js?browser
			// must report ONLY shared-pkg/index.js?browser (never plain shared-pkg/index.js).
			const dualEntry = join(root, "dual-variant.ts");
			writeFileSync(
				dualEntry,
				'export { safe } from "./vendor/node_modules/shared-pkg/index.js";\nexport { loadBareFs } from "./vendor/node_modules/shared-pkg/index.js?browser";\n',
				"utf8",
			);
			expect(await checkBrowserSmoke(root, ["dual-variant.ts"])).toStrictEqual([
				'dual-variant.ts: vendor/node_modules/shared-pkg/index.js?browser imports Node builtin "fs" (external)',
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.concurrent("preserves multi-entry build errors that individual entry builds cannot reproduce (even alongside an entry builtin leak)", async () => {
		const root = mkdtempSync(join(tmpdir(), "petrus-browser-collision-"));
		try {
			writeFileSync(join(root, "dup.js"), "export const a = 1;\n", "utf8");
			writeFileSync(join(root, "dup.mjs"), "export const b = 2;\n", "utf8");
			writeFileSync(
				join(root, "guarded.js"),
				'export function f() { try { return require("node:fs"); } catch { return undefined; } }\n',
				"utf8",
			);
			const findings = await checkBrowserSmoke(root, ["./dup.js", "./dup.mjs", "./guarded.js"]);
			expect(findings.some((line) => line.includes("browser-smoke:") && line.includes("dup.js"))).toBe(true);
			expect(findings).toContain('guarded.js: guarded.js imports Node builtin "node:fs" (external)');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.concurrent("rejects unknown CLI flags", async () => {
		const run = await runScript(smokeScript, ["--bogus"], repoRoot);
		expect(run.exitCode).toBe(1);
		expect(run.stderr).toContain("Unknown option(s): --bogus");
	});
});
