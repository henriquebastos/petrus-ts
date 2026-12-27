import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Models } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openHostStorage } from "@petrus/host";
import type { Result } from "@petrus/petri-net";
import { err, ok } from "@petrus/petri-net";
import type { Clock } from "@petrus/runtime";
import { watchDirectory } from "./directory-watch.ts";
import { createIfMissing } from "./disk-file.ts";
import { messageOf } from "./error-message.ts";
import type { Host, HostNotes } from "./host.ts";
import { openHost } from "./host.ts";
import type { ServedView } from "./served-view.ts";
import { openView } from "./served-view.ts";
import type { SetTimer } from "./save-reporter.ts";
import type { AppFiles } from "./view-server.ts";
import { readApp } from "./view-server.ts";

/** The form of the command line. It ends the line of a command line that is wrong and of a path that is refused. */
export const usage =
	"usage: node examples/markdown-chat/src/main.ts <file.md> [--model <provider>/<id>] [--settle-ms <n>] [--view <port>]";

/** What the command line asks for. */
export type Arguments = {
	readonly file: string;
	readonly model: { readonly provider: string; readonly modelId: string };
	readonly settleMs: number;
	/** The port of the live view on this machine; 0 lets the system choose. `undefined` for no view. */
	readonly view: number | undefined;
};

const defaults = { model: "openai/gpt-6-luna", "settle-ms": "2000" };

/**
 * The options and the positionals of the command line, or what is wrong with it: an option the command does not
 * have, or one with no value.
 */
function optionsAndPositionals(argv: readonly string[]): Result<ReturnType<typeof parseCommandLine>, string> {
	try {
		return ok(parseCommandLine(argv));
	} catch {
		return err("an option is unknown or has no value");
	}
}

/** Throws for an option the command does not have, or one with no value. */
function parseCommandLine(argv: readonly string[]): {
	readonly values: { readonly model: string; readonly "settle-ms": string; readonly view?: string };
	readonly positionals: readonly string[];
} {
	return parseArgs({
		args: [...argv],
		options: {
			model: { type: "string", default: defaults.model },
			"settle-ms": { type: "string", default: defaults["settle-ms"] },
			view: { type: "string" },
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

function viewOf(text: string | undefined): Result<number | undefined, string> {
	if (text === undefined) {
		return ok(undefined);
	}
	return /^\d+$/.test(text) && Number(text) <= 65_535
		? ok(Number(text))
		: err(`--view takes a port from 0 to 65535, not ${text}`);
}

/** The two options that take a number. */
function settleMsAndViewOf(
	values: ReturnType<typeof parseCommandLine>["values"],
): Result<Pick<Arguments, "settleMs" | "view">, string> {
	const settleMs = settleMsOf(values["settle-ms"]);
	const view = viewOf(values.view);
	if (!settleMs.ok) {
		return settleMs;
	}
	return view.ok ? ok({ settleMs: settleMs.value, view: view.value }) : view;
}

/** The arguments of a command line, or what is wrong with it. */
export function parseArguments(argv: readonly string[]): Result<Arguments, string> {
	const given = optionsAndPositionals(argv);
	if (!given.ok) {
		return given;
	}
	const file = fileOf(given.value.positionals);
	const model = modelOf(given.value.values.model);
	const numbers = settleMsAndViewOf(given.value.values);
	if (!file.ok) {
		return file;
	}
	if (!model.ok) {
		return model;
	}
	return numbers.ok ? ok({ file: file.value, model: model.value, ...numbers.value }) : numbers;
}

/** Where the state of a chat file is kept: a SQLite file next to it, hidden, named after it. */
export function statePath(file: string): string {
	return join(dirname(file), `.${basename(file)}.petrus.sqlite`);
}

/**
 * What the command takes from the process that runs it: the command line, the models, the stop signals, where its
 * lines go, and the seams of the host.
 */
export type CommandOptions = {
	/** The command line after the name of the script. */
	readonly arguments: readonly string[];
	/** The models that the command may name. */
	readonly models: Models;
	readonly bootId: string;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	/** See `HostOptions.modelRetryDelayMs`. */
	readonly modelRetryDelayMs: number;
	/** Calls the listener at each signal that asks the process to stop. */
	readonly onStopSignal: (listener: () => void) => void;
	readonly log: (line: string) => void;
	readonly logError: (line: string) => void;
	/** The directory of the built app of the live view. `--view` needs its `index.html`. */
	readonly viewerApp: string;
};

/** How long a task waits before it runs work again that threw, such as `publish` on a file that keeps changing. */
const retryDelayMs = 2_000;

/**
 * The starts of transitions that one run of the host may make: about 2,000 turns, at five starts a turn (see
 * `HostOptions.startLimit`), or 10,000 saves with no message.
 */
const startLimit = 10_000;

/** The arguments, when the command line is right and the models have its model. */
function validArguments(options: CommandOptions): Result<Arguments, string> {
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
 * Waits for the end of a running host and gives its exit code: 0 after a clean close, 1 after a Harness that
 * failed. The first stop signal closes the host, also when it came before the host was open. Durable's close
 * waits for the request to the model, and a provider can ignore its abort, so a second signal ends the wait at
 * once, with 1.
 */
export function exitCode(
	host: Host,
	stop: StopSignals,
	options: Pick<CommandOptions, "log" | "logError">,
): Promise<number> {
	const ended = host.ended.then(({ kind }) => (kind === "closed" ? 0 : 1));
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

/**
 * Creates the chat file when it is missing. It is ok when a file is there that the process can read and write;
 * the error says why the path cannot be the chat file. This runs before the state is opened: a path that is
 * refused leaves no state behind.
 */
async function createChatFile(file: string): Promise<Result<undefined, string>> {
	try {
		await createIfMissing(file);
		return ok(undefined);
	} catch (error) {
		return err(messageOf(error));
	}
}

/**
 * What the host keeps the notes of the view with. A note that is not stored, and a stored one that cannot be read,
 * is one line of `logError`: a line of `log` would be a note itself.
 */
function notesOf(view: ServedView, options: CommandOptions): HostNotes {
	const failed = (error: unknown): void => {
		options.logError(`report note: ${messageOf(error)}`);
	};
	return { restore: view.restoreNotes, failed };
}

/**
 * The host of the chat file, over the SQLite state next to it and the watch of the system. A host that fails to
 * start closes the storage: with its Harness, or by itself when it fails before a Harness exists. With a view, the
 * host hands it the net instance, and keeps its notes.
 */
async function openChatHost(
	given: Arguments,
	state: string,
	options: CommandOptions,
	view: ServedView | undefined,
): Promise<Host> {
	const opened = await openHostStorage({ sqlitePath: state }, context);
	try {
		const host = await openHost({
			file: given.file,
			model: given.model,
			settleMs: given.settleMs,
			state,
			storage: opened.storage,
			revisionStore: opened.revisionStore,
			models: options.models,
			retryDelayMs,
			modelRetryDelayMs: options.modelRetryDelayMs,
			startLimit,
			bootId: options.bootId,
			clock: options.clock,
			setTimer: options.setTimer,
			watch: watchDirectory,
			log: options.log,
			observe: view?.observe,
			notes: view === undefined ? undefined : notesOf(view, options),
		});
		const ended = host.ended.finally(() => opened.close(context));
		return {
			ended,
			close: async () => {
				await host.close();
				await ended;
			},
		};
	} catch (error) {
		await opened.close(context);
		throw error;
	}
}

/**
 * Waits for a host that is being opened, and then for its end, and gives the exit code: that of the running
 * host, or 1 when the opening failed, which prints one line. A second stop signal during the opening does not
 * wait for it; a host that still opens is closed.
 */
async function exitCodeOfOpening(
	opening: Promise<Host>,
	state: string,
	stop: StopSignals,
	options: CommandOptions,
): Promise<number> {
	const stoppedTwice = stop.second.then(() => "stopped twice" as const);
	const outcome = opening.then(ok, (error: unknown) => err(error));
	const first = await Promise.race([stoppedTwice, outcome]);
	if (first === "stopped twice") {
		void outcome.then((late) => (late.ok ? late.value.close() : undefined)).catch(() => undefined);
		return 1;
	}
	if (!first.ok) {
		options.logError(`the start failed, with the state ${state}: ${messageOf(first.error)}`);
		return 1;
	}
	return exitCode(first.value, stop, options);
}

/** The files of the built app, when the command line asks for the view. A view with no built app is refused. */
async function builtAppFiles(given: Arguments, options: CommandOptions): Promise<Result<AppFiles | undefined, string>> {
	if (given.view === undefined) {
		return ok(undefined);
	}
	const app = await readApp(options.viewerApp);
	return app === undefined
		? err("--view needs the built viewer: run pnpm --filter @petrus/example-markdown-chat build")
		: ok(app);
}

/** The view that listens on its port, when the command line asks for one. A port that is taken is refused. */
async function servedView(
	given: Arguments,
	app: AppFiles | undefined,
	options: CommandOptions,
): Promise<Result<ServedView | undefined, string>> {
	if (given.view === undefined || app === undefined) {
		return ok(undefined);
	}
	const report = (error: unknown): void => {
		options.log(`report view: ${messageOf(error)}`);
	};
	const viewOptions = {
		port: given.view,
		app,
		file: given.file,
		statePath: statePath(given.file),
		clock: options.clock,
		report,
	};
	return openView(viewOptions).then(ok, (error: unknown) =>
		err(`--view cannot listen on port ${String(given.view)}: ${messageOf(error)}`),
	);
}

/**
 * Does what the host needs before its state opens, with or without a view: it reads the built app when a view
 * is asked for, creates a missing chat file, and opens the view on its port. It gives the served view, or
 * `undefined` when none is asked for. Each failure is one line, and leaves no state behind.
 */
async function createFileAndServeView(
	given: Arguments,
	options: CommandOptions,
): Promise<Result<ServedView | undefined, string>> {
	const app = await builtAppFiles(given, options);
	if (!app.ok) {
		return app;
	}
	const created = await createChatFile(given.file);
	return created.ok
		? servedView(given, app.value, options)
		: err(`${given.file} cannot be the chat file: ${created.error}; ${usage}`);
}

/**
 * Runs the host with its view, which closes with the host. Each line that goes to `log` is also a note of the
 * view, which the host stores for the view of its next run. A line that goes to `logError`, as for a start or a
 * close that failed, is on the terminal only.
 */
async function runViewed(
	given: Arguments,
	view: ServedView,
	stop: StopSignals,
	options: CommandOptions,
): Promise<number> {
	const log = (line: string): void => {
		options.log(line);
		view.note(line);
	};
	const noted = { ...options, log };
	const state = statePath(given.file);
	log(`view ${view.url}`);
	try {
		return await exitCodeOfOpening(openChatHost(given, state, noted, view), state, stop, noted);
	} finally {
		await view.close();
	}
}

/**
 * Runs the host of the chat file that the command line names, until a stop signal or a failure, and gives the exit
 * code of the process. A command line that is wrong, a path that cannot be the chat file, or a view that cannot be
 * served prints one line and gives 2. For the first two the line ends with the usage.
 */
export async function runCommand(options: CommandOptions): Promise<number> {
	const parsed = validArguments(options);
	if (!parsed.ok) {
		options.logError(`${parsed.error}; ${usage}`);
		return 2;
	}
	// The signals are taken before the host is opened, so one that comes during the opening closes the host, and
	// does not end the process by its default action with the state half written.
	const stop = stopSignals(options.onStopSignal);
	const given = { ...parsed.value, file: resolve(parsed.value.file) };
	const prepared = await createFileAndServeView(given, options);
	if (!prepared.ok) {
		options.logError(prepared.error);
		return 2;
	}
	if (prepared.value !== undefined) {
		return runViewed(given, prepared.value, stop, options);
	}
	const state = statePath(given.file);
	return exitCodeOfOpening(openChatHost(given, state, options, undefined), state, stop, options);
}
