#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { PetrusHost } from "@petrus/host";
import { createPetrusClient, nodeCommandRunner } from "@petrus/host";
import type { ConnectOptions } from "../src/connect.ts";
import { connectToPetrus, lazyCaller } from "../src/connect.ts";
import { readAntigravityEnvironment } from "../src/environment.ts";
import type { LocalFallbackHost } from "../src/local-host.ts";
import { openLocalFallbackHost } from "../src/local-host.ts";
import { createPetrusMcpServer, serveMcpLines } from "../src/mcp-server.ts";
import { nodeSetTimer, readFlag, resolveSocketPath, wallClock } from "./node-seams.ts";

function openLocal(
	sqlitePath: string,
	socketPath: string,
	onOpened: (fallback: LocalFallbackHost) => void,
): Promise<PetrusHost> {
	return openLocalFallbackHost({
		environment: readAntigravityEnvironment(process.env),
		sqlitePath,
		socketPath,
		clock: wallClock,
		setTimer: nodeSetTimer,
		nonce: () => randomUUID(),
		fetch: (url, init) => fetch(url, init),
		runCommand: nodeCommandRunner,
	}).then((fallback) => {
		onOpened(fallback);
		return fallback.host;
	});
}

function localHostFallback(
	sqlitePath: string | undefined,
	socketPath: string,
	onOpened: (fallback: LocalFallbackHost) => void,
): Pick<ConnectOptions, "openLocalHost"> {
	return sqlitePath === undefined ? {} : { openLocalHost: () => openLocal(sqlitePath, socketPath, onOpened) };
}

function buildConnectOptions(argv: readonly string[], onOpened: (fallback: LocalFallbackHost) => void): ConnectOptions {
	const socketPath = resolveSocketPath(argv);
	return {
		socketPath,
		createClient: createPetrusClient,
		setTimer: nodeSetTimer,
		...localHostFallback(readFlag(argv, "auto-start"), socketPath, onOpened),
	};
}

function readLocalFile(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Serves the Petrus MCP tools on stdin and stdout. `--socket` names the sidecar's socket; `--auto-start <db>` opens
 * a local host (wired with `AntigravityAgentPort`, `createNodeShellRunner`, and the local IPC socket) when no
 * sidecar answers, as outside the Antigravity App.
 */
export async function main(argv: readonly string[]): Promise<void> {
	let fallback: LocalFallbackHost | undefined;
	const connectOptions = buildConnectOptions(argv, (opened) => {
		fallback = opened;
	});
	const server = createPetrusMcpServer({
		caller: lazyCaller(() => connectToPetrus(connectOptions)),
		readFile: readLocalFile,
		cwd: process.cwd(),
		version: "0.0.0",
	});
	const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		await serveMcpLines(server, lines, (line) => {
			process.stdout.write(line);
		});
	} finally {
		await fallback?.close();
	}
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		() => {
			process.exit(0);
		},
		(error: unknown) => {
			process.stderr.write(`petrus-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(1);
		},
	);
}
