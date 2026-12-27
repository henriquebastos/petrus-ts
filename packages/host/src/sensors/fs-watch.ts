import { watch } from "node:fs";
import type { Schema } from "@earendil-works/pi-schema";
import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { Token } from "@petrus/petri-net";
import { transitionId } from "@petrus/petri-net";
import type { IngressEmit, IngressEnv, IngressExtension, IngressHandle, WatchDirectory } from "../ingress.ts";
import { defineIngress } from "../ingress.ts";

/** Configuration for the built-in `fs.watch` edge ingress sensor. */
export type FsWatchSensorConfig = {
	readonly directory: string;
	readonly source: string;
	readonly variant?: string;
	readonly filename?: string;
	readonly suffix?: string;
	readonly settleMs?: number;
	readonly requestIdPrefix?: string;
	readonly emitInitial?: boolean;
	readonly tokenMode?: "event" | "unit";
};

/** Closed `pi-schema` for `fs.watch` sensor configuration. */
export const fsWatchConfigSchema: Schema<FsWatchSensorConfig> = obj({
	directory: str({ minLength: 1 }),
	source: str({ minLength: 1 }),
	variant: opt(str({ minLength: 1 })),
	filename: opt(str({ minLength: 1 })),
	suffix: opt(str({ minLength: 1 })),
	settleMs: opt(int({ minimum: 0 })),
	requestIdPrefix: opt(str({ minLength: 1 })),
	emitInitial: opt(bool()),
	tokenMode: opt(union([lit("event"), lit("unit")])),
});

const DEFAULT_SETTLE_MS = 150;
let nextWatcherActivation = 0;

/** Default OS directory watcher backed by `node:fs` `watch` with `AbortController` teardown. */
export const nodeWatchDirectory: WatchDirectory = (directory, onChange, onError) => {
	const controller = new AbortController();
	const watcher = watch(directory, { signal: controller.signal }, (_event, name) => {
		onChange(name);
	});
	watcher.on("error", (error) => {
		if (!controller.signal.aborted) {
			onError(error);
		}
	});
	return () => {
		controller.abort();
	};
};

/**
 * Generalized directory-change ingress sensor (`fs.watch`) with per-batch snapshotting,
 * quiet-time debouncing, single-flight emission, and deterministic request ids.
 */
export const fsWatchIngress: IngressExtension = defineIngress({
	kind: "fs.watch",
	configSchema: fsWatchConfigSchema,
	start: (config, emit, env) => startFsWatchSensor(config, emit, env),
});

function startFsWatchSensor(config: FsWatchSensorConfig, emit: IngressEmit, env: IngressEnv): IngressHandle {
	const state = createReporterState(config, emit, env);
	const watchDir = env.watchDirectory ?? nodeWatchDirectory;
	const stopWatch = watchDir(
		config.directory,
		(changedName) => {
			if (matchesFilter(config, changedName)) {
				state.recordChange(changedName);
			}
		},
		env.onError,
	);
	if (config.emitInitial === true && env.restoring !== true) {
		state.triggerImmediate(config.filename ?? null);
	}
	return {
		stop: async () => {
			stopWatch();
			await state.stop();
		},
	};
}

type ReporterState = {
	readonly recordChange: (name: string | null) => void;
	readonly triggerImmediate: (name: string | null) => void;
	readonly stop: () => Promise<void>;
};

function createReporterState(config: FsWatchSensorConfig, emit: IngressEmit, env: IngressEnv): ReporterState {
	nextWatcherActivation += 1;
	const activation = nextWatcherActivation;
	const settleMs = config.settleMs ?? DEFAULT_SETTLE_MS;
	const prefix = resolveFsPrefix(config, env);
	const queued: (string | null)[] = [];
	let disarm: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let stopped = false;
	let counter = 0;

	const finishEmit = (): void => {
		running = undefined;
		if (!stopped && queued.length > 0) {
			const nextFile = queued.shift() ?? null;
			dispatchFile(nextFile);
		}
	};

	const dispatchFile = (file: string | null): void => {
		if (stopped) {
			return;
		}
		if (running !== undefined) {
			queued.push(file);
			return;
		}
		counter += 1;
		const requestId = `${prefix}:${env.bootId}:${String(activation)}:${String(counter)}`;
		const token = buildFsToken(config, file, counter);
		const variant = config.variant ?? (token === null ? "done" : "ok");
		running = emit({
			requestId,
			events: [{ transition: transitionId(config.source), result: { variant, value: token } }],
		})
			.then(() => undefined, env.onError)
			.then(finishEmit);
	};

	return {
		recordChange: (name: string | null) => {
			disarm?.();
			disarm = stopped
				? undefined
				: env.setTimer(() => {
						dispatchFile(name);
					}, settleMs);
		},
		triggerImmediate: (name: string | null) => {
			dispatchFile(name);
		},
		stop: async () => {
			stopped = true;
			disarm?.();
			disarm = undefined;
			queued.length = 0;
			await running;
		},
	};
}

function resolveFsPrefix(config: FsWatchSensorConfig, env: IngressEnv): string {
	if (config.requestIdPrefix !== undefined) {
		return config.requestIdPrefix;
	}
	return env.sensorId !== undefined ? `fs:${env.sensorId}` : "fs";
}

function buildFsToken(config: FsWatchSensorConfig, file: string | null, seq: number): Token {
	if (config.tokenMode === "unit") {
		return null;
	}
	return { file: file ?? config.filename ?? "*", seq };
}

function matchesFilter(config: FsWatchSensorConfig, changedName: string | null): boolean {
	if (changedName === null) {
		return true;
	}
	const normalized = normalizeName(changedName);
	if (config.filename !== undefined && normalized !== normalizeName(config.filename)) {
		return false;
	}
	return config.suffix === undefined || normalized.endsWith(normalizeName(config.suffix));
}

function normalizeName(name: string): string {
	return name.normalize("NFC").toLowerCase();
}
