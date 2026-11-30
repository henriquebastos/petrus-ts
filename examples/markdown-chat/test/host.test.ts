import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { Storage } from "@earendil-works/pi-durable";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { definitionOrder, tokensAt } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { exitCode } from "../src/command.ts";
import type { Watch } from "../src/directory-watch.ts";
import { temporaryPath } from "../src/disk-file.ts";
import type { Host, HostOptions } from "../src/host.ts";
import { openHost } from "../src/host.ts";
import type { Assistant } from "../src/net.ts";
import { markdownChatPlaces, markdownChatExecutions } from "../src/net.ts";
import { askedIn, context, cyclePlaces, DiskStorage, isPlantedCrash } from "./desk.ts";
import type { FauxModel } from "./faux-model.ts";
import { answerTo, fauxModel } from "./faux-model.ts";
import { memoryFile } from "./memory-file.ts";
import { createTimers } from "./timers.ts";
import { processTimer, until, watchedDirectory } from "./waiting.ts";

function lines(...parts: readonly string[]): string {
	return parts.join("\n");
}

function block(n: number, written: string): readonly string[] {
	return [`<!-- petrus:assistant ${String(n)} -->`, written, `<!-- petrus:end ${String(n)} -->`];
}

let directory = "";
let file = "";
let state = "";
let boots = 0;
/** The hosts that the test opened. Each is closed after the test, also when a wait of the test failed. */
let hosts: Host[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "markdown-chat-host-"));
	file = join(directory, "chat.md");
	state = join(directory, ".chat.md.petrus.sqlite");
	boots = 0;
	hosts = [];
});

afterEach(async () => {
	// A host that the test closed, or whose Harness failed, has ended; its second close changes nothing.
	await Promise.all(hosts.map((host) => host.close().catch(() => undefined)));
	rmSync(directory, { recursive: true, force: true });
});

/**
 * A host over the directory of the test, with real timers and the watch of the system unless a test gives others.
 * `armed` waits until that watch reports changes: a test awaits it before it saves the file for the watch to see.
 */
async function hostOver(
	storage: Storage,
	model: FauxModel,
	others: Partial<HostOptions> = {},
): Promise<{ readonly host: Host; readonly logs: readonly string[]; readonly armed: () => Promise<void> }> {
	const logs: string[] = [];
	const watched = watchedDirectory();
	boots += 1;
	const host = await openHost({
		file,
		storage,
		state,
		models: model.models,
		model: model.ref,
		settleMs: 10,
		retryDelayMs: 5,
		startLimit: 100,
		bootId: `boot${String(boots)}`,
		clock: { now: () => Date.now() },
		setTimer: processTimer,
		watch: watched.watch,
		log: (line) => logs.push(line),
		observe: undefined,
		...others,
	});
	hosts.push(host);
	return { host, logs, armed: watched.armed };
}

async function closed(host: Host): Promise<void> {
	await host.close();
	expect(await host.ended).toStrictEqual({ reason: "closed" });
}

/** The number of tokens of the cycle in the net instance that the storage holds. No host may be open over it. */
async function cycleTokensIn(storage: Storage): Promise<number> {
	const assistant: Assistant = { ask: () => Promise.reject(new Error("no handler runs here")) };
	const notices = { published: () => undefined, unanswered: () => undefined };
	const runtime = createRuntime({
		name: "markdown-chat",
		nonce: "reader",
		net: markdownChatPlaces,
		policy: definitionOrder,
		clock: { now: () => 0 },
		executions: markdownChatExecutions(memoryFile(), assistant, notices, 0),
		startLimit: 0,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	const harness = await Harness.open(storage, { models: createModels(), registry }, context);
	try {
		const { marking } = await runtime.instance(harness, (await harness.root(context)).id).state(context);
		return cyclePlaces.reduce((sum, place) => sum + tokensAt(marking, place).length, 0);
	} finally {
		await harness.close(context);
	}
}

describe("openHost", () => {
	test("a message in the file gets a block, and a message appended later gets the next block from a model that saw the first turn", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		const { host, logs, armed } = await hostOver(await openNodeSqliteStorage(state), model);
		await until(() => logs.includes("block 1 written"), "block 1");
		expect(readFileSync(file, "utf8")).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
		await armed();
		appendFileSync(file, "Second?\n");
		await until(() => logs.includes("block 2 written"), "block 2");
		expect(readFileSync(file, "utf8")).toBe(
			lines(
				"First?",
				"",
				...block(1, answerTo("First?")),
				"",
				"Second?",
				"",
				...block(2, answerTo("Second?")),
				"",
				"",
			),
		);
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		await closed(host);
		expect(logs).toStrictEqual([
			`chat ${file}, state ${state}, model ${model.ref.provider}/${model.ref.modelId}`,
			"block 1 written",
			"block 2 written",
			"closed",
		]);
		expect(readdirSync(directory)).not.toContain(basename(temporaryPath(file)));
	});

	test("creates a missing file, and an empty file calls no model until a message is saved in it", async () => {
		const model = fauxModel();
		const { host, logs, armed } = await hostOver(await openNodeSqliteStorage(state), model);
		expect(existsSync(file)).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("");
		await armed();
		writeFileSync(file, "First?\n");
		await until(() => logs.includes("block 1 written"), "block 1");
		// The one request is for the message: the start, which read the empty file, asked nothing.
		expect(model.requests()).toStrictEqual([["First?"]]);
		await closed(host);
	});

	test("a new host over the same directory continues the conversation", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		const first = await hostOver(await openNodeSqliteStorage(state), model);
		await until(() => first.logs.includes("block 1 written"), "block 1");
		await closed(first.host);
		appendFileSync(file, "Second?\n");
		const second = await hostOver(await openNodeSqliteStorage(state), model);
		await until(() => second.logs.includes("block 2 written"), "block 2");
		await closed(second.host);
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(await askedIn(await openNodeSqliteStorage(state))).toStrictEqual(["First?", "Second?"]);
	});

	test("a host that died five times during one answer gives the answer at the sixth start, where it runs the parked tasks again", async () => {
		writeFileSync(file, "First?\n");
		const storage = new DiskStorage();
		const model = fauxModel();
		// The process dies when the model's answer arrives: the storage takes no commit from then on.
		model.respond((asked) => {
			storage.commitsLeft = 0;
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		for (let death = 1; death <= 5; death += 1) {
			storage.commitsLeft = Number.POSITIVE_INFINITY;
			const { host, logs } = await hostOver(storage, model);
			const end = await host.ended;
			expect(end.reason === "failed" && isPlantedCrash(end.error)).toBe(true);
			expect(logs.at(-1)).toBe("failed: the process died");
			expect(model.requests()).toHaveLength(death);
		}
		storage.commitsLeft = Number.POSITIVE_INFINITY;
		model.respond((asked) => fauxAssistantMessage(answerTo(asked.at(-1) ?? "")));
		const { host, logs } = await hostOver(storage, model);
		await until(() => logs.includes("block 1 written"), "block 1");
		await closed(host);
		// The task of `answer` and Durable's task of the request to the model were both cut off five times.
		expect(logs.filter((line) => line.startsWith("report task_parked: "))).toHaveLength(2);
		expect(logs.filter((line) => line.endsWith("was parked and runs again"))).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
		expect(await askedIn(storage)).toStrictEqual(["First?"]);
	});

	test("logs an unanswered message with its number, the reason and the detail", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		model.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401: the key is wrong" }));
		const { host, logs } = await hostOver(await openNodeSqliteStorage(state), model);
		await until(() => logs.includes("block 1 written"), "block 1");
		await closed(host);
		expect(logs.slice(1)).toStrictEqual([
			"message 1 not answered: model_error: 401: the key is wrong",
			"block 1 written",
			"closed",
		]);
	});

	test("a file that is not valid UTF-8 is reported and not written, and is answered once saved as UTF-8", async () => {
		// "Qu\u00e9?" as Latin-1: the byte E9 with 3F after it is no character of UTF-8.
		const latin1 = Buffer.from([0x51, 0x75, 0xe9, 0x3f, 0x0a]);
		writeFileSync(file, latin1);
		const model = fauxModel();
		const { host, logs, armed } = await hostOver(await openNodeSqliteStorage(state), model);
		await until(() => logs.length > 1, "a line about the file");
		expect(logs[1]).toBe(`report task_error: ${file} is not valid UTF-8; save it as UTF-8 to go on`);
		expect(readFileSync(file)).toStrictEqual(latin1);
		expect(model.requests()).toStrictEqual([]);
		await armed();
		writeFileSync(file, "Qu\u00e9?\n");
		await until(() => logs.includes("block 1 written"), "block 1");
		expect(readFileSync(file, "utf8")).toBe(lines("Qu\u00e9?", "", ...block(1, answerTo("Qu\u00e9?")), "", ""));
		await closed(host);
		// The task of `read` ran again every few milliseconds: the same report in a row is one line.
		expect(logs.slice(1)).toStrictEqual([logs[1], "block 1 written", "closed"]);
	});

	test("passes a change of the file's own name, or of no name, to the save reporter, and no other change of the directory", async () => {
		const timers = createTimers();
		const changes: ((name: string | null) => void)[] = [];
		const watched: string[] = [];
		const watch: Watch = (watchedDirectory, onChange) => {
			watched.push(watchedDirectory);
			changes.push(onChange);
			return () => undefined;
		};
		const model = fauxModel();
		const { host } = await hostOver(await openNodeSqliteStorage(state), model, {
			watch,
			setTimer: timers.setTimer,
			settleMs: 100,
		});
		expect(watched).toStrictEqual([directory]);
		// The quiet time that the start arms ends first, so each change below shows what it arms.
		timers.pass(100);
		const change = (name: string | null): readonly number[] => {
			changes[0]?.(name);
			return timers.armed();
		};
		expect(change(".chat.md.petrus.tmp")).toStrictEqual([]);
		expect(change(".chat.md.petrus.sqlite-wal")).toStrictEqual([]);
		expect(change("other.md")).toStrictEqual([]);
		expect(change("chat.md")).toStrictEqual([100]);
		timers.pass(100);
		expect(change(null)).toStrictEqual([100]);
		await closed(host);
		expect(timers.armed()).toStrictEqual([]);
	});

	test("passes a change whose name differs from the file's only in case or in Unicode form", async () => {
		const timers = createTimers();
		const changes: ((name: string | null) => void)[] = [];
		const watch: Watch = (_directory, onChange) => {
			changes.push(onChange);
			return () => undefined;
		};
		// A file system that ignores case and form opens the file under the name the person typed, and its watch
		// reports the name it stored.
		const typed = join(directory, "Caf\u00e9.md");
		await hostOver(await openNodeSqliteStorage(state), fauxModel(), {
			file: typed,
			watch,
			setTimer: timers.setTimer,
			settleMs: 100,
		});
		timers.pass(100);
		const change = (name: string): readonly number[] => {
			changes[0]?.(name);
			const armed = timers.armed();
			timers.pass(100);
			return armed;
		};
		expect(change("caf\u00e9.md")).toStrictEqual([100]);
		expect(change("Cafe\u0301.md")).toStrictEqual([100]);
		expect(change("CAFE\u0301.MD")).toStrictEqual([100]);
		expect(change("Cafe.md")).toStrictEqual([]);
	});

	test("a change that the watch does not report, made right after the start, is answered one quiet time later", async () => {
		const timers = createTimers();
		const model = fauxModel();
		const { logs } = await hostOver(await openNodeSqliteStorage(state), model, {
			watch: () => () => undefined,
			setTimer: timers.setTimer,
			settleMs: 100,
		});
		// The system arms its watch a moment after it starts, so it can miss this save. The start's own quiet time runs.
		writeFileSync(file, "First?\n");
		expect(timers.armed()).toStrictEqual([100]);
		timers.pass(100);
		await until(() => logs.includes("block 1 written"), "block 1");
		expect(model.requests()).toStrictEqual([["First?"]]);
	});

	test("hands an observer the executable net, a read of the committed state and a wake at each commit, before any task runs", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		const observed: unknown[] = [];
		let wakes = 0;
		const { host, logs } = await hostOver(await openNodeSqliteStorage(state), model, {
			observe: async ({ net, read, subscribe }) => {
				const { log } = await read();
				observed.push({
					transitions: net.transitions.map(({ id }) => String(id)),
					log: log.map((entry) => (entry.kind === "ingress" ? entry.requestId : entry.transition)),
					asked: model.requests().length,
				});
				subscribe(() => {
					wakes += 1;
				});
			},
		});
		await until(() => logs.includes("block 1 written"), "block 1");
		await closed(host);
		expect(observed).toStrictEqual([
			{
				transitions: [
					"read",
					"read:message",
					"read:nothing",
					"answer",
					"answer:answered",
					"answer:unanswered",
					"publish",
					"publish:published",
				],
				log: ["start"],
				asked: 0,
			},
		]);
		// A turn makes more than ten commits of the net instance alone.
		expect(wakes).toBeGreaterThan(10);
	});

	test("an observer that fails makes openHost reject with its error, and the Harness closes", async () => {
		const logs: string[] = [];
		const opening = hostOver(await openNodeSqliteStorage(state), fauxModel(), {
			observe: () => Promise.reject(new Error("the view is away")),
			log: (line) => logs.push(line),
		});
		await expect(opening).rejects.toThrow("the view is away");
		expect(logs.at(-1)).toBe("closed");
	});

	test("a watch that throws at the start closes the Harness, and openHost rejects with its error", async () => {
		const logs: string[] = [];
		const watch: Watch = () => {
			throw new Error("the directory cannot be watched");
		};
		const opening = hostOver(await openNodeSqliteStorage(state), fauxModel(), {
			watch,
			log: (line) => logs.push(line),
		});
		await expect(opening).rejects.toThrow("the directory cannot be watched");
		expect(logs.at(-1)).toBe("closed");
	});

	test("a start that fails before a Harness exists closes the storage", async () => {
		// A directory cannot be the chat file, so the start fails where it creates the file.
		const notes = join(directory, "notes");
		mkdirSync(notes);
		const opening = hostOver(await openNodeSqliteStorage(state), fauxModel(), { file: notes });
		await expect(opening).rejects.toThrow("EISDIR");
		// SQLite removes its `-wal` and `-shm` files when the last connection to the database closes.
		expect(readdirSync(directory).sort()).toStrictEqual([".chat.md.petrus.sqlite", "notes"]);
	});

	test("a second start over the same storage adds no second token of the cycle", async () => {
		const storage = new DiskStorage();
		const model = fauxModel();
		await closed((await hostOver(storage, model)).host);
		await closed((await hostOver(storage, model)).host);
		expect(await cycleTokensIn(storage)).toBe(1);
	});

	test("a host that reached the start limit of one run ends as failed, and a new start goes on", async () => {
		writeFileSync(file, "First?\n");
		const storage = new DiskStorage();
		const model = fauxModel();
		// One turn takes four starts: read, answer, publish, and the read after the block. The next save, which the
		// host reports a quiet time after its start, finds no start left.
		const first = await hostOver(storage, model, { startLimit: 4 });
		const paused =
			"the net reached the limit of 4 transition starts for one run of the host; start the host again to go on";
		expect(await first.host.ended).toStrictEqual({ reason: "failed", error: new Error(paused) });
		expect(first.logs.slice(1)).toStrictEqual([
			"block 1 written",
			`report start limit: ${paused}`,
			`failed: ${paused}`,
		]);
		appendFileSync(file, "Second?\n");
		const second = await hostOver(storage, model);
		await until(() => second.logs.includes("block 2 written"), "block 2");
		await closed(second.host);
		expect(await askedIn(storage)).toStrictEqual(["First?", "Second?"]);
	});

	test("a pause at the end of a transition ends the host", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		// The one start is that of `read`. Its end puts the message, and `answer` finds no start left: the pause
		// comes in the commit of that end, and no save follows it, as no watch reports here and no time passes.
		const { host, logs } = await hostOver(new DiskStorage(), model, {
			startLimit: 1,
			watch: () => () => undefined,
			setTimer: createTimers().setTimer,
		});
		const paused =
			"the net reached the limit of 1 transition starts for one run of the host; start the host again to go on";
		expect(await host.ended).toStrictEqual({ reason: "failed", error: new Error(paused) });
		expect(logs.slice(1)).toStrictEqual([`report start limit: ${paused}`, `failed: ${paused}`]);
		expect(model.requests()).toStrictEqual([]);
	});

	test("a storage that fails at a commit of the start makes openHost reject, at each of those commits", async () => {
		const model = fauxModel();
		const failures: unknown[] = [];
		const startedAfter = async (commits: number): Promise<Host | undefined> => {
			const storage = new DiskStorage();
			storage.commitsLeft = commits;
			return hostOver(storage, model, { watch: () => () => undefined }).then(
				({ host }) => host,
				(error: unknown) => {
					failures.push(error);
					return undefined;
				},
			);
		};
		let commits = 0;
		let host = await startedAfter(commits);
		while (host === undefined) {
			commits += 1;
			host = await startedAfter(commits);
		}
		// With enough commits the start ends, and the storage fails at the first commit of a task.
		expect((await host.ended).reason).toBe("failed");
		expect(failures.length).toBeGreaterThan(3);
		expect(failures.map(isPlantedCrash)).toStrictEqual(failures.map(() => true));
	});

	test("a save that cannot be enqueued is reported, and the host ends as failed", async () => {
		const timers = createTimers();
		const changes: ((name: string | null) => void)[] = [];
		const watch: Watch = (_directory, onChange) => {
			changes.push(onChange);
			return () => undefined;
		};
		const storage = new DiskStorage();
		const model = fauxModel();
		// While the model holds the request no task commits, so the next commit is the one of the save.
		model.respond(async (asked, signal) => {
			await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		writeFileSync(file, "First?\n");
		const { host, logs } = await hostOver(storage, model, { watch, setTimer: timers.setTimer, settleMs: 100 });
		await until(() => model.requests().length === 1, "the request to the model");
		storage.commitsLeft = 0;
		changes[0]?.("chat.md");
		timers.pass(100);
		expect((await host.ended).reason).toBe("failed");
		expect(logs.filter((line) => line.startsWith("report save: "))).toHaveLength(1);
		expect(logs.at(-1)).toBe("failed: the process died");
	});

	test("a watch that breaks is logged and ends the host as failed, with exit code 1", async () => {
		const errors: ((error: unknown) => void)[] = [];
		const watch: Watch = (_directory, _onChange, onError) => {
			errors.push(onError);
			return () => undefined;
		};
		const { host, logs } = await hostOver(await openNodeSqliteStorage(state), fauxModel(), { watch });
		const gone = new Error("the directory is gone");
		errors[0]?.(gone);
		// `ended` settles only after the Harness has closed. The host fails with the error of the watch.
		expect(await host.ended).toStrictEqual({ reason: "failed", error: gone });
		expect(logs.slice(1)).toStrictEqual(["report watch: the directory is gone", "failed: the directory is gone"]);
		const never = new Promise<undefined>(() => undefined);
		const printed = { log: () => undefined, logError: () => undefined };
		expect(await exitCode(host, { first: never, second: never }, printed)).toBe(1);
		// The Harness closed cleanly: a new host opens over the same state.
		await closed((await hostOver(await openNodeSqliteStorage(state), fauxModel())).host);
	});

	test("a watch that breaks during a close does not change the end of that close", async () => {
		const errors: ((error: unknown) => void)[] = [];
		const watch: Watch = (_directory, _onChange, onError) => {
			errors.push(onError);
			return () => undefined;
		};
		const { host, logs } = await hostOver(await openNodeSqliteStorage(state), fauxModel(), { watch });
		const closing = host.close();
		errors[0]?.(new Error("the directory is gone"));
		await closing;
		expect(await host.ended).toStrictEqual({ reason: "closed" });
		expect(logs.slice(1)).toStrictEqual(["report watch: the directory is gone", "closed"]);
	});

	test("logs the same report only once in a row", async () => {
		const errors: ((error: unknown) => void)[] = [];
		const watch: Watch = (_directory, _onChange, onError) => {
			errors.push(onError);
			return () => undefined;
		};
		const { host, logs } = await hostOver(await openNodeSqliteStorage(state), fauxModel(), { watch });
		errors[0]?.(new Error("the directory is gone"));
		errors[0]?.(new Error("the directory is gone"));
		errors[0]?.(new Error("the directory is back"));
		errors[0]?.(new Error("the directory is gone"));
		await host.ended;
		expect(logs.slice(1)).toStrictEqual([
			"report watch: the directory is gone",
			"report watch: the directory is back",
			"report watch: the directory is gone",
			"failed: the directory is gone",
		]);
	});
});
