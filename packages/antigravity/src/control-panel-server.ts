import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { PetrusHost, UiAsset } from "@petrus/host";
import { asConversationId, dispatchHostRpc, serializeJson, WorkflowCatalogDoc } from "@petrus/host";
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

/** The host methods that the Control Panel may call: decisions and repairs, never deploys. */
export const CONTROL_PANEL_METHODS: readonly string[] = ["decide", "abort", "resolve", "raiseStartLimit", "archive"];

const MAX_BODY_BYTES = 1024 * 1024;

const missingUi = `<!doctype html><html><head><meta charset="utf-8"><title>Petrus</title></head><body>
<h1>Petrus Control Panel is not built</h1><p>Run <code>pnpm --filter @petrus/antigravity build:ui</code>.</p></body></html>`;
const missingUiAsset: UiAsset = { type: "text/html; charset=utf-8", body: Buffer.from(missingUi, "utf8") };

/**
 * Serves the Control Panel on `127.0.0.1`: the built UI, Antigravity's preload, JSON reads of the inbox, the
 * instances (with their metadata, such as the `.pnet` path) and the alerts, server-sent events for the inbox and for
 * each instance's live frames, and `POST api/rpc/<method>` for `CONTROL_PANEL_METHODS`. GET requests need no token,
 * as with Antigravity's own sidecar SDK; every other request needs the sidecar token when one is set.
 */
export async function openControlPanelServer(options: ControlPanelServerOptions): Promise<ControlPanelServer> {
	const streams = new Set<() => void>();
	const server = createServer((req, res) => {
		void route(options, streams, req, res).catch((error: unknown) => {
			options.onError?.(error);
			if (!res.headersSent) {
				writeJson(res, 500, { ok: false, error: messageOf(error) }, options);
			}
		});
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(options.port, "127.0.0.1", () => {
			resolveListen();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : options.port;
	return {
		port,
		url: `http://127.0.0.1:${String(port)}/`,
		close: async () => {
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
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	if (!allowedHost(options, req)) {
		writeJson(res, 403, { ok: false, error: "forbidden host header" }, options);
		return;
	}
	await routeMethod(options, streams, req, url, res);
}

async function routeMethod(
	options: ControlPanelServerOptions,
	streams: Set<() => void>,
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
		await routeGet(options, streams, url.pathname, res);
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
	path: string,
	res: ServerResponse,
): Promise<void> {
	if (path === "/health") {
		writeJson(res, 200, { ok: true }, options);
		return;
	}
	if (path.startsWith("/api/events/")) {
		streamEvents(options, streams, path.slice("/api/events/".length), res);
		return;
	}
	if (path.startsWith("/api/")) {
		writeJson(res, 200, { ok: true, value: await readApi(options, path.slice("/api/".length)) }, options);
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

async function readApi(options: ControlPanelServerOptions, path: string): Promise<JsonValue> {
	if (path === "inbox") {
		return serializeJson(await options.host.inbox());
	}
	if (path === "instances") {
		return instancesWithMetadata(options.host);
	}
	if (path === "alerts") {
		return serializeJson(await options.alerts());
	}
	return instanceSnapshot(options.host, path);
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
		const value = await dispatchHostRpc(options.host, method, args, BACKGROUND_CONTEXT);
		writeJson(res, 200, { ok: true, value: value ?? null }, options);
	} catch (error) {
		writeJson(res, 400, { ok: false, error: messageOf(error) }, options);
	}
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

function followInbox(host: PetrusHost, send: (value: unknown) => void): () => void {
	const push = (): void => {
		host.inbox().then(send, () => undefined);
	};
	const unsubscribe = host.watchChanges(push);
	push();
	return unsubscribe;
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
