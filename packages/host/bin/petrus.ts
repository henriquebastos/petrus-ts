#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliEnv } from "../src/cli.ts";
import { defaultHostPaths, runCli } from "../src/cli.ts";
import type { ExternalCommandRunner, ExternalPluginDiscovery } from "../src/cli-dispatch.ts";
import { createNodePluginDiscovery, spawnExternalCommand } from "../src/cli-dispatch.ts";

/** Options for customizing the Node.js `CliEnv` constructed by `createNodeCliEnv`. */
export type NodeCliEnvOptions = {
	readonly onReady?: (output: string) => void;
	readonly waitForShutdown?: () => Promise<void>;
	readonly pathEnv?: string;
	readonly extraPluginDirs?: readonly string[];
	readonly spawnExternal?: ExternalCommandRunner;
	readonly openHost?: CliEnv["openHost"];
	readonly openServer?: CliEnv["openServer"];
};

/** Creates a Promise that resolves on the first `SIGINT` or `SIGTERM` and cleans up its signal listeners. */
export function createSignalShutdown(): Promise<void> {
	return new Promise((resolveShutdown) => {
		const finish = (): void => {
			process.off("SIGINT", finish);
			process.off("SIGTERM", finish);
			resolveShutdown();
		};
		process.once("SIGINT", finish);
		process.once("SIGTERM", finish);
	});
}

function buildNodePluginDiscovery(cwd: string, options: NodeCliEnvOptions): ExternalPluginDiscovery {
	const pathEnv = options.pathEnv ?? process.env.PATH;
	return createNodePluginDiscovery({
		cwd,
		...(pathEnv !== undefined ? { pathEnv } : {}),
		entryPaths: [process.argv[1], import.meta.filename],
		...(options.extraPluginDirs !== undefined ? { extraDirs: options.extraPluginDirs } : {}),
	});
}

function defaultNodeSetTimer(callback: () => void, delayMs: number): () => void {
	const handle = setTimeout(callback, delayMs);
	return () => {
		clearTimeout(handle);
	};
}

function defaultNodeReadFile(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function defaultOnReady(output: string): void {
	process.stdout.write(output);
}

function resolveNodeCliCallbacks(
	options: NodeCliEnvOptions,
): Pick<CliEnv, "onReady" | "waitForShutdown" | "spawnExternal" | "openHost" | "openServer"> {
	return {
		onReady: options.onReady ?? defaultOnReady,
		waitForShutdown: options.waitForShutdown ?? createSignalShutdown,
		spawnExternal: options.spawnExternal ?? spawnExternalCommand,
		...optionalNodeCliHostSeams(options),
	};
}

function optionalNodeCliHostSeams(
	options: Pick<NodeCliEnvOptions, "openHost" | "openServer">,
): Pick<CliEnv, "openHost" | "openServer"> {
	return {
		...(options.openHost !== undefined ? { openHost: options.openHost } : {}),
		...(options.openServer !== undefined ? { openServer: options.openServer } : {}),
	};
}

/** Creates the default Node.js `CliEnv` rooted at `cwd`, including `SIGINT`/`SIGTERM` shutdown holding. */
export function createNodeCliEnv(cwd: string = process.cwd(), options: NodeCliEnvOptions = {}): CliEnv {
	const paths = defaultHostPaths(join(cwd, ".petrus"));
	return {
		cwd,
		defaultDbPath: paths.dbPath,
		defaultSocketPath: paths.socketPath,
		readFile: defaultNodeReadFile,
		fileExists: existsSync,
		clock: { now: () => Date.now() },
		setTimer: defaultNodeSetTimer,
		nonce: () => randomUUID(),
		pluginDiscovery: buildNodePluginDiscovery(cwd, options),
		...resolveNodeCliCallbacks(options),
	};
}

type BinIo = {
	readonly writeStdout: (text: string) => void;
	readonly writeStderr: (text: string) => void;
	readonly waitForShutdown?: () => Promise<void>;
	readonly openHost?: CliEnv["openHost"];
	readonly openServer?: CliEnv["openServer"];
};

/** Runs the CLI entrypoint writing stdout/stderr to `io` and returning the process exit code. */
export async function runBin(argv: readonly string[], cwd: string, io: BinIo): Promise<number> {
	const readyState = { printed: false };
	const envOptions: NodeCliEnvOptions = {
		onReady: (output: string) => {
			readyState.printed = true;
			io.writeStdout(output);
		},
		...(io.waitForShutdown !== undefined ? { waitForShutdown: io.waitForShutdown } : {}),
		...optionalNodeCliHostSeams(io),
	};
	const result = await runCli(argv, createNodeCliEnv(cwd, envOptions));
	flushCliOutput(result, readyState.printed, io);
	return result.exitCode;
}

function flushCliOutput(
	result: { readonly stdout: string; readonly stderr: string },
	readyPrinted: boolean,
	io: BinIo,
): void {
	if (result.stdout !== "" && !readyPrinted) {
		io.writeStdout(result.stdout);
	}
	if (result.stderr !== "") {
		io.writeStderr(result.stderr);
	}
}

if (import.meta.main) {
	process.exitCode = await runBin(process.argv.slice(2), process.cwd(), {
		writeStdout: (text) => process.stdout.write(text),
		writeStderr: (text) => process.stderr.write(text),
	});
}
