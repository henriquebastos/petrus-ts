/** Calls `callback` once after `delayMs`, unless the function it returns is called first. */
export type SetTimer = (callback: () => void, delayMs: number) => () => void;

/** What a save reporter is made with: the quiet time, the timer, and where a save goes. */
export type SaveReporterOptions = {
	/** Names this run of the host, so the request ids of two runs never meet. */
	readonly bootId: string;
	/** The quiet time: how long after the last change the file counts as saved. */
	readonly settleMs: number;
	readonly setTimer: SetTimer;
	/** Delivers one "the file was saved" under the request id. */
	readonly deliver: (requestId: string) => Promise<unknown>;
	/** Gets the error of a delivery that failed. */
	readonly deliveryFailed: (error: unknown) => void;
};

/** Takes the changes of the file, and can be stopped. `createSaveReporter` says what it does with them. */
export type SaveReporter = {
	/** The file may have changed. */
	readonly fileChanged: () => void;
	/** Ends the quiet time that runs, with no save, and waits for the current delivery. Later changes do nothing. */
	readonly stop: () => Promise<void>;
};

/**
 * The request id of a save of one run of the host. The reporter counts its saves from 1, so 0 is free for the
 * save that the host itself delivers when it starts.
 */
export function saveRequestId(bootId: string, counter: number): string {
	return `save:${bootId}:${String(counter)}`;
}

/**
 * Turns the changes of a file into saves. An editor writes a file in several steps, and a person saves often, so
 * each change starts the quiet time again, and its end delivers one save, under `saveRequestId`. A quiet time
 * that ends while a delivery runs gives another save right after it: the first one may have been read before the
 * last change.
 */
export function createSaveReporter(options: SaveReporterOptions): SaveReporter {
	let disarm: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let waiting = false;
	let stopped = false;
	let counter = 0;
	const deliveryEnded = (): void => {
		running = undefined;
		if (waiting) {
			waiting = false;
			deliverOneSave();
		}
	};
	/** What the end of a quiet time does: one save now, or one right after the current delivery. */
	const deliverOneSave = (): void => {
		if (stopped) {
			return;
		}
		if (running !== undefined) {
			waiting = true;
			return;
		}
		counter += 1;
		running = options
			.deliver(saveRequestId(options.bootId, counter))
			.then(() => undefined, options.deliveryFailed)
			.then(deliveryEnded);
	};
	return {
		fileChanged: () => {
			disarm?.();
			disarm = stopped ? undefined : options.setTimer(deliverOneSave, options.settleMs);
		},
		stop: async () => {
			stopped = true;
			disarm?.();
			await running;
		},
	};
}
