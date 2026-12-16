#!/usr/bin/env node
import { existsSync } from "node:fs";
import { text } from "node:stream/consumers";
import type { StopHookOptions } from "../src/stop-hook.ts";
import { nodeSetTimer, readFlag, resolveSocketPath, wallClock } from "./node-seams.ts";

function parseOrUndefined(raw: string): unknown {
	try {
		const value: unknown = JSON.parse(raw);
		return value;
	} catch {
		return undefined;
	}
}

async function hookOptionsOf(argv: readonly string[]): Promise<StopHookOptions> {
	const alertsPath = readFlag(argv, "alerts");
	if (alertsPath === undefined) {
		return { clock: wallClock, setTimer: nodeSetTimer };
	}
	const { openAlertLog } = await import("../src/alert-log.ts");
	return { clock: wallClock, setTimer: nodeSetTimer, recordAlert: openAlertLog(alertsPath).append };
}

async function evaluateStopHook(socketPath: string, argv: readonly string[]): Promise<string> {
	const input = parseOrUndefined(await text(process.stdin));
	const [{ createPetrusClient }, { handleStopHook }, options] = await Promise.all([
		import("@petrus/host"),
		import("../src/stop-hook.ts"),
		hookOptionsOf(argv),
	]);
	return JSON.stringify(await handleStopHook(input, createPetrusClient({ socketPath }), options));
}

async function runStopHook(argv: readonly string[]): Promise<string> {
	const socketPath = resolveSocketPath(argv);
	return existsSync(socketPath) ? evaluateStopHook(socketPath, argv) : "{}";
}

/**
 * The Antigravity `Stop` hook: reads the hook payload on stdin and prints its decision on stdout. It always exits 0
 * and prints `{}` on any failure, so a broken host never blocks an agent.
 */
export async function main(argv: readonly string[]): Promise<string> {
	try {
		return await runStopHook(argv);
	} catch {
		return "{}";
	}
}

if (import.meta.main) {
	void main(process.argv.slice(2)).then((output) => {
		process.stdout.write(`${output}\n`);
		// The socket client may keep the event loop alive; the hook's answer is complete.
		process.exit(0);
	});
}
