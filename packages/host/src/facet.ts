import type {
	Contract,
	Facet,
	HostKind,
	Implementation,
	Method,
	NullSchema,
	Principal,
	Reference,
	Schema,
	Self,
	StringSchema,
} from "@earendil-works/chord";
import { defineFacet, hostKind, method, remote, str, unknown } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { copyJson } from "@earendil-works/chord/json";
import type { Watchable } from "@earendil-works/chord/watch";
import type { ConversationId } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { artifactId } from "@petrus/drivers";
import type { LiveMessage } from "@petrus/net-view-model";
import type { Marking } from "@petrus/petri-net";
import { placeId, transitionId } from "@petrus/petri-net";
import { createProjectionRefresher } from "./projection-refresher.ts";
import type { InboxSnapshot, InstanceSummary, PetrusHost } from "./host-engine.ts";
import {
	abortRpcArgsSchema,
	checkRpcArgsSchema,
	decideRpcArgsSchema,
	deliverRpcArgsSchema,
	deployRpcArgsSchema,
	instanceIdRpcArgsSchema,
	jsonValueSchema,
	listInstancesRpcArgsSchema,
	listRevisionsRpcArgsSchema,
	playRpcArgsSchema,
	raiseStartLimitRpcArgsSchema,
	readRevisionRpcArgsSchema,
	resolveRpcArgsSchema,
	retrySchedulingRpcArgsSchema,
	rpcValidators,
	settleRpcArgsSchema,
	startRpcArgsSchema,
} from "./rpc-schemas.ts";
import { workflowVersionId } from "./seams.ts";

const validateJsonValue = compile(jsonValueSchema);

/** Chord host kind identifying a Petrus host instance by `hostId`. */
export const PetrusHostKind: HostKind<"petrus-host", { readonly hostId: StringSchema }> = hostKind("petrus-host", {
	hostId: str(),
});

type PetrusHostMethodMap = {
	readonly health: Method<NullSchema>;
	readonly check: Method<typeof checkRpcArgsSchema>;
	readonly play: Method<typeof playRpcArgsSchema>;
	readonly deploy: Method<typeof deployRpcArgsSchema>;
	readonly start: Method<typeof startRpcArgsSchema>;
	readonly deliver: Method<typeof deliverRpcArgsSchema>;
	readonly retryScheduling: Method<typeof retrySchedulingRpcArgsSchema>;
	readonly listRevisions: Method<typeof listRevisionsRpcArgsSchema>;
	readonly readRevision: Method<typeof readRevisionRpcArgsSchema>;
	readonly settle: Method<typeof settleRpcArgsSchema>;
	readonly decide: Method<typeof decideRpcArgsSchema>;
	readonly abort: Method<typeof abortRpcArgsSchema>;
	readonly resolve: Method<typeof resolveRpcArgsSchema>;
	readonly raiseStartLimit: Method<typeof raiseStartLimitRpcArgsSchema>;
	readonly archive: Method<typeof instanceIdRpcArgsSchema>;
	readonly listInstances: Method<typeof listInstancesRpcArgsSchema>;
	readonly listVersions: Method<NullSchema>;
	readonly inbox: Method<NullSchema>;
	readonly snapshot: Method<typeof instanceIdRpcArgsSchema>;
};

const hostMethods: PetrusHostMethodMap = {
	health: method(undefined, unknown()),
	check: method(checkRpcArgsSchema, unknown()),
	play: method(playRpcArgsSchema, unknown()),
	deploy: method(deployRpcArgsSchema, unknown()),
	start: method(startRpcArgsSchema, unknown()),
	deliver: method(deliverRpcArgsSchema, unknown()),
	retryScheduling: method(retrySchedulingRpcArgsSchema, unknown()),
	listRevisions: method(listRevisionsRpcArgsSchema, unknown()),
	readRevision: method(readRevisionRpcArgsSchema, unknown()),
	settle: method(settleRpcArgsSchema, unknown()),
	decide: method(decideRpcArgsSchema, unknown()),
	abort: method(abortRpcArgsSchema, unknown()),
	resolve: method(resolveRpcArgsSchema, unknown()),
	raiseStartLimit: method(raiseStartLimitRpcArgsSchema, unknown()),
	archive: method(instanceIdRpcArgsSchema, unknown()),
	listInstances: method(listInstancesRpcArgsSchema, unknown()),
	listVersions: method(undefined, unknown()),
	inbox: method(undefined, unknown()),
	snapshot: method(instanceIdRpcArgsSchema, unknown()),
};

/**
 * Chord v2 remote contract for the headless Petrus host command/query surface.
 * Exposes watchable `inboxState` and `instancesState` projections plus the canonical command/query methods
 * (`check`, `play`, `deploy`, `start`, `deliver`, `retryScheduling`, `listRevisions`, `readRevision`, `settle`, `decide`, `abort`, `resolve`, `raiseStartLimit`,
 * `archive`, `listInstances`, `listVersions`, `inbox`, `snapshot`).
 */
export const PetrusHostContract: Contract<{
	readonly kind: "remote";
	readonly name: "petrus.host";
	readonly params: { readonly hostId: StringSchema };
	readonly history: [
		{
			readonly version: "1";
			readonly members: {
				readonly state: {
					readonly inboxState: Schema;
					readonly instancesState: Schema;
				};
				readonly methods: PetrusHostMethodMap;
				// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- Chord contract shape uses Record<never, never> for empty events
				readonly events: Record<never, never>;
			};
			// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- Chord contract shape uses Record<never, never> for empty ticks
			readonly ticks: Record<never, never>;
			readonly changes: never;
		},
	];
}> = remote("petrus.host", {
	version: 1,
	params: { hostId: str() },
	hostAddress: ({ hostId }) => PetrusHostKind({ hostId }),
	state: {
		inboxState: unknown(),
		instancesState: unknown(),
	},
	methods: hostMethods,
	events: {},
});

/**
 * Chord v2 remote contract streaming on-demand `followInstance` frames for one viewed instance.
 * `latest` always maintains a complete baseline (`recording` / `starting` / `failed`) so newly attached viewers
 * initialize cleanly with `applyLive(null, value)`, while `frame` emits incremental deltas.
 */
export const PetrusLiveContract: Contract<{
	readonly kind: "remote";
	readonly name: "petrus.live";
	readonly params: { readonly hostId: StringSchema; readonly instanceId: StringSchema };
	readonly history: [
		{
			readonly version: "1";
			readonly members: {
				readonly state: { readonly latest: Schema };
				// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- Chord contract shape uses Record<never, never> for empty methods
				readonly methods: Record<never, never>;
				readonly events: { readonly frame: Schema };
			};
			// eslint-disable-next-line @typescript-eslint/no-generated-empty-object-type -- Chord contract shape uses Record<never, never> for empty ticks
			readonly ticks: Record<never, never>;
			readonly changes: never;
		},
	];
}> = remote("petrus.live", {
	version: 1,
	params: { hostId: str(), instanceId: str() },
	hostAddress: ({ hostId }) => PetrusHostKind({ hostId }),
	state: {
		latest: unknown(),
	},
	methods: {},
	events: {
		frame: unknown(),
	},
});

/** Options for creating the Chord v2 `Facet` exposing a `PetrusHost`. */
export type CreatePetrusFacetOptions = {
	readonly onRefreshError?: (error: unknown) => void;
};

/**
 * Creates a portable Chord v2 `Facet` serving `PetrusHostContract` and `PetrusLiveContract`.
 * Mount this facet directly on a Pi (`p3`) Chord host or a standalone daemon Chord host.
 */
export function createPetrusFacet<P extends Principal>(
	engine: PetrusHost,
	options: CreatePetrusFacetOptions = {},
): Facet<P> {
	return defineFacet<P>((host) => {
		host.serve(PetrusHostContract, (_params, _principal, self) => serveHostObject(engine, self, options));
		host.serve(PetrusLiveContract, (params, _principal, self) => serveLiveObject(engine, self, params.instanceId));
	});
}

/** Merges an incremental `LiveMessage` into the full baseline snapshot kept for newly connecting viewers. */
export function advanceLiveBaseline(current: LiveMessage, next: LiveMessage): LiveMessage {
	if (next.type === "frames") {
		return mergeFramesIntoBaseline(current, next);
	}
	if (next.type === "note") {
		return current;
	}
	return next;
}

function mergeFramesIntoBaseline(
	current: LiveMessage,
	delta: Extract<LiveMessage, { readonly type: "frames" }>,
): LiveMessage {
	if (current.type !== "recording") {
		return current;
	}
	const prefix = current.recording.frames.slice(0, delta.from);
	const merged = [...prefix, ...delta.frames];
	return {
		...current,
		recording: {
			...current.recording,
			frames: merged,
			committedMarking: delta.committedMarking,
			committedInFlight: delta.committedInFlight,
		},
	};
}

function serveHostObject<P extends Principal>(
	engine: PetrusHost,
	self: Self<P>,
	options: CreatePetrusFacetOptions,
): Implementation<typeof PetrusHostContract> {
	const inboxWritable = self.writable<InboxSnapshot>({
		pendingOps: [],
		faultedOps: [],
		pausedBudgets: [],
		schedulingFaults: [],
		brokenInstances: [],
	});
	const instancesWritable = self.writable<readonly InstanceSummary[]>([]);
	const refresher = createProjectionRefresher(engine, inboxWritable, instancesWritable, options.onRefreshError);
	self.open(
		async () => {
			// Subscribe BEFORE initial refresh so commits racing with startup are never lost.
			const unsubscribe = engine.watchChanges(refresher.schedule);
			await refresher.refreshNow();
			return unsubscribe;
		},
		(unsubscribe) => {
			refresher.stop();
			unsubscribe();
		},
	);
	const inboxWatchable = self.derive([inboxWritable], ([value]) => serializeJson(value));
	const instancesWatchable = self.derive([instancesWritable], ([value]) => serializeJson(value));
	return buildHostMembers(engine, inboxWatchable, instancesWatchable);
}

function serveLiveObject<P extends Principal>(
	engine: PetrusHost,
	self: Self<P>,
	rawInstanceId: string,
): Implementation<typeof PetrusLiveContract> {
	let baseline: LiveMessage = { type: "starting" };
	const latest = self.writable<LiveMessage>(baseline);
	const frameEvents = self.events<unknown>();
	const instanceId = asConversationId(rawInstanceId);
	self.open(
		() =>
			Promise.resolve(
				engine.liveFrames(instanceId, (message) => {
					baseline = advanceLiveBaseline(baseline, message);
					latest.set(baseline);
					frameEvents.emit(serializeJson(message));
				}),
			),
		(unsubscribe) => {
			unsubscribe();
		},
	);
	return {
		latest: self.derive([latest], ([value]) => serializeJson(value)),
		frame: frameEvents,
	};
}

function buildHostMembers(
	engine: PetrusHost,
	inboxWatchable: Watchable<unknown>,
	instancesWatchable: Watchable<unknown>,
): Implementation<typeof PetrusHostContract> {
	return {
		inboxState: inboxWatchable,
		instancesState: instancesWatchable,
		health: (ctx) => invokeKnownRpc(engine, "health", {}, ctx),
		check: (args, ctx) => invokeKnownRpc(engine, "check", args, ctx),
		play: (args, ctx) => invokeKnownRpc(engine, "play", args, ctx),
		deploy: (args, ctx) => invokeKnownRpc(engine, "deploy", args, ctx),
		start: (args, ctx) => invokeKnownRpc(engine, "start", args, ctx),
		deliver: (args, ctx) => invokeKnownRpc(engine, "deliver", args, ctx),
		retryScheduling: (args, ctx) => invokeKnownRpc(engine, "retryScheduling", args, ctx),
		listRevisions: (args, ctx) => invokeKnownRpc(engine, "listRevisions", args, ctx),
		readRevision: (args, ctx) => invokeKnownRpc(engine, "readRevision", args, ctx),
		settle: (args, ctx) => invokeKnownRpc(engine, "settle", args, ctx),
		decide: (args, ctx) => invokeKnownRpc(engine, "decide", args, ctx),
		abort: (args, ctx) => invokeKnownRpc(engine, "abort", args, ctx),
		resolve: (args, ctx) => invokeKnownRpc(engine, "resolve", args, ctx),
		raiseStartLimit: (args, ctx) => invokeKnownRpc(engine, "raiseStartLimit", args, ctx),
		archive: (args, ctx) => invokeKnownRpc(engine, "archive", args, ctx),
		listInstances: (args, ctx) => invokeKnownRpc(engine, "listInstances", args, ctx),
		listVersions: (ctx) => invokeKnownRpc(engine, "listVersions", {}, ctx),
		inbox: (ctx) => invokeKnownRpc(engine, "inbox", {}, ctx),
		snapshot: (args, ctx) => invokeKnownRpc(engine, "snapshot", args, ctx),
	};
}

async function invokeKnownRpc(
	engine: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue> {
	const value = await dispatchHostRpc(engine, methodName, rawArgs, context);
	if (value === undefined) {
		throw new Error(`unknown RPC method: ${methodName}`);
	}
	return value;
}

/**
 * Single canonical RPC dispatcher shared by both `PetrusHostContract` (Chord facet) and the loopback
 * HTTP/Unix-IPC `PetrusServer`, validating every argument with `pi-schema`.
 */
export async function dispatchHostRpc(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	const core = await dispatchCoreCommand(host, methodName, rawArgs, context);
	if (core !== undefined) {
		return core;
	}
	return dispatchControlAndQuery(host, methodName, rawArgs, context);
}

async function dispatchCoreCommand(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "check") {
		return serializeJson(host.check(requireValid(rpcValidators.check, rawArgs)));
	}
	if (methodName === "play") {
		return serializeJson(host.play(requireValid(rpcValidators.play, rawArgs)));
	}
	if (methodName === "deploy") {
		return serializeJson(await host.deploy(requireValid(rpcValidators.deploy, rawArgs), context));
	}
	return dispatchStartOrEnqueue(host, methodName, rawArgs, context);
}

async function dispatchStartOrEnqueue(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "start") {
		return dispatchStart(host, requireValid(rpcValidators.start, rawArgs), context);
	}
	if (methodName === "deliver") {
		return dispatchDeliver(host, rawArgs, context);
	}
	return dispatchSchedulingOrRevision(host, methodName, rawArgs, context);
}

async function dispatchDeliver(host: PetrusHost, rawArgs: unknown, context: Context): Promise<JsonValue> {
	const args = requireValid(rpcValidators.deliver, rawArgs);
	return serializeJson(
		await host.deliver(
			{
				instanceId: asConversationId(args.instanceId),
				integration: args.integration,
				deliveryKey: args.deliveryKey,
				events: args.events.map((event) => ({
					transition: transitionId(event.transition),
					...(event.binding !== undefined ? { binding: event.binding } : {}),
					...(event.result !== undefined ? { result: event.result } : {}),
				})),
				...(args.contentKey !== undefined ? { contentKey: args.contentKey } : {}),
			},
			context,
		),
	);
}

async function dispatchSchedulingOrRevision(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "retryScheduling") {
		const args = requireValid(rpcValidators.retryScheduling, rawArgs);
		return serializeJson(
			await host.retryScheduling(
				{ instanceId: asConversationId(args.instanceId), expectedTaskId: args.expectedTaskId },
				context,
			),
		);
	}
	if (methodName === "listRevisions") {
		const args = requireValid(rpcValidators.listRevisions, rawArgs);
		return serializeJson(
			await host.listRevisions(
				asConversationId(args.instanceId),
				{ afterSeq: args.afterSeq, limit: args.limit },
				context,
			),
		);
	}
	if (methodName === "readRevision") {
		const args = requireValid(rpcValidators.readRevision, rawArgs);
		return serializeJson(await host.readRevision(asConversationId(args.instanceId), args.seq, context));
	}
	return undefined;
}

async function dispatchControlAndQuery(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	const settlement = await dispatchSettlement(host, methodName, rawArgs, context);
	if (settlement !== undefined) {
		return settlement;
	}
	return dispatchQuery(host, methodName, rawArgs, context);
}

async function dispatchSettlement(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "settle") {
		return dispatchSettle(host, rawArgs, context);
	}
	if (methodName === "decide") {
		const args = requireValid(rpcValidators.decide, rawArgs);
		return serializeJson(
			await host.decide(
				{ instanceId: asConversationId(args.instanceId), operationId: args.operationId, decision: args.decision },
				context,
			),
		);
	}
	return dispatchAbortOrResolve(host, methodName, rawArgs, context);
}

async function dispatchSettle(host: PetrusHost, rawArgs: unknown, context: Context): Promise<JsonValue> {
	const args = requireValid(rpcValidators.settle, rawArgs);
	return serializeJson(
		await host.settle(
			{
				instanceId: asConversationId(args.instanceId),
				operationId: args.operationId,
				result: {
					variant: args.result.variant,
					...(args.result.value !== undefined ? { value: args.result.value } : {}),
					...(args.result.artifactId !== undefined ? { artifactId: artifactId(args.result.artifactId) } : {}),
					...(args.result.summary !== undefined ? { summary: args.result.summary } : {}),
				},
			},
			context,
		),
	);
}

async function dispatchAbortOrResolve(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "abort") {
		const args = requireValid(rpcValidators.abort, rawArgs);
		return serializeJson(
			await host.abort({ instanceId: asConversationId(args.instanceId), operationId: args.operationId }, context),
		);
	}
	if (methodName === "resolve") {
		const args = requireValid(rpcValidators.resolve, rawArgs);
		return serializeJson(
			await host.resolve(
				{ instanceId: asConversationId(args.instanceId), operationId: args.operationId, result: args.result },
				context,
			),
		);
	}
	return undefined;
}

async function dispatchQuery(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "raiseStartLimit") {
		const args = requireValid(rpcValidators.raiseStartLimit, rawArgs);
		return serializeJson(
			await host.raiseStartLimit({ instanceId: asConversationId(args.instanceId), ceiling: args.ceiling }, context),
		);
	}
	if (methodName === "archive") {
		const args = requireValid(rpcValidators.instanceId, rawArgs);
		return serializeJson(await host.archive(asConversationId(args.instanceId), context));
	}
	if (methodName === "listInstances") {
		return serializeJson(await host.listInstances(requireValid(rpcValidators.listInstances, rawArgs), context));
	}
	if (methodName === "listVersions") {
		requireValid(rpcValidators.empty, rawArgs);
		return serializeJson(await host.listVersions(context));
	}
	return dispatchInboxOrSnapshot(host, methodName, rawArgs, context);
}

async function dispatchInboxOrSnapshot(
	host: PetrusHost,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue | undefined> {
	if (methodName === "health") {
		requireValid(rpcValidators.empty, rawArgs);
		return {
			ok: true,
			liveSessions: host.liveSessionCount(),
			activeIngress: host.activeIngressCount(),
		};
	}
	if (methodName === "inbox") {
		requireValid(rpcValidators.empty, rawArgs);
		return serializeJson(await host.inbox(context));
	}
	if (methodName === "snapshot") {
		const args = requireValid(rpcValidators.instanceId, rawArgs);
		return serializeJson((await host.snapshot(asConversationId(args.instanceId), context)) ?? null);
	}
	return undefined;
}

type MatchedCall = { readonly value: unknown };

/** Dispatches a named RPC call onto a connected Chord `PetrusHostContract` proxy with schema validation. */
export async function invokePetrusChordProxy(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<JsonValue> {
	const matched = await invokeChordCategory(proxy, methodName, rawArgs, context);
	if (matched === undefined) {
		throw new Error(`unknown RPC method: ${methodName}`);
	}
	return serializeJson(matched.value);
}

async function invokeChordCategory(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	const lifecycle = await invokeChordLifecycle(proxy, methodName, rawArgs, context);
	if (lifecycle !== undefined) {
		return lifecycle;
	}
	const settlement = await invokeChordSettlement(proxy, methodName, rawArgs, context);
	if (settlement !== undefined) {
		return settlement;
	}
	return invokeChordQuery(proxy, methodName, rawArgs, context);
}

async function invokeChordLifecycle(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "check") {
		return { value: await proxy.check(requireValid(rpcValidators.check, rawArgs), context) };
	}
	if (methodName === "play") {
		return { value: await proxy.play(requireValid(rpcValidators.play, rawArgs), context) };
	}
	if (methodName === "deploy") {
		return { value: await proxy.deploy(requireValid(rpcValidators.deploy, rawArgs), context) };
	}
	return invokeChordStartOrEnqueue(proxy, methodName, rawArgs, context);
}

async function invokeChordStartOrEnqueue(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "start") {
		return { value: await proxy.start(requireValid(rpcValidators.start, rawArgs), context) };
	}
	if (methodName === "deliver") {
		return { value: await proxy.deliver(requireValid(rpcValidators.deliver, rawArgs), context) };
	}
	return invokeChordSchedulingOrRevision(proxy, methodName, rawArgs, context);
}

async function invokeChordSchedulingOrRevision(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "retryScheduling") {
		return { value: await proxy.retryScheduling(requireValid(rpcValidators.retryScheduling, rawArgs), context) };
	}
	if (methodName === "listRevisions") {
		return { value: await proxy.listRevisions(requireValid(rpcValidators.listRevisions, rawArgs), context) };
	}
	if (methodName === "readRevision") {
		return { value: await proxy.readRevision(requireValid(rpcValidators.readRevision, rawArgs), context) };
	}
	return undefined;
}

async function invokeChordSettlement(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "settle") {
		return { value: await proxy.settle(requireValid(rpcValidators.settle, rawArgs), context) };
	}
	if (methodName === "decide") {
		return { value: await proxy.decide(requireValid(rpcValidators.decide, rawArgs), context) };
	}
	if (methodName === "abort") {
		return { value: await proxy.abort(requireValid(rpcValidators.abort, rawArgs), context) };
	}
	if (methodName === "resolve") {
		return { value: await proxy.resolve(requireValid(rpcValidators.resolve, rawArgs), context) };
	}
	return undefined;
}

async function invokeChordQuery(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "health") {
		requireValid(rpcValidators.empty, rawArgs);
		return { value: await proxy.health(context) };
	}
	if (methodName === "raiseStartLimit") {
		return { value: await proxy.raiseStartLimit(requireValid(rpcValidators.raiseStartLimit, rawArgs), context) };
	}
	if (methodName === "archive") {
		return { value: await proxy.archive(requireValid(rpcValidators.instanceId, rawArgs), context) };
	}
	return invokeChordReadQuery(proxy, methodName, rawArgs, context);
}

async function invokeChordReadQuery(
	proxy: Reference<typeof PetrusHostContract>,
	methodName: string,
	rawArgs: unknown,
	context: Context,
): Promise<MatchedCall | undefined> {
	if (methodName === "listInstances") {
		return { value: await proxy.listInstances(requireValid(rpcValidators.listInstances, rawArgs), context) };
	}
	if (methodName === "listVersions") {
		requireValid(rpcValidators.empty, rawArgs);
		return { value: await proxy.listVersions(context) };
	}
	if (methodName === "inbox") {
		requireValid(rpcValidators.empty, rawArgs);
		return { value: await proxy.inbox(context) };
	}
	if (methodName === "snapshot") {
		return { value: await proxy.snapshot(requireValid(rpcValidators.instanceId, rawArgs), context) };
	}
	return undefined;
}

async function dispatchStart(
	host: PetrusHost,
	args: {
		readonly workflowId: string;
		readonly versionId?: string;
		readonly initialTokens?: Readonly<Record<string, readonly JsonValue[]>>;
		readonly requestId?: string;
		readonly metadata?: Readonly<Record<string, JsonValue>>;
	},
	context: Context,
): Promise<JsonValue> {
	return serializeJson(
		await host.start(
			{
				workflowId: args.workflowId,
				...(args.versionId !== undefined ? { versionId: workflowVersionId(args.versionId) } : {}),
				...(args.initialTokens !== undefined ? { initialTokens: toMarking(args.initialTokens) } : {}),
				...(args.requestId !== undefined ? { requestId: args.requestId } : {}),
				...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
			},
			context,
		),
	);
}

function requireValid<T>(
	validator: {
		readonly validate: (
			input: unknown,
		) =>
			| { readonly ok: true; readonly value: T }
			| { readonly ok: false; readonly errors: readonly { readonly message: string }[] };
	},
	input: unknown,
): T {
	const parsed = validator.validate(input);
	if (!parsed.ok) {
		throw new Error(`invalid arguments: ${parsed.errors.map((e) => e.message).join("; ")}`);
	}
	return parsed.value;
}

/** Converts a plain object of `place -> tokens` into a typed `Marking`. */
export function toMarking(raw: Readonly<Record<string, readonly JsonValue[]>>): Marking {
	return Object.fromEntries(Object.entries(raw).map(([place, tokens]) => [placeId(place), tokens]));
}

/** Parses a nonnegative safe integer string or number into a Pi Durable `ConversationId`. */
export function asConversationId(id: string | number): ConversationId {
	const numeric = typeof id === "number" ? id : parseConversationNumber(id);
	if (!Number.isSafeInteger(numeric) || numeric < 0) {
		throw new RangeError(`invalid conversationId: "${String(id)}"`);
	}
	// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- pi-durable brands ConversationId from integers at the host boundary
	return numeric as unknown as ConversationId;
}

function parseConversationNumber(raw: string): number {
	return /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Safely converts an arbitrary domain value to a validated detached `JsonValue`. */
export function serializeJson(value: unknown): JsonValue {
	const raw: unknown = JSON.parse(JSON.stringify(value ?? null));
	const checked = validateJsonValue.validate(raw);
	if (!checked.ok) {
		throw new TypeError(`value is not valid JSON: ${checked.errors.map((e) => e.message).join("; ")}`);
	}
	return copyJson(checked.value);
}
