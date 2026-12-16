import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { Clock, NetInstance } from "@petrus/runtime";
import { SensorCursorsDoc } from "./catalog.ts";
import type {
	CommandRunner,
	IngressEmit,
	IngressEnv,
	IngressHandle,
	IngressRegistry,
	WatchDirectory,
	WebhookRouter,
} from "./ingress.ts";
import type { DeclarativeIngressBinding } from "./manifest.ts";
import type { SetTimer } from "./seams.ts";

/** Options for constructing the host's per-instance ingress sensor lifecycle manager. */
export type InstanceIngressManagerOptions = {
	readonly harness: Harness;
	readonly registry: IngressRegistry;
	readonly webhooks: WebhookRouter;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly bootId: string;
	readonly watchDirectory?: WatchDirectory;
	readonly runCommand?: CommandRunner;
	readonly onError: (error: unknown) => void;
};

/** Tracks running manifest-declared ingress sensors per active workflow instance. */
export type InstanceIngressManager = {
	/** Starts all declared ingress sensors for `instanceId`; rolls back any started handle if one fails. */
	readonly startForInstance: (
		instanceId: ConversationId,
		bindings: readonly DeclarativeIngressBinding[] | undefined,
		instance: NetInstance,
	) => Promise<void>;
	/** Stops all running ingress sensors belonging to `instanceId`. */
	readonly stopForInstance: (instanceId: ConversationId) => Promise<void>;
	/** Stops all running ingress sensors across every instance on host shutdown. */
	readonly stopAll: () => Promise<void>;
	/** Returns the total number of currently running ingress sensor handles. */
	readonly activeCount: () => number;
};

/** Creates a lifecycle manager activating manifest ingress sensors on start/rehydration and stopping on archive/close. */
export function createInstanceIngressManager(options: InstanceIngressManagerOptions): InstanceIngressManager {
	const handlesByInstance = new Map<string, IngressHandle[]>();
	let stopped = false;

	return {
		startForInstance: async (instanceId, bindings, instance) => {
			if (stopped || bindings === undefined || bindings.length === 0) {
				return;
			}
			const key = String(instanceId);
			if (handlesByInstance.has(key)) {
				return;
			}
			const started = await startBindingsList(options, instanceId, bindings, instance);
			handlesByInstance.set(key, started);
		},
		stopForInstance: async (instanceId) => {
			const key = String(instanceId);
			const list = handlesByInstance.get(key);
			handlesByInstance.delete(key);
			if (list !== undefined) {
				await stopHandles(list);
			}
		},
		stopAll: async () => {
			stopped = true;
			const all = [...handlesByInstance.values()].flat();
			handlesByInstance.clear();
			await stopHandles(all);
		},
		activeCount: () => {
			let count = 0;
			for (const list of handlesByInstance.values()) {
				count += list.length;
			}
			return count;
		},
	};
}

type BufferedEmission = {
	readonly event: Parameters<IngressEmit>[0];
	readonly resolve: (value: Awaited<ReturnType<IngressEmit>>) => void;
	readonly reject: (error: unknown) => void;
};

type GatedEmitter = {
	readonly emit: IngressEmit;
	readonly flush: () => void;
	readonly abort: (reason: unknown) => void;
};

function createGatedEmitter(instance: NetInstance): GatedEmitter {
	let state: "buffering" | "open" | "aborted" = "buffering";
	const buffered: BufferedEmission[] = [];

	const forward = (event: Parameters<IngressEmit>[0]): ReturnType<IngressEmit> =>
		instance.enqueue(event, BACKGROUND_CONTEXT);

	return {
		emit: (event) => {
			if (state === "open") {
				return forward(event);
			}
			if (state === "aborted") {
				return Promise.reject(new Error("ingress activation aborted"));
			}
			return new Promise((resolveEmit, rejectEmit) => {
				buffered.push({ event, resolve: resolveEmit, reject: rejectEmit });
			});
		},
		flush: () => {
			state = "open";
			const pending = buffered.splice(0, buffered.length);
			for (const item of pending) {
				forward(item.event).then(item.resolve, item.reject);
			}
		},
		abort: (reason) => {
			state = "aborted";
			const pending = buffered.splice(0, buffered.length);
			for (const item of pending) {
				item.reject(reason);
			}
		},
	};
}

async function startBindingsList(
	options: InstanceIngressManagerOptions,
	instanceId: ConversationId,
	bindings: readonly DeclarativeIngressBinding[],
	instance: NetInstance,
): Promise<IngressHandle[]> {
	const started: IngressHandle[] = [];
	const gate = createGatedEmitter(instance);
	try {
		for (const binding of bindings) {
			const env = buildInstanceIngressEnv(options, instanceId, binding.id);
			started.push(await startOneBinding(options.registry, binding, gate.emit, env));
		}
		gate.flush();
		return started;
	} catch (error) {
		gate.abort(error);
		await stopHandles(started);
		throw error;
	}
}

async function startOneBinding(
	registry: IngressRegistry,
	binding: DeclarativeIngressBinding,
	emit: IngressEmit,
	env: IngressEnv,
): Promise<IngressHandle> {
	const sensor = registry.get(binding.kind);
	if (sensor === undefined) {
		throw new Error(`unknown ingress sensor kind: ${binding.kind}`);
	}
	const config = { ...binding.config, place: binding.place };
	return sensor.start(config, emit, env);
}

function buildInstanceIngressEnv(
	options: InstanceIngressManagerOptions,
	instanceId: ConversationId,
	sensorId: string,
): IngressEnv {
	return {
		clock: options.clock,
		setTimer: options.setTimer,
		bootId: options.bootId,
		sensorId,
		registerWebhook: options.webhooks.register,
		readCursor: (key) => readDurableCursor(options.harness, instanceId, key, BACKGROUND_CONTEXT),
		writeCursor: (key, value) => writeDurableCursor(options.harness, instanceId, key, value, BACKGROUND_CONTEXT),
		onError: options.onError,
		...(options.watchDirectory !== undefined ? { watchDirectory: options.watchDirectory } : {}),
		...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
	};
}

async function readDurableCursor(
	harness: Harness,
	instanceId: ConversationId,
	key: string,
	context: Context,
): Promise<JsonValue | undefined> {
	const doc = await harness.snapshot(SensorCursorsDoc, instanceId, context);
	return doc !== undefined && Object.hasOwn(doc.cursors, key) ? doc.cursors[key] : undefined;
}

async function writeDurableCursor(
	harness: Harness,
	instanceId: ConversationId,
	key: string,
	value: JsonValue,
	context: Context,
): Promise<void> {
	await harness.commit(async (tx) => {
		const draft = await tx.doc(SensorCursorsDoc, instanceId);
		draft.cursors[key] = copyJson(value);
	}, context);
}

async function stopHandles(handles: readonly IngressHandle[]): Promise<void> {
	for (const handle of handles) {
		await handle.stop();
	}
}
