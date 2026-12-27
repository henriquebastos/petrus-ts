import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { arr, str } from "@earendil-works/pi-schema";
import { plant, readJson, repoRoot, runScript } from "./tools.ts";

const script = "scripts/check-docs.ts";

function docsSandbox(files: Readonly<Record<string, string>>): { readonly outer: string; readonly root: string } {
	const outer = mkdtempSync(join(tmpdir(), "petrus-gate-docs-"));
	writeFileSync(join(outer, "outside.md"), `outside ${["", "Users", "someone", "secret.md"].join("/")}\n`, "utf8");
	writeFileSync(join(outer, "outside.ts"), "export const secret = 1;\n", "utf8");
	writeFileSync(join(outer, "outside[1].md"), "outside bracket\n", "utf8");
	writeFileSync(join(outer, "outside file.md"), "outside space\n", "utf8");
	writeFileSync(join(outer, "outside+file.md"), "outside plus\n", "utf8");
	writeFileSync(join(outer, "outside(1).md"), "outside paren\n", "utf8");
	writeFileSync(join(outer, "résumé.md"), "outside unicode\n", "utf8");
	const root = join(outer, "repo");
	mkdirSync(root, { recursive: true });
	symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
	plant(root, files);
	mkdirSync(join(root, "docs", "sub"), { recursive: true });
	symlinkSync(join(outer, "outside.md"), join(root, "docs", "outside-link.md"));
	symlinkSync(join(outer, "outside.md"), join(root, "docs", "space link.md"));
	symlinkSync(join(outer, "résumé.md"), join(root, "docs", "résumé-link.md"));
	symlinkSync(outer, join(root, "docs", "external-dir"));
	symlinkSync(join(root, "docs"), join(root, "docs", "sub", "docs-link"));
	writeFileSync(
		join(root, "docs", "crlf.md"),
		'# CRLF defect\r\n\r\n```ts\r\nconst bad: number = "crlf";\r\n```\r\n\r\n```ts excerpt\r\n// packages/runtime/src/gone.ts\r\n```\r\n',
		"utf8",
	);
	return { outer, root };
}

test("the docs of the real repository pass the docs check", async () => {
	const run = await runScript(script, [], repoRoot);
	expect(run.stderr).toBe("");
	expect(run.exitCode).toBe(0);
});

test("the docs check reports each planted docs defect, in root docs and in package docs", async () => {
	const { outer, root } = docsSandbox({
		packages: "packages",
		examples: "examples",
		"knip.json": "knip.json",
		"package.json": "package.json",
		"tsconfig.base.json": "tsconfig.base.json",
		"test/gates/docs.test.ts": "test/gates/docs.test.ts",
		"test/gates/property.test.ts": "test/gates/property.test.ts",
		"test/gates/simulation.test.ts": "test/gates/simulation.test.ts",
		"README.md": "fixtures/docs/root-escapes.md",
		"docs/spec.md": "fixtures/docs/ignored-spec.md",
		"docs/feature/spec.md": "fixtures/docs/ignored-spec.md",
		"docs/feature/handoff.md": "fixtures/docs/handoff.md",
		"docs/too-long.md": "fixtures/docs/too-long.md",
		"docs/outside.md": "fixtures/docs/outside.md",
		"docs/missing-path.md": "fixtures/docs/missing-path.md",
		"docs/bad-top-folder-citation.md": "fixtures/docs/bad-top-folder-citation.md",
		"docs/escape.md": "fixtures/docs/escape.md",
		"docs/broken-ts.md": "fixtures/docs/broken-ts.md",
		"docs/alpha.md": "fixtures/docs/sibling-broken.md",
		"docs/beta.md": "fixtures/docs/sibling-valid.md",
		"docs/delta.md": "fixtures/docs/sibling-valid.md",
		"docs/epsilon.md": "fixtures/docs/sibling-broken.md",
		"docs/ambient-node-ref.md": "fixtures/docs/ambient-node-ref.md",
		"docs/ambient-node-use.md": "fixtures/docs/ambient-node-use.md",
		"docs/fences.md": "fixtures/docs/fences.md",
		"docs/excerpt-ok.md": "fixtures/docs/excerpt-ok.md",
		"docs/excerpt-missing-path.md": "fixtures/docs/excerpt-missing-path.md",
		".agents/prompts/template.md": "fixtures/docs/prompt-template.md",
		".agents/prompts/bad.md": "fixtures/docs/prompt-bad.md",
		".agents/prompts/too-long.md": "fixtures/docs/too-long.md",
		"packages/petri-net/docs/nested-snippet.md": "fixtures/docs/nested-workspace-snippet.md",
		"packages/runtime/docs/spec.md": "fixtures/docs/checked-package-spec.md",
		"packages/runtime/docs/ordinary-missing-citation.md": "fixtures/docs/ordinary-missing-citation.md",
		"packages/runtime/docs/wrong-citation.md": "fixtures/docs/wrong-citation.md",
		"packages/net-viewer-react/docs/relative-tsx.md": "fixtures/docs/relative-tsx.md",
	});
	try {
		const expected = readJson(join(repoRoot, "fixtures", "docs", "expected.json"), arr(str()));
		const run = await runScript(script, [], root);
		expect(run.exitCode).toBe(1);
		const reported = run.stderr.split("\n").filter((line) => line !== "" && !line.endsWith("docs problem(s)."));
		expect(reported).toStrictEqual(expected);

		const skippedTs = await runScript(script, ["--skip-ts"], root);
		expect(skippedTs.exitCode).toBe(1);
		const skippedReported = skippedTs.stderr
			.split("\n")
			.filter((line) => line !== "" && !line.endsWith("docs problem(s)."));
		expect(skippedReported).toStrictEqual(expected.filter((line) => !/:\d+ TS\d+: /.test(line)));

		const unknownFlag = await runScript(script, ["--bogus"], repoRoot);
		expect(unknownFlag.exitCode).toBe(1);
		expect(unknownFlag.stderr).toContain("Unknown option(s): --bogus");
	} finally {
		rmSync(outer, { recursive: true, force: true });
	}
});
