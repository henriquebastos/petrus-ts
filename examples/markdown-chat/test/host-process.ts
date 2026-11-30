import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { fauxChat, fauxModelName } from "./faux-chat.ts";
import { until } from "./waiting.ts";

/** A child process has to start Node and load Durable before it prints, so a wait on one of its lines may take this long. */
export const patience = 10_000;

/**
 * The time for a test that waits this many times on a child process: longer than all its waits, so a wait that
 * fails ends the test by its own error, and the test still cleans up.
 */
export function timeFor(waits: number): number {
	return waits * patience + 5_000;
}

/** The child processes that the tests of this file started. */
const children: ChildProcess[] = [];

/** Keeps a child process, so that `killProcesses` ends it also when its test failed. */
export function kept(child: ChildProcess): ChildProcess {
	children.push(child);
	return child;
}

/** Kills every child process that the test started. A test file calls it after each test. */
export function killProcesses(): void {
	for (const child of children.splice(0)) {
		child.kill("SIGKILL");
	}
}

/** The exit code of a child process, or the signal that ended it, once its output has ended too. */
export function endOf(child: ChildProcess): Promise<number | string | null> {
	// `close` comes after the last text of the output; `exit` can come before it.
	return new Promise((resolve) => {
		child.on("close", (code, signal) => {
			resolve(code ?? signal);
		});
	});
}

/** A process of the host over a chat file, with a faux model. */
export type Running = {
	/** Waits until the process printed this line. */
	readonly printed: (line: string) => Promise<void>;
	readonly lines: () => readonly string[];
	readonly signal: (signal: "SIGINT" | "SIGTERM" | "SIGKILL") => void;
	/** The exit code of the process, or the signal that ended it. */
	readonly ended: Promise<number | string | null>;
};

/** Starts the host over the chat file as a process whose faux model behaves as `model` says (see `test/faux-chat.ts`). */
export function startHost(file: string, model: "answers" | "holds" | "ignores", settleMs: number): Running {
	const child = kept(
		spawn(process.execPath, [fauxChat, file, "--model", fauxModelName, "--settle-ms", String(settleMs)], {
			env: { ...process.env, FAUX_MODEL: model },
			stdio: ["ignore", "pipe", "inherit"],
		}),
	);
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (text: string) => {
		output += text;
	});
	const lines = (): readonly string[] => output.split("\n").slice(0, -1);
	return {
		printed: (line) =>
			until(() => lines().includes(line), `the line "${line}" after ${JSON.stringify(lines())}`, patience),
		lines,
		signal: (signal) => child.kill(signal),
		ended: endOf(child),
	};
}
