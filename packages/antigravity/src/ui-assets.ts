import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { UiAsset } from "@petrus/host";

const contentTypes: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".json": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

/**
 * Reads the built Control Panel (`vite build` output) into memory, keyed by URL path (`/index.html`,
 * `/assets/index-1a2b.js`). A folder that does not exist gives no assets, so the server answers a hint instead.
 */
export function loadUiAssets(dir: string): ReadonlyMap<string, UiAsset> {
	const assets = new Map<string, UiAsset>();
	for (const file of filesUnder(dir)) {
		const path = `/${relative(dir, file).replaceAll("\\", "/")}`;
		assets.set(path, { type: contentTypes[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
	}
	return assets;
}

function filesUnder(dir: string): readonly string[] {
	const entries = safeList(dir);
	return entries.flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

function safeList(dir: string): readonly string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}
