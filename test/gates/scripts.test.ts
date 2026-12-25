import { join } from "node:path";
import { expect, test } from "vitest";
import { map, obj, str } from "@earendil-works/pi-schema";
import { readJson, repoRoot } from "./tools.ts";

/** One command vocabulary, no aliases. A rename must change this list on purpose. */
const scriptNames = [
	"check",
	"check:all",
	"ci",
	"format",
	"lint:api",
	"net-check",
	"net-play",
	"periodic",
	"scale",
	"scale:state",
	"test",
	"test:gates",
	"verify:e2e",
];

test("package.json has exactly the agreed script names", () => {
	const manifest = readJson(join(repoRoot, "package.json"), obj({ scripts: map(str()) }, { open: true }));
	expect(Object.keys(manifest.scripts).sort()).toStrictEqual(scriptNames);
});
