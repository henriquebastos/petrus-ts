import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Models } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Result } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import type { Clock } from "@petrus/runtime";
import { watchDirectory } from "./directory-watch.ts";
import type { Host } from "./host.ts";
import { openHost } from "./host.ts";
import type { SetTimer } from "./save-reporter.ts";

export const usage =
	"usage: node examples/markdown-chat/src/main.ts <file.md> [--model <provider>/<id>] [--settle-ms <n>]";

/** What the command line asks for. */
export type Arguments = {
	readonly file: string;
	readonly model: { readonly provider: string; readonly modelId: string };
	readonly settleMs: number;
};

const defaults = { model: "openai/gpt-6-luna", "settle-ms": "2000" };

/** The words of the command line, or `undefined` for an option the command does not have or one with no value. */
function words(argv: readonly string[]): ReturnType<typeof read> | undefined {
	try {
		return read(argv);
	} catch {
		return undefined;
	}
}

function read(argv: readonly string[]): {
	readonly values: { readonly model: string; readonly "settle-ms": string };
	readonly positionals: readonly string[];
} {
	return parseArgs({
		args: [...argv],
		options: {
			model: { type: "string", default: defaults.model },
			"settle-ms": { type: "string", default: defaults["settle-ms"] },
		},
		allowPositionals: true,
	});
}

function fileOf(positionals: readonly string[]): Result<string, string> {
	const [file] = positionals;
	return file === undefined || positionals.length > 1 ? err("give one Markdown file") : ok(file);
}

function modelOf(text: string): Result<Arguments["model"], string> {
	const [, provider, modelId] = /^([^/\s]+)\/(\S+)$/.exec(text) ?? [];
	return provider === undefined || modelId === undefined
		? err(`--model takes <provider>/<id>, not ${text}`)
		: ok({ provider, modelId });
}

/** The longest time that a timer of Node waits. It takes a longer one as 1 ms. */
const longestTimerMs = 2_147_483_647;

function settleMsOf(text: string): Result<number, string> {
	return /^\d+$/.test(text) && Number(text) <= longestTimerMs
		? ok(Number(text))
		: err(`--settle-ms takes a number of milliseconds up to ${String(longestTimerMs)}, not ${text}`);
}

/** The arguments of a command line, or what is wrong with it. */
export function parseArguments(argv: readonly string[]): Result<Arguments, string> {
	const given = words(argv);
	if (given === undefined) {
		return err("an option is unknown or has no value");
	}
	const file = fileOf(given.positionals);
	const model = modelOf(given.values.model);
	const settleMs = settleMsOf(given.values["settle-ms"]);
	if (!file.ok) {
		return file;
	}
	if (!model.ok) {
		return model;
	}
	return settleMs.ok ? ok({ file: file.value, model: model.value, settleMs: settleMs.value }) : settleMs;
}

/** Where the state of a chat file is kept: a SQLite file next to it, hidden, named after it. */
export function statePath(file: string): string {
	return join(dirname(file), `.${basename(file)}.petrus.sqlite`);
}

export type CommandOptions = {
	/** The command line after the name of the script. */
	readonly arguments: readonly string[];
	/** The models that the command may name. */
	readonly models: Models;
	readonly bootId: string;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	/** Calls the listener at each signal that asks the process to stop. */
	readonly onStopSignal: (listener: () => void) => void;
	readonly log: (line: string) => void;
	readonly logError: (line: string) => void;
};

/** How long the runtime waits before it runs a handler again that threw, such as `publish` on a file that keeps changing. */
const retryDelayMs = 2_000;

/** The arguments, when the command line is right and the models have its model. */
function checked(options: CommandOptions): Result<Arguments, string> {
	const parsed = parseArguments(options.arguments);
	if (!parsed.ok) {
		return parsed;
	}
	const { provider, modelId } = parsed.value.model;
	return options.models.getModel(provider, modelId) === undefined
		? err(`no model ${provider}/${modelId} is known`)
		: parsed;
}

/** The stop signals of the process: `first` settles when one came, `second` when another came after it. */
export type StopSignals = { readonly first: Promise<void>; readonly second: Promise<void> };

function stopSignals(onStopSignal: CommandOptions["onStopSignal"]): StopSignals {
	const first = Promise.withResolvers<undefined>();
	const second = Promise.withResolvers<undefined>();
	let came = 0;
	onStopSignal(() => {
		came += 1;
		(came === 1 ? first : second).resolve(undefined);
	});
	return { first: first.promise, second: second.promise };
}

/**
 * The exit code of a running host: 0 after a clean close, 1 after a Harness that failed. The first stop signal
 * closes the host, also when it came before the host was open. Durable's close waits for the request to the model,
 * and a provider can ignore its abort, so a second signal ends the wait at once, with 1.
 */
export function exitCode(
	host: Host,
	stop: StopSignals,
	options: Pick<CommandOptions, "log" | "logError">,
): Promise<number> {
	const ended = host.ended.then(({ reason }) => (reason === "closed" ? 0 : 1));
	const closed = stop.first
		.then(() => {
			options.log("closing; a second signal exits at once");
			return host.close();
		})
		.then(
			() => ended,
			(error: unknown) => {
				options.logError(`the close failed: ${String(error)}`);
				return 1;
			},
		);
	return Promise.race([ended, closed, stop.second.then(() => 1)]);
}

/** The host of the chat file, over the SQLite state next to it and the watch of the system. */
async function open(given: Arguments, options: CommandOptions): Promise<Host> {
	const file = resolve(given.file);
	const state = statePath(file);
	return openHost({
		...given,
		file,
		state,
		storage: await openNodeSqliteStorage(state),
		models: options.models,
		retryDelayMs,
		bootId: options.bootId,
		clock: options.clock,
		setTimer: options.setTimer,
		watch: watchDirectory,
		log: options.log,
	});
}

/**
 * Runs the host of the chat file that the command line names, until a stop signal or a failure, and gives the exit
 * code of the process: 2 for a command line that is wrong, which prints one line.
 */
export async function runCommand(options: CommandOptions): Promise<number> {
	const parsed = checked(options);
	if (!parsed.ok) {
		options.logError(`${parsed.error}; ${usage}`);
		return 2;
	}
	// The signals are taken before the start, so one that comes during the start closes the host, and does not end
	// the process by its default action with the state half written.
	const stop = stopSignals(options.onStopSignal);
	const opening = open(parsed.value, options);
	const host = await Promise.race([opening, stop.second]);
	if (host === undefined) {
		// A second signal during the start: the person does not wait. A host that still opens is closed.
		opening.then((late) => late.close()).catch(() => undefined);
		return 1;
	}
	return exitCode(host, stop, options);
}
