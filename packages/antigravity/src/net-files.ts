import { dirname, relative, resolve } from "node:path";
import { parseNet } from "@petrus/net-text";

/** A `.pnet` file with the sub-nets that its `use` lines name, keyed by their path from the root file's folder. */
export type NetFiles = {
	readonly netFile: string;
	readonly pnetSource: string;
	readonly subFiles: Readonly<Record<string, string>> | undefined;
};

/** Reads a file, or says it is missing with `undefined`. */
export type ReadTextFile = (path: string) => string | undefined;

/**
 * Reads a `.pnet` file and, breadth first, every file that a `use` line names, in that file and in the files it
 * names. Each sub-net is read once. A missing file is an error that names its path.
 */
export function readNetFiles(netFile: string, readFile: ReadTextFile): NetFiles {
	const pnetSource = requireFile(netFile, readFile, "net file");
	const rootDir = dirname(netFile);
	const subFiles: Record<string, string> = {};
	const seen = new Set([netFile]);
	const queue: { readonly path: string; readonly source: string }[] = [{ path: netFile, source: pnetSource }];
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		for (const target of usedFiles(next.path, next.source).filter((path) => !seen.has(path))) {
			seen.add(target);
			const source = requireFile(target, readFile, "sub-net file");
			subFiles[relative(rootDir, target).replaceAll("\\", "/")] = source;
			queue.push({ path: target, source });
		}
	}
	return { netFile, pnetSource, subFiles: Object.keys(subFiles).length > 0 ? subFiles : undefined };
}

function usedFiles(path: string, source: string): readonly string[] {
	return parseNet(source).document.statements.flatMap((statement) =>
		statement.kind === "use" ? [resolve(dirname(path), statement.file)] : [],
	);
}

function requireFile(path: string, readFile: ReadTextFile, what: string): string {
	const text = readFile(path);
	if (text === undefined) {
		throw new Error(`${what} not found: ${path}`);
	}
	return text;
}
