/** node scripts/pack-roam.ts [new-folder] */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { parseJson } from "./json.ts";
import { bundleFacet } from "./roam-facet.ts";

const source = resolve(import.meta.dirname, "../packages/pi-roam");
const host = "@earendil-works/pi-roam";

function read(file: string): string {
	return readFileSync(join(source, file), "utf8");
}

function json(data: object): string {
	return `${JSON.stringify(data, null, "\t")}\n`;
}

function packageMetadata(): string {
	const { name, version, description, keywords, peerDependencies } = parseJson(
		read("package.json"),
		obj(
			{
				name: str(),
				version: str(),
				description: str(),
				keywords: arr(str()),
				peerDependencies: obj({ [host]: str() }),
			},
			{ open: true },
		),
	);
	return json({
		name,
		version,
		type: "module",
		description,
		keywords,
		license: "UNLICENSED",
		peerDependencies,
		devDependencies: peerDependencies,
	});
}

async function pluginFiles(): Promise<Readonly<Record<string, string>>> {
	const server = existsSync(join(source, "server.ts")) ? { "server.ts": await bundleFacet(source, "server") } : {};
	return {
		".petrus-roam": "henriquebastos.petrus\n",
		"plugin.json": read("plugin.json"),
		"plugin.ts": read("plugin.ts"),
		"README.md": read("README.md"),
		"package.json": packageMetadata(),
		"tsconfig.json": json({ extends: `${host}/tsconfig.plugin.json` }),
		"biome.json": json({ root: true, extends: [`${host}/biome.plugin.json`] }),
		"worker.ts": await bundleFacet(source, "worker"),
		"web.tsx": await bundleFacet(source, "web"),
		...server,
	};
}

function destination(args: readonly string[]): string {
	const [folder = "reports/pi-roam"] = args;
	if (args.length > 1 || /^(?:-|$)/.test(folder)) {
		throw new Error("Usage: node scripts/pack-roam.ts [new-folder]");
	}
	if (existsSync(folder)) {
		throw new Error(`Destination exists: ${folder}. Choose a new folder or remove the old one first.`);
	}
	return resolve(folder);
}

const out = destination(process.argv.slice(2));
const files = await pluginFiles();
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out);
for (const [file, text] of Object.entries(files)) {
	writeFileSync(join(out, file), text, { flag: "wx" });
}
console.log(`Packed Petrus for Pi Roam in ${out}`);
