/** Calls `callback` once after `delayMs`, unless the function it returns is called first. */
export type SetTimer = (callback: () => void, delayMs: number) => () => void;

/** What a save reporter is made with: the quiet time, the timer, and where a save goes. */
export type SaveReporterOptions = {
	/** Names this run of the host, so the request ids of two runs never meet. */
	readonly bootId: string;
	/** The quiet time: how long after the last change the file counts as saved. */
	readonly settleMs: number;
	readonly setTimer: SetTimer;
	/** Enqueues one "the file was saved" under the request id. */
	readonly enqueue: (requestId: string) => Promise<unknown>;
	/** Gets the error of an enqueue that failed. */
	readonly enqueueFailed: (error: unknown) => void;
};

/** Takes the changes of the file, and can be stopped. `createSaveReporter` says what it does with them. */
export type SaveReporter = {
	/** The file may have changed. */
	readonly fileChanged: () => void;
	/** Ends the quiet time that runs, with no save, and waits for the enqueue that runs. Later changes do nothing. */
	readonly stop: () => Promise<void>;
};

/**
 * The request id of a save of one run of the host. The reporter counts its saves from 1, so 0 is free for the
 * save that the host itself enqueues when it starts.
 */
export function saveRequestId(bootId: string, counter: number): string {
	return `save:${bootId}:${String(counter)}`;
}

/**
 * Turns the changes of a file into saves. An editor writes a file in several steps, and a person saves often, so
 * each change starts the quiet time again, and its end enqueues one save, under `saveRequestId`. A quiet time
 * that ends while an enqueue runs gives another save right after it: the first one may have been read before the
 * last change.
 */
export function createSaveReporter(options: SaveReporterOptions): SaveReporter {
	let disarm: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let waiting = false;
	let stopped = false;
	let counter = 0;
	const enqueueEnded = (): void => {
		running = undefined;
		if (waiting) {
			waiting = false;
			enqueueOneSave();
		}
	};
	/** What the end of a quiet time does: one save now, or one right after the enqueue that runs. */
	const enqueueOneSave = (): void => {
		if (stopped) {
			return;
		}
		if (running !== undefined) {
			waiting = true;
			return;
		}
		counter += 1;
		running = options
			.enqueue(saveRequestId(options.bootId, counter))
			.then(() => undefined, options.enqueueFailed)
			.then(enqueueEnded);
	};
	return {
		fileChanged: () => {
			disarm?.();
			disarm = stopped ? undefined : options.setTimer(enqueueOneSave, options.settleMs);
		},
		stop: async () => {
			stopped = true;
			disarm?.();
			await running;
		},
	};
}
