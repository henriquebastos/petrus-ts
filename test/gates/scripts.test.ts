import { join } from "node:path";
import { expect, test } from "vitest";
import { map, obj, str } from "@earendil-works/pi-schema";
import { pnpmBuiltins, readJson, repoRoot } from "./tools.ts";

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
	"roam:demo",
	"roam:deploy",
	"roam:pack",
	"roam:rollback",
	"roam:verify",
	"scale",
	"scale:state",
	"test",
	"test:evicting",
	"test:gates",
	"verify",
	"verify:e2e",
];

test("package.json has exactly the agreed script names and shadows no pnpm built-in", () => {
	const manifest = readJson(join(repoRoot, "package.json"), obj({ scripts: map(str()) }, { open: true }));
	const names = Object.keys(manifest.scripts).sort();
	expect(names).toStrictEqual(scriptNames);
	expect(names.filter((name) => pnpmBuiltins.has(name))).toStrictEqual([]);
});
