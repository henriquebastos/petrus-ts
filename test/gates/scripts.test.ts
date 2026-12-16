import { join } from "node:path";
import { expect, test } from "vitest";
import { map, obj, str } from "@earendil-works/pi-schema";
import { readJson, repoRoot } from "./tools.ts";

/** One command vocabulary, no aliases. A rename must change this list on purpose. */
const scriptNames = [
	"feedback",
	"format",
	"format:check",
	"inspect",
	"lint",
	"lint:api",
	"lint:dead",
	"lint:deps",
	"lint:docs",
	"lint:md",
	"net-check",
	"net-play",
	"periodic",
	"prepare",
	"scale",
	"scale:state",
	"test",
	"test:gates",
	"typecheck",
	"verify:e2e",
];

test("package.json has exactly the agreed script names", () => {
	const manifest = readJson(join(repoRoot, "package.json"), obj({ scripts: map(str()) }, { open: true }));
	expect(Object.keys(manifest.scripts).sort()).toStrictEqual(scriptNames);
});
