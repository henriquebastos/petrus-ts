import { join } from "node:path";
import { expect, test } from "vitest";
import { map, obj, str } from "@earendil-works/pi-schema";
import { readJson, repoRoot } from "./tools.ts";

/** One command vocabulary, no aliases. A rename must change this list on purpose. */
const scriptNames = [
	"check",
	"check:all",
	"format",
	"lint:api",
	"mutate:changed",
	"net-check",
	"net-play",
	"periodic",
	"scale",
	"scale:state",
	"test",
	"test:evicting",
	"test:gates",
	"verify",
	"verify:e2e",
];

/** Built-in pnpm commands that `pnpm <name>` intercepts instead of running the package.json script. */
const pnpmBuiltins = new Set(["ci", "install", "add", "remove", "update", "audit", "publish", "pack", "exec", "dlx"]);

test("package.json has exactly the agreed script names and shadows no pnpm built-in", () => {
	const manifest = readJson(join(repoRoot, "package.json"), obj({ scripts: map(str()) }, { open: true }));
	const names = Object.keys(manifest.scripts).sort();
	expect(names).toStrictEqual(scriptNames);
	expect(names.filter((name) => pnpmBuiltins.has(name))).toStrictEqual([]);
});
