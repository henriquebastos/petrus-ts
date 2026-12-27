import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { PetrusHost, UiAsset } from "@petrus/host";
import {
	asConversationId,
	dispatchHostRpc,
	followInbox,
	rpcValidators,
	serializeJson,
	WorkflowCatalogDoc,
} from "@petrus/host";
import { frameFromSnapshot } from "@petrus/runtime-replay";
import type { LiveMessage } from "@petrus/net-view-model";
import { messageOf } from "./secrets.ts";
import type { StopHookAlert } from "./stop-hook.ts";

/** The settings of the Control Panel's HTTP server. */
export type ControlPanelServerOptions = {
	readonly host: PetrusHost;
	/** Loopback port; `0` picks a free one. In Antigravity it is `ANTIGRAVITY_SIDECAR_WEB_PORT`. */
	readonly port: number;
	/** The sidecar UI token; when set, every non-GET request must carry it in `x-sidecar-token` or `?token=`. */
	readonly token: string | undefined;
	/** The built UI, keyed by URL path (`loadUiAssets`). */
	readonly assets: ReadonlyMap<string, UiAsset>;
	/** Antigravity's sidecar preload, served at `/preload.js`; it defines `window.sidecar`. */
	readonly preloadJs: string | undefined;
	/** The Stop-hook alerts to show in the inbox. */
	readonly alerts: () => Promise<readonly StopHookAlert[]>;
	/** When true, only requests whose `Host` header names this loopback port are served (standalone use). */
	readonly checkHost: boolean;
	readonly onError?: (error: unknown) => void;
};

/** A running Control Panel server. */
export type ControlPanelServer = {
	readonly port: number;
	readonly url: string;
	readonly close: () => Promise<void>;
};

/** The host methods that the Control Panel may call: deliveries, decisions, repairs and revision reads, never deploys. */
export const CONTROL_PANEL_METHODS: readonly string[] = [
	"decide",
	"abort",
	"resolve",
	"raiseStartLimit",
	"archive",
	"retryScheduling",
	"listRevisions",
	"readRevision",
	"readFrame",
	"deliver",
];

const MAX_BODY_BYTES = 1024 * 1024;

const missingUi = `<!doctype html><html><head><meta charset="utf-8"><title>Petrus</title></head><body>
<h1>Petrus Control Panel is not built</h1><p>Run <code>pnpm --filter @petrus/antigravity build:ui</code>.</p></body></html>`;
const missingUiAsset: UiAsset = { type: "text/html; charset=utf-8", body: Buffer.from(missingUi, "utf8") };

type ServerState = {
	inboxVersion: number;
};

/**
 * Serves the Control Panel on `127.0.0.1`: the built UI, Antigravity's preload, JSON reads of the inbox, the
 * instances (with their metadata, such as the `.pnet` path) and the alerts, server-sent events and cursor-based
 * poll endpoints for the inbox and each instance's live frames, and `POST api/rpc/<method>` for
 * `CONTROL_PANEL_METHODS`. GET requests need no token, as with Antigravity's own sidecar SDK; every other request
 * needs the sidecar token when one is set.
 */
export async function openControlPanelServer(options: ControlPanelServerOptions): Promise<ControlPanelServer> {
	const streams = new Set<() => void>();
	const state: ServerState = { inboxVersion: 0 };
	const unwatchChanges = options.host.watchChanges(() => {
		state.inboxVersion += 1;
	});
	const server = createServer((req, res) => {
		void route(options, streams, state, req, res).catch((error: unknown) => {
			options.onError?.(error);
			if (!res.headersSent) {
				writeJson(res, 500, { ok: false, error: messageOf(error) }, options);
			}
		});
	});
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(options.port, "127.0.0.1", () => {
				resolveListen();
			});
		});
	} catch (error) {
		unwatchChanges();
		throw error;
	}
	const address = server.address();
	const port = typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : options.port;
	return {
		port,
		url: `http://127.0.0.1:${String(port)}/`,
		close: async () => {
			unwatchChanges();
			for (const end of [...streams]) {
				end();
			}
			await new Promise<void>((resolveClose) => {
				server.close(() => {
					resolveClose();
				});
			});
		},
	};
}

function allowedHost(options: ControlPanelServerOptions, req: IncomingMessage): boolean {
	const port = req.socket.localPort ?? options.port;
	const names = [`127.0.0.1:${String(port)}`, `localhost:${String(port)}`, `[::1]:${String(port)}`];
	return !options.checkHost || names.includes(req.headers.host ?? "");
}

async function route(
	options: ControlPanelServerOptions,
	streams: Set<() => void>,
	state: ServerState,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	if (!allowedHost(options, req)) {
		writeJson(res, 403, { ok: false, error: "forbidden host header" }, options);
		return;
	}
	await routeMethod(options, streams, state, req, url, res);
}

async function routeMethod(
	options: ControlPanelServerOptions,
	streams: Set<() => void>,
	state: ServerState,
	req: IncomingMessage,
	url: URL,
	res: ServerResponse,
): Promise<void> {
	if (req.method === "OPTIONS") {
		writePreflight(res, options);
		return;
	}
	if (req.method === "HEAD") {
		serveHead(options, url.pathname, res);
		return;
	}
	if (req.method === "GET") {
		await routeGet(options, streams, state, url, res);
		return;
	}
	await routeAuthenticatedPost(options, req, url, res);
}

async function routeAuthenticatedPost(
	options: ControlPanelServerOptions,
	req: IncomingMessage,
	url: URL,
	res: ServerResponse,
): Promise<void> {
	if (!hasToken(options.token, req, url)) {
		writeJson(res, 401, { ok: false, error: "unauthorized" }, options);
		return;
	}
	await routePost(options, url.pathname, req, res);
}

function hasToken(token: string | undefined, req: IncomingMessage, url: URL): boolean {
	if (token === undefined) {
		return true;
	}
	const header = req.headers["x-sidecar-token"];
	const given = typeof header === "string" ? header : (url.searchParams.get("token") ?? "");
	const expected = Buffer.from(token, "utf8");
	const actual = Buffer.from(given, "utf8");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function routeGet(
	options: ControlPanelServerOptions,
	streams: Set<() => void>,
	state: ServerState,
	url: URL,
	res: ServerResponse,
): Promise<void> {
	const path = url.pathname;
	if (path === "/health") {
		writeJson(res, 200, { ok: true }, options);
		return;
	}
	if (path.startsWith("/api/events/")) {
		streamEvents(options, streams, path.slice("/api/events/".length), res);
		return;
	}
	if (path.startsWith("/api/")) {
		writeJson(res, 200, { ok: true, value: await readApi(options, state, url) }, options);
		return;
	}
	serveAsset(options, path, res);
}

function serveHead(options: ControlPanelServerOptions, path: string, res: ServerResponse): void {
	if (path === "/health") {
		writeHeadOnly(res, 200, "application/json; charset=utf-8", options);
		return;
	}
	const asset = assetFor(options, path);
	if (asset !== undefined) {
		writeHeadOnly(res, 200, asset.type, options);
		return;
	}
	writeHeadOnly(res, 404, "application/json; charset=utf-8", options);
}

async function readApi(options: ControlPanelServerOptions, state: ServerState, url: URL): Promise<JsonValue> {
	const path = url.pathname.slice("/api/".length);
	if (path === "inbox") {
		return serializeJson(await options.host.inbox());
	}
	if (path === "instances") {
		return instancesWithMetadata(options.host);
	}
	if (path === "alerts") {
		return serializeJson(await options.alerts());
	}
	return readDynamicApi(options.host, state, path, url.searchParams);
}

async function readDynamicApi(
	host: PetrusHost,
	state: ServerState,
	path: string,
	query: URLSearchParams,
): Promise<JsonValue> {
	if (path === "poll/inbox") {
		return pollInbox(host, state.inboxVersion, query);
	}
	if (path.startsWith("poll/live/")) {
		return pollLive(host, path.slice("poll/".length), query);
	}
	return instanceSnapshot(host, path);
}

async function pollInbox(host: PetrusHost, version: number, query: URLSearchParams): Promise<JsonValue> {
	if (query.get("since") === String(version)) {
		return { version, changed: false };
	}
	return { version, changed: true, inbox: serializeJson(await host.inbox()) };
}

function pollLive(host: PetrusHost, topic: string, query: URLSearchParams): JsonValue {
	const liveId = liveInstanceId(topic);
	if (liveId === undefined) {
		throw new Error(`unknown path: /api/poll/${topic}`);
	}
	let snapshot: LiveMessage | undefined;
	const unsubscribe = host.liveFrames(liveId, (message) => {
		snapshot = message;
	});
	unsubscribe();
	return serializeJson(liveDelta(snapshot, query));
}

function parseCursor(raw: string | null): number | undefined {
	if (raw === null || !/^\d+$/u.test(raw)) {
		return undefined;
	}
	return Number(raw);
}

function matchesCursor(instance: string, total: number, query: URLSearchParams): number | undefined {
	if (query.get("instance") !== instance) {
		return undefined;
	}
	const from = parseCursor(query.get("from"));
	return from !== undefined && from <= total ? from : undefined;
}

function liveDelta(snapshot: LiveMessage | undefined, query: URLSearchParams): LiveMessage | null {
	if (snapshot === undefined) {
		return null;
	}
	if (snapshot.type !== "recording") {
		return snapshot;
	}
	return recordingDelta(snapshot, query);
}

/** The live window can move without changing length. A count alone cannot identify its last frame. */
function cursorMatchesRevision(
	snapshot: Extract<LiveMessage, { type: "recording" }>,
	from: number,
	query: URLSearchParams,
): boolean {
	const seq = snapshot.recording.frames[from - 1]?.seq;
	return seq !== undefined && parseCursor(query.get("seq")) === seq;
}

function recordingDelta(
	snapshot: Extract<LiveMessage, { readonly type: "recording" }>,
	query: URLSearchParams,
): LiveMessage | null {
	const total = snapshot.recording.frames.length;
	const from = matchesCursor(snapshot.instance, total, query);
	if (from === undefined || !cursorMatchesRevision(snapshot, from, query)) {
		return snapshot;
	}
	if (from === total) {
		return null;
	}
	return {
		type: "frames",
		from,
		frames: snapshot.recording.frames.slice(from),
		committedMarking: snapshot.recording.committedMarking,
		committedInFlight: snapshot.recording.committedInFlight,
	};
}

async function instanceSnapshot(host: PetrusHost, path: string): Promise<JsonValue> {
	const match = /^instances\/(\d+)$/.exec(path);
	if (match === null) {
		throw new Error(`unknown path: /api/${path}`);
	}
	return serializeJson((await host.snapshot(asConversationId(match[1] ?? ""))) ?? null);
}

async function instancesWithMetadata(host: PetrusHost): Promise<JsonValue> {
	const summaries = await host.listInstances();
	const catalog = await host.harness.snapshot(WorkflowCatalogDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
	return serializeJson(
		summaries.map((summary) => ({
			...summary,
			metadata: catalog?.instances[String(summary.instanceId)]?.metadata ?? {},
		})),
	);
}

async function routePost(
	options: ControlPanelServerOptions,
	path: string,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const method = path.startsWith("/api/rpc/") ? path.slice("/api/rpc/".length) : "";
	if (!CONTROL_PANEL_METHODS.includes(method)) {
		writeJson(res, 404, { ok: false, error: "not found" }, options);
		return;
	}
	try {
		const args: unknown = JSON.parse(await readBody(req));
		const value = await callPanelMethod(options.host, method, args);
		writeJson(res, 200, { ok: true, value: value ?? null }, options);
	} catch (error) {
		writeJson(res, 400, { ok: false, error: messageOf(error) }, options);
	}
}

function callPanelMethod(host: PetrusHost, method: string, args: unknown): Promise<JsonValue | undefined> {
	return method === "readFrame" ? readFrame(host, args) : dispatchHostRpc(host, method, args, BACKGROUND_CONTEXT);
}

async function readFrame(host: PetrusHost, args: unknown): Promise<JsonValue> {
	const checked = rpcValidators.readRevision.validate(args);
	if (!checked.ok) throw new Error("invalid revision request");
	const { instanceId, seq } = checked.value;
	const revision = await host.readRevision(asConversationId(instanceId), seq, BACKGROUND_CONTEXT);
	return serializeJson(frameFromSnapshot(revision.snapshot, revision.seq));
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		size += buffer.length;
		if (size > MAX_BODY_BYTES) {
			throw new Error("request body too large");
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function streamEvents(
	options: ControlPanelServerOptions,
	streams: Set<() => void>,
	topic: string,
	res: ServerResponse,
): void {
	const liveId = liveInstanceId(topic);
	if (topic !== "inbox" && liveId === undefined) {
		writeJson(res, 404, { ok: false, error: "not found" }, options);
		return;
	}
	res.writeHead(200, {
		...corsHeaders(options),
		"content-type": "text/event-stream",
		"cache-control": "no-store",
		connection: "keep-alive",
	});
	const send = (value: unknown): void => {
		if (!res.writableEnded) {
			res.write(`data: ${JSON.stringify(value)}\n\n`);
		}
	};
	const unsubscribe =
		liveId === undefined
			? followInbox(options.host, send)
			: options.host.liveFrames(liveId, (message) => {
					send(message);
				});
	const end = (): void => {
		streams.delete(end);
		unsubscribe();
		res.end();
	};
	streams.add(end);
	res.once("close", end);
	res.once("error", end);
}

function liveInstanceId(topic: string): ReturnType<typeof asConversationId> | undefined {
	const match = /^live\/(\d+)$/.exec(topic);
	if (match === null) {
		return undefined;
	}
	try {
		return asConversationId(match[1] ?? "");
	} catch {
		return undefined;
	}
}

function serveAsset(options: ControlPanelServerOptions, path: string, res: ServerResponse): void {
	const asset = assetFor(options, path);
	if (asset !== undefined) {
		writeBody(res, 200, asset.type, asset.body, options);
		return;
	}
	writeJson(res, 404, { ok: false, error: "not found" }, options);
}

/** The asset of a path: the preload, a built file, or the hint page at `/` when the UI is not built. */
function assetFor(options: ControlPanelServerOptions, path: string): UiAsset | undefined {
	if (path === "/preload.js") {
		return { type: "text/javascript; charset=utf-8", body: Buffer.from(options.preloadJs ?? "", "utf8") };
	}
	return indexPaths.has(path) ? indexAsset(options.assets) : options.assets.get(path);
}

const indexPaths = new Set(["/", "/index.html"]);

function indexAsset(assets: ReadonlyMap<string, UiAsset>): UiAsset {
	return assets.get("/index.html") ?? missingUiAsset;
}

function corsHeaders(options: ControlPanelServerOptions): Readonly<Record<string, string>> {
	if (options.token === undefined) {
		return {};
	}
	return {
		"access-control-allow-origin": "*",
		"access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
		"access-control-allow-headers": "content-type, x-sidecar-token",
	};
}

function writePreflight(res: ServerResponse, options: ControlPanelServerOptions): void {
	res.writeHead(204, { ...corsHeaders(options), "access-control-max-age": "600" });
	res.end();
}

function writeHeadOnly(res: ServerResponse, status: number, type: string, options: ControlPanelServerOptions): void {
	res.writeHead(status, {
		...corsHeaders(options),
		"content-type": type,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	res.end();
}

function writeJson(res: ServerResponse, status: number, body: unknown, options: ControlPanelServerOptions): void {
	writeBody(res, status, "application/json; charset=utf-8", Buffer.from(JSON.stringify(body), "utf8"), options);
}

function writeBody(
	res: ServerResponse,
	status: number,
	type: string,
	body: Buffer,
	options: ControlPanelServerOptions,
): void {
	res.writeHead(status, {
		...corsHeaders(options),
		"content-type": type,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	res.end(body);
}
