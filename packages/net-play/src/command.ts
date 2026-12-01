import type { Diagnostic, Span } from "@petrus/net-text";
import { formatDiagnostic, readNet } from "@petrus/net-text";
import type { PlayStatement } from "./document.ts";
import { parsePlay } from "./parse.ts";
import type { PlayReport } from "./run.ts";
import { runPlay } from "./run.ts";

/**
 * What the command prints and the exit code: 0 when every play passed, 1 when one failed, 2 for a usage error or a
 * play it cannot read. The findings go to `stdout`; the usage and the files it cannot read go to `stderr`.
 */
export type PlayCommandOutput = { readonly stdout: string; readonly stderr: string; readonly exitCode: number };

/** The text of a file, or `undefined` when it cannot be read. */
export type ReadPlayFile = (file: string) => string | undefined;

const usage = "usage: net-play [--json] FILE...\n";

/**
 * The `net-play` command without its process: it reads each play through `read`, reads the net that its `net` line
 * names, relative to the play, plays it and prints compiler lines, or one JSON object with `--json`.
 */
export function netPlayCommand(args: readonly string[], read: ReadPlayFile): PlayCommandOutput {
	const files = args.filter((arg) => arg !== "--json");
	if (files.length === 0 || files.some((file) => file.startsWith("--"))) {
		return { stdout: "", stderr: usage, exitCode: 2 };
	}
	const texts = files.map((file) => ({ file, text: read(file) }));
	const plays = texts.flatMap(({ file, text }) => (text === undefined ? [] : [{ file, text }]));
	return plays.length < texts.length ? unreadFiles(texts) : played(plays, args.includes("--json"), read);
}

function unreadFiles(
	texts: readonly { readonly file: string; readonly text: string | undefined }[],
): PlayCommandOutput {
	const unread = texts
		.filter(({ text }) => text === undefined)
		.map(({ file }) => `${file}: error: cannot read the file\n`);
	return { stdout: "", stderr: unread.join(""), exitCode: 2 };
}

function played(
	plays: readonly { readonly file: string; readonly text: string }[],
	json: boolean,
	read: ReadPlayFile,
): PlayCommandOutput {
	const reports = plays.map(({ file, text }) => ({ file, ...checkPlay(file, text, read) }));
	const passed = reports.every((report) => report.passed);
	return {
		stdout: json ? `${JSON.stringify({ passed, files: reports })}\n` : reports.map(textOf).join(""),
		stderr: "",
		exitCode: passed ? 0 : 1,
	};
}

/**
 * Parses a play, reads its net and plays it. PL201 is a play without a `net` line, or a net file that cannot be
 * read or has errors; its details are the errors of the net.
 */
export function checkPlay(file: string, text: string, read: ReadPlayFile): PlayReport {
	const { document, diagnostics } = parsePlay(text);
	if (diagnostics.length > 0) {
		return { passed: false, played: 0, diagnostics };
	}
	const netLine = document.statements.find(
		(statement): statement is Extract<PlayStatement, { kind: "net" }> => statement.kind === "net",
	);
	if (netLine === undefined) {
		return notRun(netProblem('the play has no net line, such as net "file.pnet"', startOfFile, []));
	}
	const netFile = relativeTo(file, netLine.file);
	const netText = read(netFile);
	if (netText === undefined) {
		return notRun(netProblem(`cannot read the net ${netFile}`, netLine.span, []));
	}
	const net = readNet(netText);
	return net.ok
		? runPlay(document, net.value)
		: notRun(
				netProblem(
					`the net ${netFile} has errors`,
					netLine.span,
					net.error.map((problem) => formatDiagnostic(netFile, problem)),
				),
			);
}

const startOfFile: Span = { start: 0, end: 0, line: 1, column: 1 };

function netProblem(message: string, span: Span, details: readonly string[]): Diagnostic {
	return { code: "PL201", severity: "error", message, span, details };
}

function notRun(problem: Diagnostic): PlayReport {
	return { passed: false, played: 0, diagnostics: [problem] };
}

/** The path of `target` from the directory of `file`, with `/` between directories. An absolute target stays. */
function relativeTo(file: string, target: string): string {
	return target.startsWith("/") ? target : `${file.slice(0, file.lastIndexOf("/") + 1)}${target}`;
}

function textOf(report: PlayReport & { readonly file: string }): string {
	const lines = report.diagnostics.map((diagnostic) => `${formatDiagnostic(report.file, diagnostic)}\n`).join("");
	const verdict = report.passed ? "passed" : "failed";
	return `${lines}${report.file}: ${verdict} (${String(report.played)} steps played)\n`;
}
