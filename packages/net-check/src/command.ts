import type { Severity } from "@petrus/net-text";
import type { CheckReport } from "./check.ts";
import { checkNet, formatReport } from "./check.ts";

/**
 * What the command prints and the exit code: 0 when every file passed, 1 when one failed, 2 for a usage error or a
 * file it cannot read. The findings go to `stdout`; the usage and the files it cannot read go to `stderr`.
 */
export type CommandOutput = { readonly stdout: string; readonly stderr: string; readonly exitCode: number };

/** The text of a file, or `undefined` when it cannot be read. */
export type ReadFile = (file: string) => string | undefined;

const usage = "usage: net-check [--json] [--max-states N] FILE...\n";

const defaultMaxStates = 10_000;

type Options = { readonly json: boolean; readonly maxStates: number; readonly files: readonly string[] };

/**
 * The `net-check` command without its process: it reads each file through `read`, checks it and prints compiler
 * lines, or one JSON object with `--json`. `--max-states` limits each search (default 10,000 states).
 */
export function netCheckCommand(args: readonly string[], read: ReadFile): CommandOutput {
	const options = parseArguments(args);
	if (options === undefined) {
		return { stdout: "", stderr: usage, exitCode: 2 };
	}
	const results = options.files.map((file) => ({ file, text: read(file) }));
	const texts = results.flatMap(({ file, text }) => (text === undefined ? [] : [{ file, text }]));
	if (texts.length < results.length) {
		const unread = results.filter(({ text }) => text === undefined);
		return {
			stdout: "",
			stderr: unread.map(({ file }) => `${file}: error: cannot read the file\n`).join(""),
			exitCode: 2,
		};
	}
	const reports = texts.map(({ file, text }) => ({
		file,
		// The play of a counterexample names the net as a play next to it does.
		...checkNet(text, {
			maxStates: options.maxStates,
			netFile: file.slice(file.lastIndexOf("/") + 1),
			read: { file, readFile: read },
		}),
	}));
	const passed = reports.every((report) => report.passed);
	return {
		stdout: options.json ? `${JSON.stringify({ passed, files: reports })}\n` : reports.map(textOf).join(""),
		stderr: "",
		exitCode: passed ? 0 : 1,
	};
}

const severities: readonly Severity[] = ["error", "warning", "note"];

function textOf(report: CheckReport & { readonly file: string }): string {
	const counts = severities.map((severity) => {
		const count = report.diagnostics.filter((diagnostic) => diagnostic.severity === severity).length;
		return `${severity}s: ${String(count)}`;
	});
	return `${formatReport(report.file, report)}${report.file}: ${verdictOf(report)} (${counts.join(", ")})\n`;
}

/** A warning passes, but the summary says that a check did not decide, so a loop that stops on 0 still sees it. */
function verdictOf(report: CheckReport): string {
	if (!report.passed) {
		return "failed";
	}
	const undecided = report.diagnostics.some(({ severity }) => severity === "warning");
	return undecided ? "passed, but a check did not decide; raise --max-states" : "passed";
}

function parseArguments(args: readonly string[]): Options | undefined {
	const at = args.indexOf("--max-states");
	const limit = at < 0 ? String(defaultMaxStates) : args[at + 1];
	// The word after --max-states is its value, not a file.
	const files = args.filter((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--max-states");
	return isValid(args, files, limit) ? { json: args.includes("--json"), maxStates: Number(limit), files } : undefined;
}

function isValid(args: readonly string[], files: readonly string[], limit: string | undefined): boolean {
	const once = args.filter((arg) => arg === "--max-states").length <= 1;
	return files.length > 0 && once && args.every(isKnown) && isLimit(limit);
}

function isLimit(limit: string | undefined): boolean {
	return limit !== undefined && /^[1-9]\d*$/.test(limit) && Number.isSafeInteger(Number(limit));
}

function isKnown(arg: string): boolean {
	return !arg.startsWith("--") || arg === "--json" || arg === "--max-states";
}
