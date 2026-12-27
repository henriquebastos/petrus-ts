import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type {
	CommitResult,
	ConversationDocToken,
	DocumentId,
	Extension,
	Seq,
	SessionEnd,
	Storage,
	StorageWrite,
	Wake,
} from "@earendil-works/pi-durable";
import { createRegistry, defineDoc, Harness, MemoryStorage, SessionFailed } from "@earendil-works/pi-durable";
import type { ResourceLifecycle } from "../../../test/test-scope.ts";
import {
	createResourceLifecycle,
	currentTestScope,
	raceWithAbort,
	readRetentionEnv,
	retentionSettings,
	throwIfAborted,
} from "../../../test/test-scope.ts";
import type { Clock, NetInstance, NetInstanceSnapshot, Runtime, SourceEvent } from "../src/index.ts";
import { netInstanceRecord, parseNetInstanceRecord } from "../src/index.ts";

export { readRetentionEnv };

/** More clock moves than any test needs: a settle that needs more never ends. */
const clockMoveLimit = 1_000;

/** The context of every Durable call in the tests. */
export const context: Context = BACKGROUND_CONTEXT;

/** The error of a process that died. */
class Crashed extends Error {
	override readonly name = "Crashed";
}

/** Where a process dies, by its storage commit (counted from 0): before the commit lands, or right after. */
export type Faults = { readonly crashAtCommit?: number; readonly crashAfterCommit?: number };

/** A clock that only the test moves. A Harness and the runtimes over it share it. */
export type TestClock = Clock & { readonly moveTo: (at: number) => void };

export function createClock(start = 0): TestClock {
	let time = start;
	return {
		now: () => time,
		moveTo: (at) => {
			time = Math.max(time, at);
		},
	};
}

/** One process: its Harness, and the calls that run its tasks. */
export type Process = ResourceLifecycle & {
	readonly harness: Harness;
	/** Resumes scheduling and waits until no task can run now, without moving the clock. */
	readonly runReady: () => Promise<void>;
	/**
	 * Runs the ready tasks, moves the clock to the earliest sleep, and repeats until no task sleeps. It rejects with
	 * `Crashed` when the process dies, and with an error when the tasks still sleep after `clockMoveLimit` moves, as
	 * when a phase throws each time it runs.
	 */
	readonly settle: () => Promise<void>;
};

/** Host delivery receipt doc used in tests to model integration-scoped deduplication in the same commit as delivery. */
export const testReceiptsDoc: ConversationDocToken<{ receipts: Record<string, string> }> = defineDoc({
	kind: "test.delivery-receipts",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ receipts: {} }),
	checkpointWhen: () => false,
});

/**
 * Durable storage that survives a crash, and the clock of every process over it. Each `open` is a new process with a
 * new Harness over the same memory.
 */
export type Disk = {
	readonly clock: TestClock;
	readonly memory: MemoryStorage;
	readonly open: (faults?: Faults) => Promise<Process>;
	/** Readable revisions only. Recovery tests can inspect them after deliberate corruption. */
	readonly history: () => readonly NetInstanceSnapshot[];
	/** All committed revisions in order. Reject partial history before checking a property. */
	readonly checkedHistory: () => readonly NetInstanceSnapshot[];
	/** What the Harnesses reported: failed handler runs, faulted tasks, failed Sessions. */
	readonly reports: () => readonly unknown[];
};

const fallbackBudget = { ceiling: 0, used: 0, paused: false };

export function createDisk(
	extensions: readonly Extension[],
	clock: TestClock = createClock(),
	memory: MemoryStorage = new MemoryStorage(),
): Disk {
	const scope = currentTestScope();
	const history: NetInstanceSnapshot[] = [];
	const revisionErrors: unknown[] = [];
	const reports: unknown[] = [];
	const instances = new Set<DocumentId>();

	/** Reads back each net instance that a commit wrote, right after it lands: the history holds what storage holds. */
	async function recordInstances(writes: readonly StorageWrite[], callContext: Context): Promise<void> {
		for (const id of instanceWrites(writes, instances)) {
			const stored = await memory.document(id, "current", callContext);
			if (stored === undefined) {
				revisionErrors.push(new Error(`missing net document ${String(id)} after commit`));
				continue;
			}
			try {
				history.push(parseNetInstanceRecord(stored.value, fallbackBudget));
			} catch (error) {
				revisionErrors.push(error);
			}
		}
	}

	function checkedHistory(): readonly NetInstanceSnapshot[] {
		if (revisionErrors.length > 0) {
			throw new AggregateError(revisionErrors, "unreadable committed net revisions");
		}
		return history;
	}

	function open(faults: Faults = {}): Promise<Process> {
		const retentionMs = readRetentionEnv();
		return scope.trackOpen(async () => {
			const registry = createRegistry();
			for (const extension of extensions) {
				registry.install(extension);
			}
			const wakes = createWakes();
			const harness = await Harness.open(
				dyingStorage(memory, faults, recordInstances),
				{
					models: createModels(),
					registry,
					now: clock.now,
					onWake: wakes.changed,
					onReport: (report) => reports.push(report.error),
					...retentionSettings(retentionMs),
				},
				withAbortSignal(scope.signal, context),
			);
			const lifecycle = createResourceLifecycle(scope, () => harness.close(context));
			const died = harness.closed.then((end) => {
				throw causeOf(end);
			});
			died.catch(() => undefined);
			const runReady = (): Promise<void> =>
				scope.trackWait("runtime.runReady", async (signal) => {
					harness.resume();
					await raceWithAbort(Promise.race([wakes.inactive(harness), died]), signal);
					// Durable reports a fault once the fault's commit resolves, which can be after the wake turned inactive.
					await new Promise((resolve) => {
						setImmediate(resolve);
					});
				});
			const settle = (): Promise<void> =>
				scope.trackWait("runtime.settle", async (signal) => {
					for (let moves = 0; moves < clockMoveLimit; moves += 1) {
						throwIfAborted(signal);
						await runReady();
						const { at } = harness.wake();
						if (at === undefined) {
							return;
						}
						clock.moveTo(at);
					}
					throw new Error(`the tasks still sleep after ${String(clockMoveLimit)} clock moves`);
				});
			return { ...lifecycle, harness, runReady, settle };
		});
	}

	return { clock, memory, open, history: () => history, checkedHistory, reports: () => reports };
}

/**
 * Runs `body` in a new process and closes its Harness. `crashed` when the process died under it: its storage threw
 * `Crashed`, and every later call got `SessionFailed` with that cause. Any other error is a real failure, and it
 * rejects.
 */
export async function inProcess(
	disk: Disk,
	faults: Faults,
	body: (process: Process) => Promise<void>,
): Promise<"done" | "crashed"> {
	const scope = currentTestScope();
	const process = await disk.open(faults);
	try {
		await body(process);
		return "done";
	} catch (error: unknown) {
		if (isPlantedCrash(error)) {
			return "crashed";
		}
		scope.recordFailureWaits();
		throw error;
	} finally {
		if (scope.isTearingDown()) {
			await scope.teardownPromise();
		} else {
			await process.close();
		}
	}
}

/** Deliver once across simulated restarts. Write the receipt and source events in the same commit. */
export async function deliverOnce(
	harness: Harness,
	runtime: Runtime,
	deliveryKey: string,
	events: readonly SourceEvent[],
): Promise<NetInstance> {
	const fingerprint = JSON.stringify(events);
	const cid = (await harness.root(context)).id;
	const instance = runtime.instance(harness, cid);
	await harness.commit(async (tx) => {
		const receipts = await tx.doc(testReceiptsDoc, cid);
		const recorded = Object.hasOwn(receipts.receipts, deliveryKey) ? receipts.receipts[deliveryKey] : undefined;
		if (recorded !== undefined) {
			if (recorded !== fingerprint) {
				throw new Error(`conflicting delivery for ${deliveryKey}`);
			}
			return;
		}
		receipts.receipts[deliveryKey] = fingerprint;
		await instance.deliverInTx(tx, events);
	}, context);
	return instance;
}

/**
 * A host's run after a crash: delivers an idempotent batch of source events (deduplicated in the same commit via
 * `testReceiptsDoc`) and settles; after a crash, moves the clock by `outageMs` and retries up to four processes.
 */
export async function deliverAndSettle(
	disk: Disk,
	faults: Faults,
	runtime: Runtime,
	deliveryKey: string,
	events: readonly SourceEvent[],
	outageMs = 0,
): Promise<readonly number[]> {
	const opened: number[] = [];
	let next = faults;
	for (let processes = 0; processes < 4; processes += 1) {
		opened.push(disk.clock.now());
		const outcome = await inProcess(disk, next, async ({ harness, settle }) => {
			await deliverOnce(harness, runtime, deliveryKey, events);
			await settle();
		});
		if (outcome === "done") {
			return opened;
		}
		next = {};
		disk.clock.moveTo(disk.clock.now() + outageMs);
	}
	return opened;
}

/** A planted fault, as storage threw it or as the failed Session carries it. */
function isPlantedCrash(error: unknown): boolean {
	return error instanceof Crashed || (error instanceof SessionFailed && error.cause instanceof Crashed);
}

/** Why a Session ended while a test waited on it: a planted crash, or a real failure that the test must see. */
function causeOf(end: SessionEnd): Error {
	if (end.kind === "closed") {
		return new Error("the Harness closed while the test waited on it");
	}
	if (isPlantedCrash(end.error)) {
		return new Crashed(String(end.error));
	}
	return end.error instanceof Error ? end.error : new Error(String(end.error));
}

type Wakes = { readonly changed: (wake: Wake) => void; readonly inactive: (harness: Harness) => Promise<void> };

/** Tells when no task of a Harness can run now, from its `onWake` calls. */
function createWakes(): Wakes {
	let waiting: (() => void)[] = [];
	return {
		changed: (wake) => {
			if (!wake.active) {
				const done = waiting;
				waiting = [];
				for (const resolve of done) {
					resolve();
				}
			}
		},
		inactive: (harness) =>
			harness.wake().active
				? new Promise((resolve) => {
						waiting.push(resolve);
					})
				: Promise.resolve(),
	};
}

type Landed = (writes: readonly StorageWrite[], callContext: Context) => Promise<void>;

/** Storage over `memory` for one process. It dies at the fault's commit; its close keeps the memory for the next. */
function dyingStorage(memory: MemoryStorage, faults: Faults, landed: Landed): Storage {
	let commits = 0;
	let dead = false;
	/** One commit: the fault may kill the process before it lands or right after. */
	const commitOne = async (
		writes: readonly StorageWrite[],
		receive: (seq: Seq) => void,
		callContext: Context,
	): Promise<CommitResult> => {
		const index = commits;
		commits += 1;
		dead = dead || index === faults.crashAtCommit;
		if (dead) {
			throw new Crashed(`the process died at commit ${String(index)}`);
		}
		const result = await memory.commit(
			[writes],
			(_, seq) => {
				receive(seq);
			},
			callContext,
		);
		if (result.kind === "stored") {
			await landed(writes, callContext);
		}
		if (index === faults.crashAfterCommit) {
			dead = true;
			throw new Crashed(`the process died after commit ${String(index)}`);
		}
		return result;
	};
	// Each batch of a call is its own commit, so a fault can fall between two commits of one group commit.
	const commit: Storage["commit"] = async (batches, receive, callContext) => {
		let stored = 0;
		for (const writes of batches) {
			const result = await commitOne(
				writes,
				(seq) => {
					receive(stored, seq);
				},
				callContext,
			);
			if (result.kind === "refused") {
				return { ...result, stored };
			}
			stored += 1;
		}
		return { kind: "stored", stored };
	};
	return new Proxy(memory, {
		get: (target, property): unknown => {
			if (property === "commit") {
				return commit;
			}
			if (property === "close") {
				return () => Promise.resolve();
			}
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The ids of the net instance documents that `writes` create or change. It learns new ids into `instances`. */
function instanceWrites(writes: readonly StorageWrite[], instances: Set<DocumentId>): readonly DocumentId[] {
	return writes.flatMap((write) => {
		if (write.type === "document.create" && write.record.kind === netInstanceRecord.definition.kind) {
			instances.add(write.record.id);
			return [write.record.id];
		}
		return write.type === "document.change" && instances.has(write.id) ? [write.id] : [];
	});
}
