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
import type { LiveMessage } from "@petrus/net-view-model";
import { definitionOrder, placeId, tokensAt } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { exitCode } from "../src/command.ts";
import type { Watch } from "../src/directory-watch.ts";
import { temporaryPath } from "../src/disk-file.ts";
import type { Host, HostOptions } from "../src/host.ts";
import { openHost } from "../src/host.ts";
import type { LiveFeed } from "../src/live-feed.ts";
import { createLiveFeed } from "../src/live-feed.ts";
import type { Assistant } from "../src/net.ts";
import { markdownChatPlaces, markdownChatExecutions } from "../src/net.ts";
import { storedNotes } from "../src/note-entries.ts";
import { askedIn, context, cyclePlaces, DiskStorage, isPlantedCrash } from "./desk.ts";
import type { FauxModel } from "./faux-model.ts";
import { answerTo, fauxModel } from "./faux-model.ts";
import { framesOf } from "./live-messages.ts";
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
/** The time of the feeds of a test: each note gets another one, over all its hosts. */
let noteTime = 0;
/** The failures to read or to store a note that the hosts of the test reported. */
let noteFailures: unknown[] = [];

beforeEach(() => {
	noteTime = 0;
	noteFailures = [];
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
		modelRetryDelayMs: 5,
		startLimit: 100,
		bootId: `boot${String(boots)}`,
		clock: { now: () => Date.now() },
		setTimer: processTimer,
		watch: watched.watch,
		log: (line) => logs.push(line),
		observe: undefined,
		notes: undefined,
		...others,
	});
	hosts.push(host);
	return { host, logs, armed: watched.armed };
}

function noteMessages(feed: LiveFeed): readonly Extract<LiveMessage, { type: "note" }>[] {
	return feed.opening().flatMap((message) => (message.type === "note" ? [message] : []));
}

/**
 * A host whose lines are the notes of a feed, as the command makes one with `--view`. `texts` are the lines that
 * the feed holds, those that earlier runs stored first.
 */
async function viewedHostOver(
	storage: Storage,
	model: FauxModel,
	others: Partial<HostOptions> = {},
): Promise<{ readonly host: Host; readonly feed: LiveFeed; readonly texts: () => readonly string[] }> {
	const feed = createLiveFeed({ now: () => noteTime++ });
	const { host } = await hostOver(storage, model, {
		log: feed.note,
		notes: { restore: feed.restoreNotes, failed: (error) => noteFailures.push(error) },
		...others,
	});
	return { host, feed, texts: () => noteMessages(feed).map(({ note }) => note.text) };
}

/** The texts of the notes that the storage holds, oldest first. No host may be open over it. */
async function noteTextsIn(storage: Storage): Promise<readonly string[]> {
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	try {
		const notes = await storedNotes(await harness.root(context), (error) => {
			throw new Error("a stored note does not fit", { cause: error });
		});
		return notes.map(({ text }) => text);
	} finally {
		await harness.close(context);
	}
}

/**
 * True when the storage holds the task of `answer` as running, and one task that sleeps: the generation, which waits
 * before it asks the model again.
 */
async function answerRunsDuringRetryWait(storage: Storage): Promise<boolean> {
	const running = await storage.scanTasks({ kind: "markdown-chat:answer", status: "running" }, 2, undefined, context);
	const sleeping = await storage.scanTasks({ status: "sleeping" }, 2, undefined, context);
	return running.items.length === 1 && sleeping.items.length === 1;
}

async function closed(host: Host): Promise<void> {
	await host.close();
	expect(await host.ended).toStrictEqual({ kind: "closed" });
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
		const instance = runtime.instance(harness, (await harness.root(context)).id);
		const [{ marking }, inFlight] = await Promise.all([instance.state(context), instance.inFlight(context)]);
		const onPlaces = cyclePlaces
			.filter((name) => !name.startsWith("["))
			.reduce((sum, place) => sum + tokensAt(marking, placeId(place)).length, 0);
		return onPlaces + inFlight.length;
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

	test("a view shows earlier runs' lines; the model sees none", async () => {
		writeFileSync(file, "First?\n");
		const model = fauxModel();
		const chat = `chat ${file}, state ${state}, model ${model.ref.provider}/${model.ref.modelId}`;
		const first = await viewedHostOver(await openNodeSqliteStorage(state), model);
		// As the follower of a view does: the lines from here on are written after the frame at index 2.
		first.feed.emit(framesOf(0, 2));
		await until(() => first.texts().includes("block 1 written"), "block 1");
		// A line of the command, which the host does not write itself.
		first.feed.note("closing");
		await closed(first.host);
		expect(first.texts()).toStrictEqual([chat, "block 1 written", "closing", "closed"]);
		// The Harness had begun to close when the host wrote `closed`.
		const stored = noteMessages(first.feed).slice(0, -1);
		expect(stored.map(({ note }) => note.position)).toStrictEqual([0, 3, 3]);
		appendFileSync(file, "Second?\n");
		const second = await viewedHostOver(await openNodeSqliteStorage(state), model);
		await until(() => second.texts().includes("block 2 written"), "block 2");
		await closed(second.host);
		// The positions and the times of the stored notes are those that the first run gave.
		expect(second.feed.opening().slice(0, 4)).toStrictEqual([{ type: "starting" }, ...stored]);
		expect(noteMessages(second.feed).slice(3)).toMatchObject([
			{ seq: 3, note: { position: 0, text: chat } },
			{ seq: 4, note: { position: 0, text: "block 2 written" } },
			{ seq: 5, note: { position: 0, text: "closed" } },
		]);
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(await noteTextsIn(await openNodeSqliteStorage(state))).toStrictEqual([
			chat,
			"block 1 written",
			"closing",
			chat,
			"block 2 written",
		]);
		expect(noteFailures).toStrictEqual([]);
	});

	test("the model sees no note, also one written during its answer", async () => {
		writeFileSync(file, "First?\n");
		const timers = createTimers();
		const changes: ((name: string | null) => void)[] = [];
		const watch: Watch = (_directory, onChange) => {
			changes.push(onChange);
			return () => undefined;
		};
		const storage = new DiskStorage();
		const model = fauxModel();
		const release = Promise.withResolvers<undefined>();
		model.respond(async (asked) => {
			await release.promise;
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		const options = { watch, setTimer: timers.setTimer, settleMs: 100 };
		const { host, feed, texts } = await viewedHostOver(storage, model, options);
		await until(() => model.requests().length === 1, "the request to the model");
		// No task commits while the model holds the request, and no save comes: the next commit is the note's.
		const landed = storage.landed;
		feed.note("during the answer");
		await until(() => storage.landed > landed, "the commit of the note");
		release.resolve(undefined);
		await until(() => texts().includes("block 1 written"), "block 1");
		appendFileSync(file, "Second?\n");
		changes[0]?.("chat.md");
		timers.pass(100);
		await until(() => texts().includes("block 2 written"), "block 2");
		await closed(host);
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(await noteTextsIn(storage)).toStrictEqual([
			texts()[0],
			"during the answer",
			"block 1 written",
			"block 2 written",
		]);
		expect(await askedIn(storage)).toStrictEqual(["First?", "Second?"]);
		expect(noteFailures).toStrictEqual([]);
	});

	test("a note's commit does not wake the observer of the net instance, and a commit of the net does", async () => {
		writeFileSync(file, "First?\n");
		const timers = createTimers();
		const changes: ((name: string | null) => void)[] = [];
		const watch: Watch = (_directory, onChange) => {
			changes.push(onChange);
			return () => undefined;
		};
		const storage = new DiskStorage();
		const model = fauxModel();
		const release = Promise.withResolvers<undefined>();
		model.respond(async (asked) => {
			await release.promise;
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		let wakes = 0;
		const observe: HostOptions["observe"] = ({ subscribe }) => {
			subscribe(() => {
				wakes += 1;
			});
			return Promise.resolve();
		};
		const options = { watch, setTimer: timers.setTimer, settleMs: 100, observe };
		const { feed, texts } = await viewedHostOver(storage, model, options);
		await until(() => model.requests().length === 1, "the request to the model");
		// No task commits while the model holds the request, and no save comes: the next commits are the notes'.
		const before = wakes;
		try {
			const landed = storage.landed;
			for (const text of ["one", "two", "three"]) feed.note(text);
			await until(() => storage.landed === landed + 3, "the commits of the notes");
			// The save's commit changes the instance. Durable publishes it after the notes' commits.
			changes[0]?.("chat.md");
			timers.pass(100);
			await until(() => wakes > before, "the wake of the save");
			expect(wakes - before).toBe(1);
		} finally {
			release.resolve(undefined);
		}
		await until(() => texts().includes("block 1 written"), "block 1");
		expect(wakes - before).toBeGreaterThan(1);
	});

	test("a host with no view stores no note", async () => {
		writeFileSync(file, "First?\n");
		const storage = new DiskStorage();
		const { host, logs } = await hostOver(storage, fauxModel());
		await until(() => logs.includes("block 1 written"), "block 1");
		await closed(host);
		expect(await noteTextsIn(storage)).toStrictEqual([]);
	});

	test("the close waits for the queued notes", async () => {
		const storage = new DiskStorage();
		const { host, feed, texts } = await viewedHostOver(storage, fauxModel());
		const queued = ["one", "two", "three", "four", "five"];
		for (const line of queued) feed.note(line);
		await closed(host);
		expect(await noteTextsIn(storage)).toStrictEqual([texts()[0], ...queued]);
		expect(noteFailures).toStrictEqual([]);
	});

	test("a storage that fails at the commit of a note ends the host as failed, and the note is reported as not stored", async () => {
		const storage = new DiskStorage();
		// No save comes: no watch reports, and no quiet time ends.
		const quiet = { watch: () => () => undefined, setTimer: createTimers().setTimer };
		const { host, feed, texts } = await viewedHostOver(storage, fauxModel(), quiet);
		storage.commitsLeft = 0;
		feed.note("not stored");
		const end = await host.ended;
		expect(end.kind === "failed" && isPlantedCrash(end.error)).toBe(true);
		expect(noteFailures.map(isPlantedCrash)).toStrictEqual([true]);
		// The lines of the failure are no notes of the storage: its Harness had closed.
		expect(texts().slice(-3)).toStrictEqual([
			"not stored",
			"report storage_failed: the process died",
			"failed: the process died",
		]);
		storage.commitsLeft = Number.POSITIVE_INFINITY;
		expect(await noteTextsIn(storage)).toStrictEqual([texts()[0]]);
	});

	test("a host that died during each of Durable's four requests for one answer gives a note with the reason interrupted at the fifth start", async () => {
		writeFileSync(file, "First?\n");
		const storage = new DiskStorage();
		const model = fauxModel();
		// The process dies when the model's answer arrives: the storage takes no commit from then on.
		model.respond((asked) => {
			storage.commitsLeft = 0;
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		// Durable counts each request that a death cut off as a failed attempt, and retries it three times.
		for (let death = 1; death <= 4; death += 1) {
			storage.commitsLeft = Number.POSITIVE_INFINITY;
			const { host, logs } = await hostOver(storage, model);
			const end = await host.ended;
			expect(end.kind === "failed" && isPlantedCrash(end.error)).toBe(true);
			expect(logs.at(-1)).toBe("failed: the process died");
			expect(model.requests()).toHaveLength(death);
		}
		storage.commitsLeft = Number.POSITIVE_INFINITY;
		const { host, logs } = await hostOver(storage, model);
		await until(() => logs.includes("block 1 written"), "block 1");
		await closed(host);
		const interrupted = "interrupted: The host stopped while the model was answering, on attempt 4";
		expect(logs.slice(1)).toStrictEqual([
			"report task_interrupted: The host stopped while the model was answering, on attempt 4",
			`message 1 not answered: ${interrupted}`,
			"block 1 written",
			"closed",
		]);
		expect(model.requests()).toHaveLength(4);
		const note = "The assistant did not answer this message (interrupted). Write the message again to ask again.";
		expect(readFileSync(file, "utf8")).toBe(lines("First?", "", ...block(1, note), "", ""));
		expect(await askedIn(storage)).toStrictEqual(["First?"]);
	});

	test.each([2, 3])(
		"a host that died during %i of Durable's requests for one answer gives the answer at the next start",
		async (deaths) => {
			writeFileSync(file, "First?\n");
			const storage = new DiskStorage();
			const model = fauxModel();
			// The process dies when the model's answer arrives: the storage takes no commit from then on.
			model.respond((asked) => {
				storage.commitsLeft = 0;
				return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
			});
			for (let death = 1; death <= deaths; death += 1) {
				storage.commitsLeft = Number.POSITIVE_INFINITY;
				const end = await (await hostOver(storage, model)).host.ended;
				expect(end.kind === "failed" && isPlantedCrash(end.error)).toBe(true);
			}
			model.respond((asked) => fauxAssistantMessage(answerTo(asked.at(-1) ?? "")));
			storage.commitsLeft = Number.POSITIVE_INFINITY;
			const { host, logs } = await hostOver(storage, model);
			await until(() => logs.includes("block 1 written"), "block 1");
			await closed(host);
			expect(logs.slice(1)).toStrictEqual(["block 1 written", "closed"]);
			expect(model.requests()).toStrictEqual(Array.from({ length: deaths + 1 }, () => ["First?"]));
			expect(readFileSync(file, "utf8")).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
			expect(await askedIn(storage)).toStrictEqual(["First?"]);
		},
	);

	test("five deaths in a row lose no message", async () => {
		writeFileSync(file, "First?\n");
		const storage = new DiskStorage();
		const model = fauxModel();
		// Long enough for four deaths, so each comes while the generation sleeps before it asks again.
		const modelRetryDelayMs = 1_000;
		model.respond((asked) => {
			storage.commitsLeft = 0;
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		const first = await (await hostOver(storage, model, { modelRetryDelayMs })).host.ended;
		expect(first.kind === "failed" && isPlantedCrash(first.error)).toBe(true);
		model.respond((asked) => fauxAssistantMessage(answerTo(asked.at(-1) ?? "")));
		// Durable counts a death while a task runs as one cut-off of it. Each of these comes while the task of
		// `answer` runs again and waits on the submission, and the generation sleeps: Durable's restart limit is 5.
		for (let death = 2; death <= 5; death += 1) {
			storage.commitsLeft = Number.POSITIVE_INFINITY;
			const timers = createTimers();
			const { host } = await hostOver(storage, model, {
				modelRetryDelayMs,
				setTimer: timers.setTimer,
				watch: () => () => undefined,
			});
			await until(() => answerRunsDuringRetryWait(storage), "the answer to run during the retry wait");
			// The save of the quiet time after the start is the commit that fails.
			storage.commitsLeft = 0;
			timers.pass(10);
			const end = await host.ended;
			expect(end.kind === "failed" && isPlantedCrash(end.error)).toBe(true);
		}
		expect(model.requests()).toHaveLength(1);
		storage.commitsLeft = Number.POSITIVE_INFINITY;
		const { host, logs, armed } = await hostOver(storage, model, { modelRetryDelayMs });
		await until(() => logs.includes("block 1 written"), "block 1");
		expect(readFileSync(file, "utf8")).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
		await armed();
		appendFileSync(file, "Second?\n");
		await until(() => logs.includes("block 2 written"), "block 2");
		await closed(host);
		expect(model.requests()).toStrictEqual([["First?"], ["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(await askedIn(storage)).toStrictEqual(["First?", "Second?"]);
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
				const { lastChange } = await read();
				observed.push({
					transitions: net.transitions.map(({ id }) => String(id)),
					change: lastChange?.kind,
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
				transitions: ["save", "read", "answer", "publish"],
				change: "init",
				asked: 0,
			},
		]);
		// A save and at least three pairs of reservations and completions.
		expect(wakes).toBeGreaterThanOrEqual(7);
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
		expect(await first.host.ended).toStrictEqual({ kind: "failed", error: new Error(paused) });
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
		// comes when the scheduler next selects work, and no save follows it, as no watch reports here and no time passes.
		const { host, logs } = await hostOver(new DiskStorage(), model, {
			startLimit: 1,
			watch: () => () => undefined,
			setTimer: createTimers().setTimer,
		});
		const paused =
			"the net reached the limit of 1 transition starts for one run of the host; start the host again to go on";
		expect(await host.ended).toStrictEqual({ kind: "failed", error: new Error(paused) });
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
		expect((await host.ended).kind).toBe("failed");
		expect(failures.length).toBeGreaterThan(3);
		expect(failures.map(isPlantedCrash)).toStrictEqual(failures.map(() => true));
	});

	test("a save that cannot be delivered is reported, and the host ends as failed", async () => {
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
		expect((await host.ended).kind).toBe("failed");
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
		expect(await host.ended).toStrictEqual({ kind: "failed", error: gone });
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
		expect(await host.ended).toStrictEqual({ kind: "closed" });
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

test("a save during note restoration cannot initialize the chat without its idle token", async () => {
	const timers = createTimers();
	const model = fauxModel();
	const storage = new DiskStorage();
	const scan = storage.scanEntries.bind(storage);
	storage.scanEntries = async (...args) => {
		timers.pass(10);
		await new Promise<void>((resolve) => setImmediate(resolve));
		return scan(...args);
	};
	const watch: Watch = (_dir, change) => {
		change("chat.md");
		return () => undefined;
	};
	const first = await viewedHostOver(storage, model, { watch, setTimer: timers.setTimer });
	await closed(first.host);
	expect(await cycleTokensIn(storage)).toBe(1);
	writeFileSync(file, "First?\n");
	const second = await hostOver(storage, model);
	await until(() => second.logs.includes("block 1 written"), "the first answer after reopen");
	await closed(second.host);
	expect(await cycleTokensIn(storage)).toBe(1);
	expect(model.requests()).toStrictEqual([["First?"]]);
});
