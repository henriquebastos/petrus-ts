import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";
import type { Clock, SourceEvent } from "@petrus/runtime";
import type { ScopedDeliveryResult } from "./delivery.ts";
import type { SetTimer } from "./seams.ts";

/** One external delivery emitted by an ingress sensor into a target workflow instance. */
export type IngressEvent = {
	readonly requestId: string;
	readonly events: readonly SourceEvent[];
	readonly contentKey?: JsonValue | undefined;
	readonly cursor?:
		| { readonly key: string; readonly value: JsonValue; readonly clearPendingMatching?: JsonValue | undefined }
		| undefined;
	readonly metadata?: Readonly<Record<string, JsonValue>> | undefined;
};

/** Delivers one atomic scoped ingress event (receipt, cursor, metadata, source effects, and selection request). */
export type IngressEmit = (event: IngressEvent) => Promise<ScopedDeliveryResult>;

/**
 * Running edge ingress sensor that can be stopped cleanly on host shutdown.
 * Note: `start()` MUST NOT `await emit(...)` because emissions during activation are buffered until initialization
 * commits; use `onActivated()` for post-activation initial delivery or emit without awaiting inside `start()`.
 */
export type IngressHandle = {
	readonly stop: () => Promise<void>;
	/** Optional post-activation hook invoked immediately after startup initialization commits and buffered gates open. */
	readonly onActivated?: (() => void | Promise<void>) | undefined;
};

/** Seam watching a filesystem directory for entry changes. */
export type WatchDirectory = (
	directory: string,
	onChange: (name: string | null) => void,
	onError: (error: unknown) => void,
) => () => void;

/** Result returned by an injected local command runner (used by `git.local`). */
export type CommandRunResult = {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
};

/** Seam executing a local command outside transactions (used by `git.local`). */
export type CommandRunner = (
	command: string,
	args: readonly string[],
	options: { readonly cwd?: string; readonly signal?: AbortSignal },
) => Promise<CommandRunResult>;

/** Inbound loopback HTTP webhook request delivered to a `webhook.http` route handler. */
export type WebhookRequest = {
	readonly method: string;
	readonly path: string;
	readonly headers: Readonly<Record<string, string | undefined>>;
	readonly rawBody: Buffer;
};

/** HTTP response returned by a `webhook.http` route handler. */
export type WebhookResponse = {
	readonly status: number;
	readonly body: Readonly<Record<string, JsonValue>>;
};

/** Async handler invoked when a matching loopback webhook request arrives. */
export type WebhookRouteHandler = (request: WebhookRequest) => Promise<WebhookResponse>;

/** Registers a webhook path on the loopback HTTP server; returns an unregister callback. */
export type RegisterWebhookRoute = (path: string, handler: WebhookRouteHandler) => () => void;

/** Mutable loopback router holding active `webhook.http` sensor routes. */
export type WebhookRouter = {
	readonly register: RegisterWebhookRoute;
	readonly dispatch: (request: WebhookRequest) => Promise<WebhookResponse | undefined>;
	readonly paths: () => readonly string[];
};

/** Environment seams provided to an `IngressExtension` when it starts. */
export type IngressEnv = {
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly bootId: string;
	/** Optional manifest sensor identifier scoped to the instance (used to disambiguate default request ids). */
	readonly sensorId?: string;
	readonly watchDirectory?: WatchDirectory;
	readonly runCommand?: CommandRunner;
	readonly registerWebhook?: RegisterWebhookRoute;
	/** Reads a durable sensor cursor value persisted for this instance and sensor key. */
	readonly readCursor?: (key: string) => Promise<JsonValue | undefined>;
	/** Persists a durable sensor cursor value for this instance and sensor key. */
	readonly writeCursor?: (key: string, value: JsonValue) => Promise<void>;
	/** True when re-activating sensors after a failed archive; sensors must not emit a fresh initial event. */
	readonly restoring?: boolean | undefined;
	readonly onError: (error: unknown) => void;
};

/** Typed author-facing definition passed to `defineIngress`. */
export type IngressDefinition<TConfig> = {
	readonly kind: string;
	readonly configSchema: Schema<TConfig>;
	readonly start: (config: TConfig, emit: IngressEmit, env: IngressEnv) => Promise<IngressHandle> | IngressHandle;
};

/** Self-validating extensible edge ingress sensor contract. */
export type IngressExtension = {
	readonly kind: string;
	readonly configSchema: Schema;
	/** Validates `rawConfig` against `configSchema`, throwing a descriptive error if invalid. */
	readonly validateConfig: (rawConfig: unknown) => void;
	readonly start: (config: unknown, emit: IngressEmit, env: IngressEnv) => Promise<IngressHandle> | IngressHandle;
};

/** Immutable registry of edge ingress sensors keyed by `kind`. */
export type IngressRegistry = {
	readonly get: (kind: string) => IngressExtension | undefined;
	readonly list: () => readonly IngressExtension[];
	readonly register: (sensor: IngressExtension) => IngressRegistry;
};

/** Compiles `configSchema` once and builds a self-validating `IngressExtension`. */
export function defineIngress<TConfig>(definition: IngressDefinition<TConfig>): IngressExtension {
	if (definition.kind.trim() === "") {
		throw new Error("ingress kind must be non-empty");
	}
	const compiled = compile(definition.configSchema);
	const parseConfig = (rawConfig: unknown): TConfig => {
		const parsed = compiled.validate(rawConfig);
		if (!parsed.ok) {
			throw new Error(
				`invalid config for ingress "${definition.kind}": ${parsed.errors.map((e) => e.message).join("; ")}`,
			);
		}
		return parsed.value;
	};
	return {
		kind: definition.kind,
		configSchema: definition.configSchema,
		validateConfig: (rawConfig) => {
			parseConfig(rawConfig);
		},
		start: (rawConfig, emit, env) => definition.start(parseConfig(rawConfig), emit, env),
	};
}

/** Creates an immutable `IngressRegistry` from an optional initial list of sensors. */
export function createIngressRegistry(initial: readonly IngressExtension[] = []): IngressRegistry {
	const map = new Map<string, IngressExtension>();
	for (const sensor of initial) {
		if (map.has(sensor.kind)) {
			throw new Error(`duplicate ingress sensor kind: ${sensor.kind}`);
		}
		map.set(sensor.kind, sensor);
	}
	return wrapRegistry(map);
}

function wrapRegistry(map: ReadonlyMap<string, IngressExtension>): IngressRegistry {
	return {
		get: (kind) => map.get(kind),
		list: () => [...map.values()],
		register: (sensor) => {
			if (map.has(sensor.kind)) {
				throw new Error(`duplicate ingress sensor kind: ${sensor.kind}`);
			}
			const next = new Map(map);
			next.set(sensor.kind, sensor);
			return wrapRegistry(next);
		},
	};
}

/** Creates an in-memory loopback `WebhookRouter` shared by `webhook.http` sensors and the HTTP server. */
export function createWebhookRouter(): WebhookRouter {
	const routes = new Map<string, WebhookRouteHandler>();
	return {
		register: (rawPath, handler) => {
			const path = normalizeWebhookPath(rawPath);
			if (routes.has(path)) {
				throw new Error(`webhook route already registered: ${path}`);
			}
			routes.set(path, handler);
			return () => {
				if (routes.get(path) === handler) {
					routes.delete(path);
				}
			};
		},
		dispatch: async (request) => {
			const handler = routes.get(normalizeWebhookPath(request.path));
			return handler === undefined ? undefined : handler(request);
		},
		paths: () => [...routes.keys()].sort(),
	};
}

/** Normalizes a webhook route path (leading slash, stripping trailing slash except root `/`). */
export function normalizeWebhookPath(path: string): string {
	const prefixed = path.startsWith("/") ? path : `/${path}`;
	return prefixed.length > 1 && prefixed.endsWith("/") ? prefixed.slice(0, -1) : prefixed;
}
