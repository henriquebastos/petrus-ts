import { basename, dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Conversation, Report, SessionEnd, Storage } from "@earendil-works/pi-durable";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { ViewNote } from "@petrus/net-view-model";
import type { Net } from "@petrus/petri-net";
import { definitionOrder } from "@petrus/petri-net";
import type { RevisionStore, MaterializedRevision } from "@petrus/host";
import { commitScopedDelivery, hostIntegrationScope } from "@petrus/host";
import type { Clock, NetInstance, NetInstanceSnapshot } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import type { Watch } from "./directory-watch.ts";
import { createIfMissing, diskFile } from "./disk-file.ts";
import { durableAssistant } from "./durable-assistant.ts";
import { messageOf } from "./error-message.ts";
import type { Notices } from "./net.ts";
import { initialMarking, markdownChatPlaces, markdownChatExecutions, oneSave } from "./net.ts";
import { createNoteWriter, storedNotes } from "./note-entries.ts";
import type { SetTimer } from "./save-reporter.ts";
import { createSaveReporter, saveRequestId } from "./save-reporter.ts";

/**
 * What the host gives its observer of the running net instance, to show it: the command passes it to the live
 * view. It changes nothing.
 */
export type Observation = {
	/** The authored net, including the save source. */
	readonly net: Net;
	/** The committed state of the instance. */
	readonly read: () => Promise<NetInstanceSnapshot>;
	readonly readSince?: (afterSeq: number | undefined) => Promise<readonly MaterializedRevision[]>;
	/**
	 * Calls `wake` when the net document changes. Durable makes the call inside the commit, where `wake` must
	 * neither block nor read. The function it returns ends this.
	 */
	readonly subscribe: (wake: () => void) => () => void;
};

/**
 * What a host with a view is given for its notes. The view makes a note of each line that the host and its command
 * write; the host keeps the notes in its conversation, so that the view of a later run shows the lines of this one.
 */
export type HostNotes = {
	/**
	 * Gets the notes that the runs before this one stored, once, when the Harness is open, and `store`. It calls
	 * `store` with each note of this run in the order of the lines, first with those made before this call. `store`
	 * returns at once: the note is written after the notes before it.
	 */
	readonly restore: (stored: readonly ViewNote[], store: (note: ViewNote) => void) => void;
	/**
	 * Gets the error of a note that could not be stored, and of a stored entry that holds no note. It must write no
	 * line of the host, because a line is a note.
	 */
	readonly failed: (error: unknown) => void;
};

/** What a host is opened with: the chat file, the storage, the model, and the seams of time, timers and the watch. */
export type HostOptions = {
	/** The Markdown file of the chat. */
	readonly file: string;
	/**
	 * Durable's storage of this chat: the net instance and the transcript. One process at a time may hold it. The
	 * host closes it at its end, also when its start fails.
	 */
	readonly storage: Storage;
	readonly revisionStore?: RevisionStore;
	/** Where the storage keeps the state, for the first line of the log. */
	readonly state: string;
	readonly models: Models;
	/** The model of the assistant. It is set at each run of the host, so a new run can change it. */
	readonly model: { readonly provider: string; readonly modelId: string };
	/** The quiet time after a change of the file before the host delivers a save. */
	readonly settleMs: number;
	/** How long the task of a transition waits before it runs work again that threw. */
	readonly retryDelayMs: number;
	/**
	 * Durable's wait before its first retry of a failed model request; each next retry waits twice as long. A request
	 * that was in flight when the host died counts as a failed attempt. When Durable's last retry fails the message is
	 * unanswered: with the reason `interrupted` when the host died during it, `model_error` when the model failed.
	 */
	readonly modelRetryDelayMs: number;
	/**
	 * How many starts of transitions this run of the host may make. A turn takes five: `read`, `answer`, `publish`,
	 * the `read` of the save that `publish` puts, and the `read` of the save that the watch reports when the block
	 * is written. A save with no message takes one. It bounds a cycle that nobody watches. A new run of the host
	 * grants the number again.
	 */
	readonly startLimit: number;
	/** Names this run of the host: the request ids of its saves and its runtime differ from those of every other run. */
	readonly bootId: string;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly watch: Watch;
	/** Gets each line of what the host does. */
	readonly log: (line: string) => void;
	/**
	 * Gets the observation of the net instance once, when the instance has its first token and before any task
	 * runs. `undefined` for a host with no observer.
	 */
	readonly observe: ((observation: Observation) => Promise<void>) | undefined;
	/**
	 * Keeps the lines of the host as notes over its runs: one entry of the conversation for each line, and a read
	 * of the whole conversation at each start. `undefined` for a host with no view: it has no notes, and reads and
	 * stores none.
	 */
	readonly notes: HostNotes | undefined;
};

/**
 * A running host. `ended` settles when the Harness has closed, and says how the host ended: `closed` after
 * `close`; `failed`, with the error, when the Harness failed, or when the host closed itself: its watch broke, or
 * its net may start nothing more.
 */
export type Host = { readonly close: () => Promise<void>; readonly ended: Promise<SessionEnd> };

const context: Context = BACKGROUND_CONTEXT;

type Log = {
	readonly line: (text: string) => void;
	/**
	 * A line about a failure. Work that fails the same way at each run reports the same text, and a line equal
	 * to the one just before it is not logged again. After another line it is.
	 */
	readonly report: (about: string, error: unknown) => void;
};

function createLog(log: (line: string) => void): Log {
	let last = "";
	const line = (text: string): void => {
		last = text;
		log(text);
	};
	return {
		line,
		report: (about, error) => {
			const text = `report ${about}: ${messageOf(error)}`;
			if (text !== last) {
				line(text);
			}
		},
	};
}

/**
 * The form of a name in which two names are equal when a file system that ignores case and Unicode form takes
 * them for one file. Such a system opens the file under the name the person typed, and its watch reports the name
 * it stored. On a system that keeps them apart, a change of a file whose name differs only so reads the chat file
 * once more, and nothing else.
 */
function comparableName(name: string): string {
	return name.normalize("NFC").toLowerCase();
}

/**
 * How far a host is towards its end. `closing` is a close that somebody asked for. `failing` is the close that the
 * host starts itself, with the error that it ends as failed for.
 */
type Ending =
	| { readonly kind: "open" }
	| { readonly kind: "closing" }
	| { readonly kind: "failing"; readonly error: unknown };

/** What `openHarness` gives: the Harness, its root conversation, and the net instance in that conversation. */
type OpenHarness = {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly instance: NetInstance;
	readonly net: Net;
};

/** The Harness of this run of the host, with the runtime of the net over the file and the conversation's assistant. */
async function openHarness(options: HostOptions, log: Log): Promise<OpenHarness> {
	const conversation = Promise.withResolvers<Conversation>();
	const notices: Notices = {
		published: (n) => {
			log.line(`block ${String(n)} written`);
		},
		unanswered: ({ n, reason, detail }) => {
			log.line(`message ${String(n)} not answered: ${[reason, detail].filter(Boolean).join(": ")}`);
		},
	};
	const runtime = createRuntime({
		name: "markdown-chat",
		// The runtime stamps the instance that it stores with this nonce and a counter, and trusts its cache in
		// memory only for a stamp that it wrote. With another nonce in each process, as the runtime's spec asks,
		// a stamp of the process before is never taken for one of this process.
		nonce: options.bootId,
		net: markdownChatPlaces,
		policy: definitionOrder,
		clock: options.clock,
		executions: markdownChatExecutions(
			diskFile(options.file),
			durableAssistant(conversation.promise),
			notices,
			options.retryDelayMs,
		),
		startLimit: options.startLimit,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	const onReport = (report: Report): void => {
		log.report(report.kind, report.error);
	};
	const harness = await Harness.open(
		options.storage,
		{
			models: options.models,
			registry,
			now: options.clock.now,
			onReport,
			settings: { retry: { baseDelayMs: options.modelRetryDelayMs } },
		},
		context,
	);
	try {
		const root = await harness.root(context);
		await root.configure({ model: options.model }, context);
		conversation.resolve(root);
		return { harness, root, instance: runtime.instance(harness, root.id), net: runtime.net };
	} catch (error) {
		await harness.close(context);
		throw error;
	}
}

/** The notes of this run of the host on their way into its conversation. */
type KeptNotes = {
	/** Reads the notes that earlier runs stored, gives them to the view, and stores what the view gives from then on. */
	readonly restore: () => Promise<void>;
	/** Settles when the notes that are queued now are stored. */
	readonly written: () => Promise<void>;
};

/**
 * Keeps the notes of a host with a view in its root conversation. A note's commit never runs inside the call that
 * made the note (see `NoteWriter.write`), so a line may be written from anywhere, also from a listener of the
 * Harness's commits. A line that the host writes after its Harness began to close, as `closed`, is not stored: the
 * Session takes no commit then.
 */
function keepNotes(harness: Harness, root: Conversation, notes: HostNotes | undefined): KeptNotes {
	if (notes === undefined) {
		return { restore: () => Promise.resolve(), written: () => Promise.resolve() };
	}
	const writer = createNoteWriter(root, notes.failed);
	harness.subscribeClose(writer.stop);
	return {
		restore: async () => {
			notes.restore(await storedNotes(root, notes.failed), writer.write);
		},
		written: writer.written,
	};
}

/**
 * Lets this run of the host make `startLimit` starts of transitions. The runtime keeps the ceiling and the count
 * of an instance over all runs of the host, so the ceiling goes up to the count plus the limit.
 */
async function grantStarts(instance: NetInstance, startLimit: number): Promise<void> {
	const { ceiling, used } = await instance.budget(context);
	if (ceiling < used + startLimit) {
		await instance.raiseStartLimit(used + startLimit, context);
	}
}

/**
 * What the watch of the directory calls at each change. It passes on a change that has the name of the file, or no
 * name.
 */
function onChangeOf(file: string, fileChanged: () => void): (changed: string | null) => void {
	const name = comparableName(basename(file));
	return (changed) => {
		// With no name the change can be the file's, and a save too many only reads the file once more.
		if (changed === null || comparableName(changed) === name) {
			fileChanged();
		}
	};
}

/** The parts of a host that its start sequence works with. */
type StartParts = {
	readonly harness: Harness;
	readonly instance: NetInstance;
	readonly net: Net;
	/** See `KeptNotes.restore`. */
	readonly restoreNotes: () => Promise<void>;
	readonly startWatch: () => void;
	/** Looks whether a commit paused the instance, and fails the host then. */
	readonly lookAfterCommit: () => void;
	/** Delivers one save, and fails the host when the instance is paused after it. */
	readonly deliverSave: (requestId: string) => Promise<void>;
	/** Tells the save reporter that the file may have changed. */
	readonly fileChanged: () => void;
};

/**
 * Initialize and grant credit before arming the watcher. Otherwise the first save could initialize an empty marking.
 */
async function start(options: HostOptions, parts: StartParts): Promise<void> {
	const { harness, instance, net, restoreNotes, lookAfterCommit, deliverSave, fileChanged } = parts;
	// First, so that the lines of this start are stored in their order, after those of the runs before.
	await restoreNotes();
	await instance.initialize(initialMarking, context);
	const revisions = options.revisionStore;
	await options.observe?.({
		net,
		read: () => instance.state(context),
		...(revisions === undefined
			? {}
			: {
					readSince: async (afterSeq: number | undefined) =>
						revisions.readRevisionsSince(
							instance.conversationId,
							afterSeq,
							100,
							await instance.budget(context),
							context,
						),
				}),
		subscribe: (wake) => {
			// The instance is a Durable document, so a commit that changes no document, as the commit of a note or of
			// a task alone, leaves it as it is.
			const observation = harness.observeCommits({
				advance: ({ changes }) => {
					if (
						changes.some(
							(change) =>
								change.type === "document" &&
								change.kind === "change" &&
								change.record.kind === "petrus.net-instance",
						)
					)
						wake();
				},
				end: () => undefined,
			});
			return () => {
				observation.detach();
			};
		},
	});
	await grantStarts(instance, options.startLimit);
	// Not before the grant: until then the instance may still be paused by the run before this one.
	harness.observeCommits({ advance: lookAfterCommit, end: () => undefined });
	parts.startWatch();
	await deliverSave(saveRequestId(options.bootId, 0));
	harness.resume();
	// The system arms its watch a moment after it starts, and reports no change before that. So the start of the
	// host counts as a change: a save made in that moment is read one quiet time later.
	fileChanged();
}

/**
 * Starts the host of one chat file. It creates a missing file, opens the Harness, gives the net its first token
 * (initialization adds it only once), and delivers one save, so every run of the host reads
 * the file. Then each change of the file, after the quiet time, is one more save.
 */
export async function openHost(options: HostOptions): Promise<Host> {
	const log = createLog(options.log);
	const { provider, modelId } = options.model;
	log.line(`chat ${options.file}, state ${options.state}, model ${provider}/${modelId}`);
	// The command has created the file before it opened the state. A host that is opened without the command, as
	// in the tests, has not; a file that is there stays as it is. No Harness holds the storage yet, so a failure
	// here closes it.
	try {
		await createIfMissing(options.file);
	} catch (error) {
		await options.storage.close(context);
		throw error;
	}
	const { harness, root, instance, net } = await openHarness(options, log);
	const notes = keepNotes(harness, root, options.notes);
	// A close waits for the notes that are queued when it comes: the last lines before it are stored.
	const closeHarness = async (): Promise<void> => {
		await notes.written();
		await harness.close(context);
	};
	let endWatch = (): void => undefined;
	// Ends the watch and the save reporter, which is made below: no change of the file is a save after this.
	// Both stay ended, so the close and a Harness that failed share it.
	const stopReporting = async (): Promise<void> => {
		endWatch();
		await reporter.stop();
	};
	let ending: Ending = { kind: "open" };
	const close = async (): Promise<void> => {
		if (ending.kind === "open") {
			ending = { kind: "closing" };
		}
		await stopReporting();
		await closeHarness();
	};
	const ended = harness.closed.then(async (end): Promise<SessionEnd> => {
		await stopReporting();
		const how: SessionEnd =
			end.kind === "closed" && ending.kind === "failing" ? { kind: "failed", error: ending.error } : end;
		log.line(how.kind === "closed" ? "closed" : `failed: ${messageOf(how.error)}`);
		return how;
	});
	// A host whose watch broke would live on and see no save, and one whose net may start nothing more would see
	// the saves and answer none. So it closes, and ends as failed: a process that stops is noticed, and the next
	// run of the host reads the file. A close that already runs keeps its own end.
	const fail = (about: string, error: unknown): void => {
		log.report(about, error);
		if (ending.kind === "open") {
			ending = { kind: "failing", error };
			close().catch((failure: unknown) => {
				log.report("close", failure);
			});
		}
	};
	// The runtime pauses an instance that has made all the starts of this run of the host: it takes the saves and
	// starts nothing for them. The host asks after each save that it delivers, and after each commit (below).
	const failWhenPaused = async (): Promise<void> => {
		if ((await instance.budget(context)).paused) {
			const reached = `the net reached the limit of ${String(options.startLimit)} transition starts for one run of the host`;
			fail("start limit", new Error(`${reached}; start the host again to go on`));
		}
	};
	const deliverSave = async (requestId: string): Promise<void> => {
		await commitScopedDelivery(
			harness,
			instance.conversationId,
			instance,
			{ integration: hostIntegrationScope("file"), deliveryKey: requestId, events: [oneSave] },
			context,
		);
		await failWhenPaused();
	};
	// The scheduler can pause the instance after a completion: the end of `read` puts a message that
	// `answer` may not start, and then no save follows. Durable makes this call inside the commit, where the host
	// must not read, so the look at the budget runs in a later microtask. It says nothing while the host closes,
	// and nothing of a read that fails: a storage or a Harness that fails ends the host by itself.
	const lookAfterCommit = (): void => {
		void Promise.resolve()
			.then(() => (ending.kind === "open" ? failWhenPaused() : undefined))
			.catch(() => undefined);
	};
	const reporter = createSaveReporter({
		bootId: options.bootId,
		settleMs: options.settleMs,
		setTimer: options.setTimer,
		deliver: deliverSave,
		deliveryFailed: (error) => {
			log.report("save", error);
		},
	});
	const { fileChanged } = reporter;
	const startWatch = (): void => {
		endWatch = options.watch(dirname(options.file), onChangeOf(options.file, fileChanged), (error) => {
			fail("watch", error);
		});
	};
	try {
		const { restore: restoreNotes } = notes;
		await start(options, {
			harness,
			instance,
			net,
			startWatch,
			restoreNotes,
			lookAfterCommit,
			deliverSave,
			fileChanged,
		});
	} catch (error) {
		await closeHarness();
		await ended;
		throw error;
	}
	return { close, ended };
}
