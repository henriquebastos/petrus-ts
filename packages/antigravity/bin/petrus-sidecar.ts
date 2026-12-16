#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nodeCommandRunner } from "@petrus/host";
import type { AntigravityEnvironment } from "../src/environment.ts";
import { readAntigravityEnvironment } from "../src/environment.ts";
import { startAntigravitySidecar } from "../src/sidecar.ts";
import { loadUiAssets } from "../src/ui-assets.ts";
import { firstDefined, nodeSetTimer, readFlag, wallClock } from "./node-seams.ts";

/** Where the sidecar keeps its state and serves: Antigravity's variables first, then `PETRUS_*`, then flags. */
type SidecarSettings = {
	readonly dataDir: string;
	readonly socketPath: string;
	readonly alertsPath: string;
	readonly sqlitePath: string;
	readonly port: number;
	readonly uiDir: string;
};

function settingsOf(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
	environment: AntigravityEnvironment,
): SidecarSettings {
	const dataDir = firstDefined([environment.dataDir, readFlag(argv, "data-dir")], join(process.cwd(), ".petrus"));
	return {
		dataDir,
		socketPath: firstDefined([env.PETRUS_SOCKET, readFlag(argv, "socket")], join(dataDir, "petrus.sock")),
		alertsPath: firstDefined([env.PETRUS_ALERTS], join(dataDir, "stop-alerts.jsonl")),
		sqlitePath: firstDefined([readFlag(argv, "db")], join(dataDir, "petrus.sqlite")),
		port: Number(firstDefined([environment.webPort, readFlag(argv, "port")], "0")),
		uiDir: firstDefined([env.PETRUS_UI_DIR], join(import.meta.dirname, "..", "dist", "ui")),
	};
}

function preloadCandidates(sdkPath: string): readonly string[] {
	const sdkDir = dirname(sdkPath);
	const parentDir = dirname(sdkDir);
	return [
		join(sdkDir, "preload.js"),
		join(parentDir, "preload.js"),
		join(sdkDir, "web", "preload.js"),
		join(parentDir, "web", "preload.js"),
	];
}

function firstExistingFile(paths: readonly string[]): string | undefined {
	return paths.find((candidate) => existsSync(candidate));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readPreloadNear(sdkPath: string): string | undefined {
	const match = firstExistingFile(preloadCandidates(sdkPath));
	if (match === undefined) {
		reportSidecarError(`preload.js not found near ${sdkPath}`);
		return undefined;
	}
	return readFileSync(match, "utf8");
}

/** Antigravity's sidecar preload, found next to the `sidecar_sdk` module that Antigravity's loader resolves. */
function readSidecarPreload(): string | undefined {
	try {
		// Resolved at runtime by Antigravity's injected `--import .../register_loader.js` hook (not an npm dependency).
		const sdkModule = ["sidecar", "sdk"].join("_");
		const sdkPath = new URL(import.meta.resolve(sdkModule)).pathname;
		return readPreloadNear(sdkPath);
	} catch (error) {
		reportSidecarError(`preload unavailable: ${errorMessage(error)}`);
		return undefined;
	}
}

function reportSidecarError(error: unknown): void {
	process.stderr.write(`[petrus] ${errorMessage(error)}\n`);
}

function waitForSignal(): Promise<void> {
	return new Promise<void>((resolveShutdown) => {
		process.once("SIGINT", resolveShutdown);
		process.once("SIGTERM", resolveShutdown);
	});
}

/** Starts the sidecar and holds it until `SIGINT` or `SIGTERM`. */
export async function main(argv: readonly string[]): Promise<void> {
	const environment = readAntigravityEnvironment(process.env);
	const settings = settingsOf(argv, process.env, environment);
	const assets = loadUiAssets(settings.uiDir);
	const preloadJs = readSidecarPreload();
	const sidecar = await startAntigravitySidecar({
		environment,
		sqlitePath: settings.sqlitePath,
		socketPath: settings.socketPath,
		alertsPath: settings.alertsPath,
		port: settings.port,
		assets,
		preloadJs,
		clock: wallClock,
		setTimer: nodeSetTimer,
		nonce: () => randomUUID(),
		fetch: (url, init) => fetch(url, init),
		runCommand: nodeCommandRunner,
		shellEnv: process.env,
		onError: reportSidecarError,
	});
	process.stdout.write(
		`${JSON.stringify({ controlPanel: sidecar.panel.url, socket: settings.socketPath, mode: sidecar.agentPort.mode })}\n`,
	);
	await waitForSignal();
	await sidecar.close();
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		reportSidecarError(error);
		process.exitCode = 1;
	});
}
