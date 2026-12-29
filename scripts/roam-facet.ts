import type { BuildOptions, Metafile, Plugin } from "esbuild";
import { build } from "esbuild";

const api = "@earendil-works/pi-roam/v1";
const schema = "@earendil-works/pi-schema";
const react = ["react", "react/jsx-runtime", "react-dom", "react-dom/client"];
const limits = { worker: 1024 * 1024, web: 4 * 1024 * 1024, server: 256 * 1024 };
type Facet = keyof typeof limits;
type Output = Metafile["outputs"][string];

const workerImports: Plugin = {
	name: "roam-durable",
	setup(builder) {
		// The worker exports Durable's definitions. Its harness must recognize every task and error.
		builder.onResolve({ filter: /^@earendil-works\/pi-durable$/ }, () => ({ path: `${api}/worker`, external: true }));
	},
};

const webImports: Plugin = {
	name: "roam-react",
	setup(builder) {
		// React Flow's store shim uses require("react"). The page has no CommonJS loader.
		builder.onResolve({ filter: /^react$/ }, ({ kind }) =>
			kind === "require-call" ? { path: "react", namespace: "host" } : undefined,
		);
		builder.onLoad({ filter: /^react$/, namespace: "host" }, () => ({ contents: 'export * from "react";' }));
	},
};

function hostImport(facet: Facet, path: string): boolean {
	if (path === api) return true;
	if (!path.startsWith(`${api}/`)) return facet === "web" && react.includes(path);
	const contract = path.slice(api.length + 1);
	if (/^(?:worker|web|server|testing)(?:\/|$)/.test(contract)) {
		return new RegExp(`^${facet}(?:/[a-z0-9-]+)?$`).test(contract);
	}
	return /^[a-z0-9-]+$/.test(contract);
}

function checkImports(facet: Facet, output: Output): void {
	for (const item of output.imports) {
		if (item.kind !== "import-statement" || !hostImport(facet, item.path)) {
			throw new Error(`${facet}: unsupported ${item.kind} of ${item.path}`);
		}
	}
	const required = { web: "react", worker: `${api}/worker`, server: api }[facet];
	if (!output.imports.some(({ path }) => path === required)) {
		throw new Error(`${facet}: missing host import ${required}`);
	}
}

function checkInput(facet: Facet, file: string): void {
	// esbuild lists inputs relative to packages/pi-roam, even those removed from the output.
	if (/(?:^|\/pi-roam\/)test\//.test(file)) {
		throw new Error(`${facet}: imported test code: ${file}`);
	}
	if (/node_modules\/(?:@earendil-works\/(?:pi-durable|pi-roam)|react|react-dom)\//.test(file)) {
		throw new Error(`${facet}: bundled a private copy of a host module: ${file}`);
	}
	if (facet === "web" && /(?:^|\/)(?:runtime|drivers|worker)\//.test(file)) {
		throw new Error(`web: bundled worker code: ${file}`);
	}
}

function checkHelpers(facet: Facet, meta: Metafile): void {
	const imports = Object.values(meta.inputs).flatMap((input) => input.imports);
	const schemas = new Set(imports.filter((item) => item.original === schema).map((item) => item.path));
	if (schemas.size > 1) throw new Error(`${facet}: bundled multiple pi-schema versions`);
	// Drivers can copy Chord's JSON and output helpers. The running host owns all Chord state.
	const unsupported = imports.find(
		({ original = "" }) =>
			/^@earendil-works\/chord(?:\/|$)/.test(original) &&
			!/^@earendil-works\/chord\/(?:json|output)$/.test(original),
	);
	if (unsupported) throw new Error(`${facet}: unsupported Chord import ${String(unsupported.original)}`);
}

function checkOutput(facet: Facet, meta: Metafile): void {
	const [output, extra] = Object.values(meta.outputs);
	if (!output || extra) throw new Error(`${facet}: expected one self-contained module`);
	if (output.bytes > limits[facet]) {
		throw new Error(`${facet}: ${String(output.bytes)} bytes exceeds the limit of ${String(limits[facet])}`);
	}
	for (const file of Object.keys(meta.inputs)) checkInput(facet, file);
	checkImports(facet, output);
	checkHelpers(facet, meta);
}

function facetOptions(facet: Facet): BuildOptions {
	if (facet === "web") {
		return {
			entryPoints: ["web.tsx"],
			platform: "browser",
			// Zustand checks import.meta.env in its deprecated destroy method. Facet scripts have no import.meta.
			define: { "import.meta.env": JSON.stringify({ MODE: "production" }) },
			alias: { [schema]: schema },
			external: [api, ...react],
			loader: { ".css": "text" },
			plugins: [webImports],
		};
	}
	return {
		entryPoints: [`${facet}.ts`],
		platform: "node",
		// Resolve all schema imports at the plugin root. Roam's compile is Chord's, not pi-schema's.
		alias: { [schema]: schema },
		external: [api],
		plugins: facet === "worker" ? [workerImports] : [],
	};
}

/** Bundle a facet through workspace package exports. Leave only public host imports. */
export async function bundleFacet(source: string, facet: Facet): Promise<string> {
	const result = await build({
		...facetOptions(facet),
		absWorkingDir: source,
		format: "esm",
		bundle: true,
		write: false,
		metafile: true,
		minify: true,
	});
	checkOutput(facet, result.metafile);
	const [file] = result.outputFiles;
	if (!file) throw new Error(`${facet}: no bundle`);
	return file.text;
}
