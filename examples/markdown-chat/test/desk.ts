import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { CommitPublication, Conversation, SessionEnd, Storage } from "@earendil-works/pi-durable";
import { createRegistry, Harness, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import { definitionOrder } from "@petrus/petri-net";
import type { NetInstance } from "@petrus/runtime";
import { openHostStorage, deliverScopedInTx, hostIntegrationScope } from "@petrus/host";
import { createRuntime, parseNetInstanceRecord } from "@petrus/runtime";
import { durableAssistant } from "../src/durable-assistant.ts";
import type { ChatFile, Unanswered } from "../src/net.ts";
import {
	answer,
	idle,
	initialMarking,
	markdownChatPlaces,
	markdownChatExecutions,
	messages,
	publish,
	read,
	replies,
	oneSave,
} from "../src/net.ts";
import type { FauxModel } from "./faux-model.ts";
import { textOf } from "./faux-model.ts";

/** The context of every Durable call in the tests. */
export const context: Context = BACKGROUND_CONTEXT;

/** The cycle states: `idle`, the places between handlers, and the in-flight handler activations `[read]`, `[answer]`, `[publish]`. */
export const cyclePlaces: readonly string[] = [
	idle.id,
	`[${read.id}]`,
	messages.id,
	`[${answer.id}]`,
	replies.id,
	`[${publish.id}]`,
];

/** The user's messages in the transcript that the storage holds, oldest first. No host may be open over it. */
export async function askedIn(storage: Storage): Promise<readonly string[]> {
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	try {
		const view = await (await harness.root(context)).context(context);
		return view.messages.flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
	} finally {
		await harness.close(context);
	}
}

export async function askedInFile(sqlitePath: string): Promise<readonly string[]> {
	const opened = await openHostStorage({ sqlitePath }, context);
	try {
		return await askedIn(opened.storage);
	} finally {
		await opened.close(context);
	}
}

/** The error of a process that died. */
class Crashed extends Error {
	override readonly name = "Crashed";
}

/**
 * The error of a storage that got more commits than any test needs: the cycle of the net does not end, for example
 * because one message is answered again and again. Such a run never waits on a timer, so Vitest's timeout cannot
 * stop it; the budget and `flushLimit` make it fail at once.
 */
class Runaway extends Error {
	override readonly name = "Runaway";
}

/** The longest run of the tests makes about 70 commits on one desk; a turn of the chat makes 11 to 13. */
const commitBudget = 200;

/** One process of the host: a new Harness, the net instance in its root conversation, and the handlers over the file. */
export type Process = {
	readonly instance: NetInstance;
	readonly conversation: Conversation;
	/** Initializes the cycle with one token, as the host does at each start. */
	readonly start: () => Promise<void>;
	/** Delivers a save under the file integration and the given key. */
	readonly saved: (name: string) => Promise<void>;
	/** The transitions that fired in the net instance, in revision order. A handler's end is `<transition>:<variant>`. */
	readonly fired: () => Promise<readonly string[]>;
	/** Runs the tasks until no task is left. It rejects with `Crashed` when the process died. */
	readonly settle: () => Promise<void>;
	readonly close: () => Promise<void>;
};

/** The number of tokens on each place that holds one, by the id of the place. */
export type PlaceCounts = Readonly<Record<string, number>>;

/** Durable storage in memory that outlives a process, the marking of each commit that landed, and what was reported. */
export type Desk = {
	/** A new process. It dies at its storage commit `crashAt` (counted from 0): that commit and every later one fail. */
	readonly open: (file: ChatFile<number>, model: FauxModel, crashAt?: number) => Promise<Process>;
	/** The marking of the net instance after each of its commits that landed, as the number of tokens on each place. */
	readonly history: () => readonly PlaceCounts[];
	/** The storage commits that landed, over all processes. */
	readonly commits: () => number;
	/** The errors that the Harnesses reported, such as the throw of a transition's work. */
	readonly reports: () => readonly unknown[];
	/** The messages that the handlers gave to the host as not answered. */
	readonly unanswered: () => readonly Unanswered[];
	/** The numbers of the blocks that the handlers said they wrote. */
	readonly published: () => readonly number[];
	/** The time of the desk's clock. It starts at 0 and moves only to the end of a sleep that a task waits on. */
	readonly now: () => number;
};

/** `retryDelayMs` is how long the task of a transition sleeps before it runs work again that threw. */
export function createDesk(retryDelayMs = 0): Desk {
	const storage = new DiskStorage();
	const reports: unknown[] = [];
	const unanswered: Unanswered[] = [];
	const published: number[] = [];
	const history: PlaceCounts[] = [];
	const fired: string[] = [];
	let time = 0;
	let opens = 0;
	const clock = { now: () => time };
	return {
		open: async (file, model, crashAt = Number.POSITIVE_INFINITY) => {
			const bound = Promise.withResolvers<Conversation>();
			opens += 1;
			const runtime = createRuntime({
				name: "markdown-chat",
				// Each process has its own runtime object.
				nonce: `desk ${String(opens)}`,
				net: markdownChatPlaces,
				policy: definitionOrder,
				clock,
				executions: markdownChatExecutions(
					file,
					durableAssistant(bound.promise),
					{
						published: (n) => published.push(n),
						unanswered: (message) => unanswered.push(message),
					},
					retryDelayMs,
				),
				// More starts than the storage takes commits, so the commit budget stops a cycle first.
				startLimit: commitBudget,
			});
			const registry = createRegistry();
			registry.install(runtime.extension);
			storage.commitsLeft = crashAt;
			const harness = await Harness.open(
				storage,
				{
					models: model.models,
					registry,
					now: clock.now,
					// The desk wakes every sleep itself (see `settled`), so the Harness arms no timer of its own.
					onWake: () => undefined,
					onReport: (report) => reports.push(report.error),
				},
				context,
			);
			harness.observeCommits({
				advance: (publication) => history.push(...markingsIn(publication, fired)),
				end: () => undefined,
			});
			const conversation = await harness
				.root(context, { agent: { model: model.ref } })
				.catch(async (error: unknown) => {
					await harness.close(context);
					throw error;
				});
			bound.resolve(conversation);
			const instance = runtime.instance(harness, conversation.id);
			return {
				instance,
				conversation,
				fired: () => Promise.resolve([...fired]),
				start: async () => {
					await instance.initialize(initialMarking, context);
				},
				saved: async (name) => {
					await harness.commit(
						(tx) =>
							deliverScopedInTx(tx, instance.conversationId, instance, {
								integration: hostIntegrationScope("file"),
								deliveryKey: name,
								events: [oneSave],
							}),
						context,
					);
				},
				settle: () =>
					settled(harness, (at) => {
						time = Math.max(time, at);
					}),
				close: () => harness.close(context),
			};
		},
		history: () => history,
		commits: () => storage.landed,
		reports: () => reports,
		unanswered: () => unanswered,
		published: () => published,
		now: clock.now,
	};
}

/** True for the error of a process that the desk killed, as the storage threw it or as a later call carries it. */
export function isPlantedCrash(error: unknown): boolean {
	return error instanceof Crashed || (error instanceof SessionFailed && error.cause instanceof Crashed);
}

/** The kind of the Durable document that holds a net instance, so the history can tell it from Durable's own. */
const netInstanceKind = "petrus.net-instance";

function markingsIn(publication: CommitPublication, fired: string[]): readonly PlaceCounts[] {
	return publication.changes.flatMap((change) =>
		change.type === "document" && change.kind === "change" && change.record.kind === netInstanceKind
			? [placeCounts(change.value, fired)]
			: [],
	);
}

function placeCounts(stored: unknown, fired: string[]): PlaceCounts {
	const state = parseNetInstanceRecord(stored, { ceiling: 0, used: 0, paused: false });
	const counts: Record<string, number> = Object.fromEntries(
		Object.entries(state.marking).map(([place, tokens]) => [place, tokens.length]),
	);
	for (const op of Object.values(state.activeFirings)) {
		const key = `[${op.transition}]`;
		counts[key] = (counts[key] ?? 0) + 1;
	}
	recordFirings(state, fired);
	return counts;
}
function recordFirings(state: ReturnType<typeof parseNetInstanceRecord>, fired: string[]): void {
	const change = state.lastChange;
	if (change?.kind === "reserve")
		fired.push(
			...Object.values(state.activeFirings)
				.filter((op) => change.started.includes(op.id))
				.map((op) => op.transition),
		);
	if (change?.kind === "complete") fired.push(...change.completed.map((op) => op.transition + ":" + op.variant));
}

/**
 * Runs the tasks until no task is left. A task that sleeps, as a generation does before it asks the model again, has
 * a handler waiting on it, so the clock moves to the end of each sleep at once. It rejects with `Crashed` when the
 * process dies first.
 */
async function settled(harness: Harness, moveClockTo: (at: number) => void): Promise<void> {
	let ended = false;
	const died = harness.closed.then((end) => {
		throw endError(end);
	});
	died.catch(() => undefined);
	const quiet = async (): Promise<void> => {
		for (let flushes = 0; !ended && !rested(harness, moveClockTo); flushes += 1) {
			if (flushes === flushLimit) {
				throw new Runaway(
					`the tasks did not come to rest in ${String(flushLimit)} flushes: a handler waits for ever`,
				);
			}
			await flush();
		}
	};
	try {
		harness.resume();
		await Promise.race([quiet(), died]);
	} finally {
		ended = true;
	}
}

/** The longest settle of the tests takes 3 flushes. Past this limit a task is running that never ends. */
const flushLimit = 100;

/** Why a Session that ended while a test waited on it makes the wait fail. */
function endError(end: SessionEnd): Error {
	const error = end.kind === "failed" ? end.error : undefined;
	if (isPlantedCrash(error)) {
		return new Crashed("the process died");
	}
	const runaway = error instanceof SessionFailed ? error.cause : error;
	return runaway instanceof Runaway
		? runaway
		: new Error("the Session ended while the test waited on it", { cause: end });
}

/** True when no task can run and none sleeps. It ends the earliest sleep, when there is one, by moving the clock. */
function rested(harness: Harness, moveClockTo: (at: number) => void): boolean {
	const { active, at } = harness.wake();
	if (at !== undefined) {
		moveClockTo(at);
		harness.resume();
		return false;
	}
	return !active;
}

/**
 * Lets the Harness finish its commits and start the next work. No test arms a timer, so this runs microtask turns.
 * A handler's result, its commit and the start of the next handler's task take about 130 turns.
 */
async function flush(): Promise<void> {
	for (let turn = 0; turn < 1_000; turn += 1) {
		await Promise.resolve();
	}
}

/**
 * Memory storage that outlives each process over it: its close keeps the memory for the next one. A process lets
 * `commitsLeft` commits land, and every later commit fails as a crash.
 */
export class DiskStorage extends MemoryStorage {
	commitsLeft = Number.POSITIVE_INFINITY;
	landed = 0;

	override async commit(...call: Parameters<MemoryStorage["commit"]>): ReturnType<MemoryStorage["commit"]> {
		if (this.commitsLeft <= 0) {
			throw new Crashed("the process died");
		}
		if (this.landed >= commitBudget) {
			throw new Runaway(
				`the storage got more than ${String(commitBudget)} commits: the cycle of the net does not end`,
			);
		}
		this.commitsLeft -= 1;
		this.landed += 1;
		return super.commit(...call);
	}

	override close(): Promise<void> {
		return Promise.resolve();
	}
}
