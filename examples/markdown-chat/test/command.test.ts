import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import type { SessionEnd } from "@earendil-works/pi-durable";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Place } from "@petrus/petri-net";
import { definitionOrder, placeId } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import type { CommandOptions, StopSignals } from "../src/command.ts";
import { exitCode, parseArguments, runCommand, statePath, usage } from "../src/command.ts";
import type { Host } from "../src/host.ts";
import { context } from "./desk.ts";
import { answerTo, fauxModel } from "./faux-model.ts";
import { processTimer, until } from "./waiting.ts";

describe("parseArguments", () => {
	test("takes one file, with the default model and settle time", () => {
		expect(parseArguments(["chat.md"])).toStrictEqual({
			ok: true,
			value: { file: "chat.md", model: { provider: "openai", modelId: "gpt-6-luna" }, settleMs: 2000 },
		});
	});

	test("takes the longest settle time that a timer can wait", () => {
		expect(parseArguments(["chat.md", "--settle-ms", "2147483647"])).toMatchObject({
			ok: true,
			value: { settleMs: 2_147_483_647 },
		});
	});

	test("takes a model and a settle time, in any place", () => {
		expect(parseArguments(["--settle-ms", "0", "chat.md", "--model", "faux/some/model"])).toStrictEqual({
			ok: true,
			value: { file: "chat.md", model: { provider: "faux", modelId: "some/model" }, settleMs: 0 },
		});
	});

	test.each([
		["no file", [], "give one Markdown file"],
		["two files", ["one.md", "two.md"], "give one Markdown file"],
		["a model with no provider", ["chat.md", "--model", "luna"], "--model takes <provider>/<id>, not luna"],
		["a model with no id", ["chat.md", "--model", "openai/"], "--model takes <provider>/<id>, not openai/"],
		[
			"a settle time that is no whole number",
			["chat.md", "--settle-ms", "1.5"],
			"--settle-ms takes a number of milliseconds up to 2147483647, not 1.5",
		],
		[
			"a settle time longer than a timer can wait",
			["chat.md", "--settle-ms", "2147483648"],
			"--settle-ms takes a number of milliseconds up to 2147483647, not 2147483648",
		],
		["an option it does not have", ["chat.md", "--tools"], "an option is unknown or has no value"],
		["an option with no value", ["chat.md", "--model"], "an option is unknown or has no value"],
	])("refuses %s", (_case, argv, problem) => {
		expect(parseArguments(argv)).toStrictEqual({ ok: false, error: problem });
	});
});

test("statePath is a hidden SQLite file next to the chat file, named after it", () => {
	expect(statePath(join("notes", "chat.md"))).toBe(join("notes", ".chat.md.petrus.sqlite"));
});

/** True for the user that may read and write every file, whatever its permissions. */
const asRoot = process.getuid?.() === 0;

/** Leaves a state at the path whose root conversation holds an instance of another net than the chat's. */
async function otherNetIn(state: string): Promise<void> {
	const things: Place = { id: placeId("things"), colourSet: { name: "Thing", contains: () => true } };
	const clock = { now: () => 0 };
	const runtime = createRuntime({
		name: "other",
		nonce: "other",
		net: { places: [things], transitions: [] },
		policy: definitionOrder,
		clock,
		startLimit: 1,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	const storage = await openNodeSqliteStorage(state);
	const harness = await Harness.open(storage, { models: createModels(), registry, now: clock.now }, context);
	const root = await harness.root(context);
	await runtime.instance(harness, root.id).enqueue({ requestId: "thing", tokens: { [things.id]: [1] } }, context);
	await harness.close(context);
}

describe("exitCode", () => {
	/** A host that a test ends, the stop signals that a test sends, and what the command printed. */
	function fakes(close: () => Promise<void> = () => Promise.resolve()): {
		readonly host: Host;
		readonly end: (end: SessionEnd) => void;
		readonly stop: StopSignals;
		readonly first: () => void;
		readonly second: () => void;
		readonly printed: { readonly logs: string[]; readonly errors: string[] };
		readonly options: Pick<CommandOptions, "log" | "logError">;
	} {
		const ended = Promise.withResolvers<SessionEnd>();
		const first = Promise.withResolvers<undefined>();
		const second = Promise.withResolvers<undefined>();
		const printed = { logs: [] as string[], errors: [] as string[] };
		return {
			host: { close, ended: ended.promise },
			end: ended.resolve,
			stop: { first: first.promise, second: second.promise },
			first: () => {
				first.resolve(undefined);
			},
			second: () => {
				second.resolve(undefined);
			},
			printed,
			options: { log: (line) => printed.logs.push(line), logError: (line) => printed.errors.push(line) },
		};
	}

	test("is 1 when the host ended as failed", async () => {
		const { host, end, stop, options } = fakes();
		end({ reason: "failed", error: new Error("the disk is full") });
		expect(await exitCode(host, stop, options)).toBe(1);
	});

	test("is 0 when the first stop signal closed the host", async () => {
		const closing = fakes(() => {
			closing.end({ reason: "closed" });
			return Promise.resolve();
		});
		closing.first();
		expect(await exitCode(closing.host, closing.stop, closing.options)).toBe(0);
		expect(closing.printed).toStrictEqual({ logs: ["closing; a second signal exits at once"], errors: [] });
	});

	test("is 1 when the close at the first stop signal fails, and the failure is printed", async () => {
		const { host, stop, first, printed, options } = fakes(() => Promise.reject(new Error("the storage is away")));
		first();
		expect(await exitCode(host, stop, options)).toBe(1);
		expect(printed.errors).toStrictEqual(["the close failed: Error: the storage is away"]);
	});

	test("is 1 at once at a second stop signal, while the close still waits", async () => {
		let closes = 0;
		const { host, stop, first, second, options } = fakes(() => {
			closes += 1;
			return new Promise(() => undefined);
		});
		const code = exitCode(host, stop, options);
		first();
		await until(() => closes === 1, "the close");
		second();
		expect(await code).toBe(1);
	});

	test("is 1 when the Harness failed during the close", async () => {
		const closing = fakes(() => {
			closing.end({ reason: "failed", error: new Error("the disk is full") });
			return Promise.resolve();
		});
		closing.first();
		expect(await exitCode(closing.host, closing.stop, closing.options)).toBe(1);
	});
});

describe("runCommand", () => {
	let directory = "";
	let file = "";
	/** The commands that the test started. Each gets a stop signal after the test, also when a wait of the test failed. */
	let commands: { readonly code: Promise<number>; readonly stop: () => void }[] = [];

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "markdown-chat-command-"));
		file = join(directory, "chat.md");
		commands = [];
	});

	afterEach(async () => {
		for (const running of commands) {
			running.stop();
			await running.code.catch(() => undefined);
		}
		// A test may have closed the directory to writes.
		chmodSync(directory, 0o755);
		rmSync(directory, { recursive: true, force: true });
	});

	/** The command over a faux model, and what it printed. `stop` is the stop signal of the process. */
	function command(argv: readonly string[]): {
		readonly code: Promise<number>;
		readonly logs: readonly string[];
		readonly errors: readonly string[];
		readonly stop: () => void;
	} {
		const model = fauxModel();
		const logs: string[] = [];
		const errors: string[] = [];
		const listeners: (() => void)[] = [];
		const options: CommandOptions = {
			arguments: argv.map((word) => (word === "<faux>" ? `${model.ref.provider}/${model.ref.modelId}` : word)),
			models: model.models,
			bootId: "boot",
			clock: { now: () => Date.now() },
			setTimer: processTimer,
			onStopSignal: (listener) => listeners.push(listener),
			log: (line) => logs.push(line),
			logError: (line) => errors.push(line),
		};
		const running = { code: runCommand(options), logs, errors, stop: () => listeners[0]?.() };
		commands.push(running);
		return running;
	}

	test("answers the file's message, keeps the state next to the file, and ends with 0 at a stop signal", async () => {
		writeFileSync(file, "First?\n");
		const running = command([file, "--model", "<faux>", "--settle-ms", "10"]);
		await until(() => running.logs.includes("block 1 written"), "block 1");
		running.stop();
		expect(await running.code).toBe(0);
		expect(readFileSync(file, "utf8")).toContain(answerTo("First?"));
		expect(existsSync(statePath(file))).toBe(true);
		expect(running.logs.slice(-2)).toStrictEqual(["closing; a second signal exits at once", "closed"]);
		expect(running.errors).toStrictEqual([]);
	});

	test("a stop signal during the start closes the host once it is open, and ends with 0", async () => {
		const running = command([file, "--model", "<faux>"]);
		running.stop();
		expect(await running.code).toBe(0);
		expect(running.logs.slice(1)).toStrictEqual(["closing; a second signal exits at once", "closed"]);
		expect(existsSync(file)).toBe(true);
	});

	test("a second stop signal during the start ends with 1 at once, and the host that still opens is closed", async () => {
		const running = command([file, "--model", "<faux>"]);
		running.stop();
		running.stop();
		expect(await running.code).toBe(1);
		await until(() => running.logs.includes("closed"), "the close of the host that opened late");
	});

	test("a command line that is wrong prints one line with the usage, ends with 2, and creates nothing", async () => {
		const running = command([file, "--model", "luna"]);
		expect(await running.code).toBe(2);
		expect(running.errors).toStrictEqual([`--model takes <provider>/<id>, not luna; ${usage}`]);
		expect(running.logs).toStrictEqual([]);
		expect(existsSync(file) || existsSync(statePath(file))).toBe(false);
	});

	test("a directory as the chat file prints one line, ends with 2, and leaves no state behind", async () => {
		const notes = join(directory, "notes");
		mkdirSync(notes);
		const running = command([notes, "--model", "<faux>"]);
		expect(await running.code).toBe(2);
		expect(running.errors).toHaveLength(1);
		expect(running.errors[0]).toContain(`${notes} cannot be the chat file: EISDIR`);
		expect(running.errors[0]?.endsWith(usage)).toBe(true);
		expect(running.logs).toStrictEqual([]);
		expect(readdirSync(directory)).toStrictEqual(["notes"]);
	});

	// The user root may read and write every file, so these cases do not exist for it.
	test.skipIf(asRoot).each([
		["read", 0o200],
		["written", 0o400],
	])("a file that the process may not have %s ends with 2, and leaves no state behind", async (_case, mode) => {
		writeFileSync(file, "First?\n");
		chmodSync(file, mode);
		const running = command([file, "--model", "<faux>"]);
		expect(await running.code).toBe(2);
		expect(running.errors).toHaveLength(1);
		expect(running.errors[0]).toContain(`${file} cannot be the chat file: EACCES`);
		expect(readdirSync(directory)).toStrictEqual(["chat.md"]);
	});

	test("a path below a file ends with 2", async () => {
		writeFileSync(file, "First?\n");
		const below = join(file, "chat.md");
		const running = command([below, "--model", "<faux>"]);
		expect(await running.code).toBe(2);
		expect(running.errors).toHaveLength(1);
		expect(running.errors[0]).toContain(`${below} cannot be the chat file: `);
	});

	test("creates the missing directories of the chat file", async () => {
		const deep = join(directory, "notes", "today", "chat.md");
		const running = command([deep, "--model", "<faux>"]);
		running.stop();
		expect(await running.code).toBe(0);
		expect(readFileSync(deep, "utf8")).toBe("");
	});

	test.each([
		[
			"a directory",
			(state: string): void => {
				mkdirSync(state);
			},
			"unable to open database file",
		],
		[
			"no database",
			(state: string): void => {
				writeFileSync(state, "no database ".repeat(20));
			},
			"file is not a database",
		],
	])("a state file that is %s prints one line and ends with 1", async (_case, plant, problem) => {
		writeFileSync(file, "First?\n");
		plant(statePath(file));
		const running = command([file, "--model", "<faux>"]);
		expect(await running.code).toBe(1);
		expect(running.errors).toStrictEqual([`the start failed, with the state ${statePath(file)}: ${problem}`]);
		expect(running.logs).toStrictEqual([]);
	});

	test.skipIf(asRoot)("a directory where no state can be created ends with 1", async () => {
		writeFileSync(file, "First?\n");
		chmodSync(directory, 0o555);
		const running = command([file, "--model", "<faux>"]);
		expect(await running.code).toBe(1);
		expect(running.errors).toStrictEqual([
			`the start failed, with the state ${statePath(file)}: unable to open database file`,
		]);
	});

	test("a state that holds another net ends with 1, and the state is closed", async () => {
		writeFileSync(file, "First?\n");
		await otherNetIn(statePath(file));
		const running = command([file, "--model", "<faux>"]);
		expect(await running.code).toBe(1);
		expect(running.errors).toStrictEqual([
			`the start failed, with the state ${statePath(file)}: the conversation holds an instance of the net other, not markdown-chat`,
		]);
		// SQLite removes its `-wal` and `-shm` files when the last connection to the database closes.
		expect(readdirSync(directory).sort()).toStrictEqual([".chat.md.petrus.sqlite", "chat.md"]);
	});

	test("a model that the models do not have ends with 2", async () => {
		const running = command([file, "--model", "openai/gpt-6-luna"]);
		expect(await running.code).toBe(2);
		expect(running.errors).toStrictEqual([`no model openai/gpt-6-luna is known; ${usage}`]);
	});
});
