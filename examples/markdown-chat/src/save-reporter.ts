/** Calls `callback` once after `delayMs`, unless the function it returns is called first. */
export type SetTimer = (callback: () => void, delayMs: number) => () => void;

export type SaveReporterOptions = {
	/** Names this start of the host, so the request ids of two starts never meet. */
	readonly bootId: string;
	/** The quiet time: how long after the last notice the file counts as saved. */
	readonly settleMs: number;
	readonly setTimer: SetTimer;
	/** Enqueues one "the file was saved" under the request id. */
	readonly enqueue: (requestId: string) => Promise<unknown>;
	/** Gets the error of an enqueue that failed. */
	readonly report: (error: unknown) => void;
};

export type SaveReporter = {
	/** The file may have changed. */
	readonly notice: () => void;
	/** Ends the quiet time that runs, with no save, and waits for the enqueue that runs. Later notices do nothing. */
	readonly stop: () => Promise<void>;
};

/**
 * Turns the change notices of a file into saves. An editor writes a file in several steps, and a person saves
 * often, so each notice starts the quiet time again, and its end enqueues one save, under
 * `save:<boot id>:<counter>`. A quiet time that ends while an enqueue runs gives another save right after it: the
 * first one may have been read before the last change.
 */
export function createSaveReporter(options: SaveReporterOptions): SaveReporter {
	let disarm: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let waiting = false;
	let stopped = false;
	let counter = 0;
	const ended = (): void => {
		running = undefined;
		if (waiting) {
			waiting = false;
			save();
		}
	};
	const save = (): void => {
		if (stopped) {
			return;
		}
		if (running !== undefined) {
			waiting = true;
			return;
		}
		counter += 1;
		running = options
			.enqueue(`save:${options.bootId}:${String(counter)}`)
			.then(() => undefined, options.report)
			.then(ended);
	};
	return {
		notice: () => {
			disarm?.();
			disarm = stopped ? undefined : options.setTimer(save, options.settleMs);
		},
		stop: async () => {
			stopped = true;
			disarm?.();
			await running;
		},
	};
}
