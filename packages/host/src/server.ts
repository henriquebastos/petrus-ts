import { unlink } from "node:fs/promises";
import type { IncomingMessage, RequestOptions, Server, ServerResponse } from "node:http";
import { createServer, request as httpRequest } from "node:http";
import type { Server as NetServer, Socket } from "node:net";
import { createServer as createNetServer } from "node:net";
import type { Host, Principal } from "@earendil-works/chord";
import { createHost } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { LiveMessage } from "@petrus/net-view-model";
import {
	asConversationId,
	createPetrusFacet,
	dispatchHostRpc,
	invokePetrusChordProxy,
	PetrusHostContract,
	PetrusHostKind,
	serializeJson,
} from "./facet.ts";
import type { PetrusHost } from "./host-engine.ts";
import type { WebhookRouter } from "./ingress.ts";
import { parseValidatedJson, rpcValidators } from "./rpc-schemas.ts";
import { connectSocketLink, createSocketLink, probeAndPrepareUnixSocket } from "./socket-link.ts";

/** Static asset served by the loopback Web UI server (`petrus ui`). */
export type UiAsset = {
	readonly type: string;
	readonly body: Buffer;
};

/** Options for starting a loopback `PetrusServer` over HTTP (`127.0.0.1`) and/or a local Unix IPC socket. */
export type PetrusServerOptions = {
	readonly host: PetrusHost;
	/** Loopback TCP port on `127.0.0.1` (`0` picks an ephemeral port; omit to skip TCP listener). */
	readonly port?: number;
	/** Optional local Unix domain socket path for CLI/MCP IPC. */
	readonly socketPath?: string;
	/** Optional router dispatching `POST /webhooks/*` to registered `webhook.http` sensors (defaults to `host.webhooks`). */
	readonly webhooks?: WebhookRouter;
	/** Optional built Web UI assets served at `/` (falls back to built-in Control Panel HTML). */
	readonly uiFiles?: ReadonlyMap<string, UiAsset>;
	/** Maximum accepted HTTP request body size in bytes (default 1 MiB). */
	readonly maxBodyBytes?: number;
	/** Optional callback receiving internal listener errors. */
	readonly onError?: (error: unknown) => void;
};

/** Running loopback HTTP and/or local IPC server exposing a `PetrusHost`. */
export type PetrusServer = {
	readonly port: number | undefined;
	readonly url: string | undefined;
	readonly socketPath: string | undefined;
	readonly close: () => Promise<void>;
};

/** Connection target for `createPetrusClient` (local Unix socket IPC or loopback HTTP URL). */
export type PetrusClientTarget =
	| { readonly socketPath: string; readonly baseUrl?: never }
	| { readonly baseUrl: string; readonly socketPath?: never };

/** Typed headless RPC client talking to a running `PetrusServer` daemon over local IPC or `127.0.0.1`. */
export type PetrusClient = {
	readonly health: () => Promise<JsonValue>;
	readonly call: (method: string, args: Readonly<Record<string, unknown>>) => Promise<JsonValue>;
};

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DAEMON_HOST_ID = "daemon";

type LocalIpcPrincipal = Principal & { readonly kind: "local"; readonly id: string };

const DAEMON_PRINCIPAL: LocalIpcPrincipal = { kind: "local", id: "daemon" };
const CLIENT_PRINCIPAL: LocalIpcPrincipal = { kind: "local", id: "client" };

type IpcChordHandle = {
	readonly server: NetServer;
	readonly chordHost: Host<LocalIpcPrincipal>;
	readonly sockets: Set<Socket>;
	readonly socketPath: string;
};

const BUILTIN_UI_HTML = Buffer.from(
	`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Petrus Control Panel</title></head>
<body>
<h1>Petrus Control Panel</h1>
<p>Connected to local Petrus host daemon. Use <code>/rpc/*</code>, <code>/inbox/events</code>, and <code>/events/:instanceId</code>.</p>
</body>
</html>
`,
	"utf8",
);

/**
 * Starts a loopback-only (`127.0.0.1`) HTTP/SSE/RPC server and/or a local Unix domain socket IPC server
 * mounting `createPetrusFacet` over Chord v2's `Link` transport, live SSE feeds, webhooks, and Web UI assets.
 */
export async function openPetrusServer(options: PetrusServerOptions): Promise<PetrusServer> {
	if (options.port === undefined && options.socketPath === undefined) {
		throw new Error("openPetrusServer requires port, socketPath, or both");
	}
	const sseEnders = new Set<() => void>();
	const tcp = options.port !== undefined ? await listenTcp(options, options.port, sseEnders) : undefined;
	const ipc = await listenIpcIfNeeded(options, tcp);
	return buildServerHandle(tcp, ipc, sseEnders);
}

function buildServerHandle(
	tcp: { readonly server: Server; readonly port: number } | undefined,
	ipc: IpcChordHandle | undefined,
	sseEnders: Set<() => void>,
): PetrusServer {
	let closePromise: Promise<void> | undefined;
	return {
		port: tcp?.port,
		url: tcp !== undefined ? `http://127.0.0.1:${String(tcp.port)}` : undefined,
		socketPath: ipc?.socketPath,
		close: () => {
			closePromise ??= Promise.resolve().then(() => closeServerResources(tcp?.server, ipc, sseEnders));
			return closePromise;
		},
	};
}

async function closeServerResources(
	tcp: Server | undefined,
	ipc: IpcChordHandle | undefined,
	sseEnders: Set<() => void>,
): Promise<void> {
	const errors: unknown[] = [];
	endSseConnections(sseEnders, errors);
	try {
		await closeTcpAndIpc(tcp, ipc);
	} catch (error) {
		errors.push(error);
	}
	rethrowServerCloseErrors(errors);
}

function endSseConnections(sseEnders: Set<() => void>, errors: unknown[]): void {
	for (const end of [...sseEnders]) {
		try {
			end();
		} catch (error) {
			errors.push(error);
		}
	}
}

function rethrowServerCloseErrors(errors: readonly unknown[]): void {
	if (errors.length === 1) {
		throw errors[0];
	}
	if (errors.length > 1) {
		throw new AggregateError(errors, "server close failed");
	}
}

async function listenIpcIfNeeded(
	options: PetrusServerOptions,
	tcp: { readonly server: Server; readonly port: number } | undefined,
): Promise<IpcChordHandle | undefined> {
	if (options.socketPath === undefined) {
		return undefined;
	}
	try {
		return await listenChordUnixSocket(options, options.socketPath);
	} catch (error) {
		if (tcp !== undefined) {
			await closeHttpServer(tcp.server);
		}
		throw error;
	}
}

async function listenTcp(
	options: PetrusServerOptions,
	requestedPort: number,
	sseEnders: Set<() => void>,
): Promise<{ readonly server: Server; readonly port: number }> {
	let allowedHosts = new Set<string>();
	const server = createServer((req, res) => {
		void handleRequest(options, req, res, allowedHosts, sseEnders);
	});
	const port = await new Promise<number>((resolvePort, rejectPort) => {
		server.once("error", rejectPort);
		server.listen(requestedPort, "127.0.0.1", () => {
			const address = server.address();
			resolvePort(typeof address === "object" && address !== null ? address.port : requestedPort);
		});
	});
	allowedHosts = new Set([`127.0.0.1:${String(port)}`, `localhost:${String(port)}`]);
	return { server, port };
}

async function listenChordUnixSocket(options: PetrusServerOptions, socketPath: string): Promise<IpcChordHandle> {
	await probeAndPrepareUnixSocket(socketPath);
	const chordHost = createHost<LocalIpcPrincipal>({
		address: PetrusHostKind({ hostId: DAEMON_HOST_ID }),
		principal: DAEMON_PRINCIPAL,
		onError: (err) => {
			options.onError?.(err);
		},
	});
	const sockets = new Set<Socket>();
	try {
		await chordHost.load(
			[{ name: "petrus", facet: createPetrusFacet<LocalIpcPrincipal>(options.host) }],
			BACKGROUND_CONTEXT,
		);
		const server = await bindChordNetServer(socketPath, chordHost, sockets);
		return { server, chordHost, sockets, socketPath };
	} catch (error) {
		await chordHost.close(BACKGROUND_CONTEXT).catch(() => undefined);
		throw error;
	}
}

async function bindChordNetServer(
	socketPath: string,
	chordHost: Host<LocalIpcPrincipal>,
	sockets: Set<Socket>,
): Promise<NetServer> {
	const server = createNetServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
		});
		chordHost.accept(createSocketLink(socket), { principal: CLIENT_PRINCIPAL, trusted: true }, BACKGROUND_CONTEXT);
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(socketPath, () => {
			resolveListen();
		});
	});
	return server;
}

async function handleRequest(
	options: PetrusServerOptions,
	req: IncomingMessage,
	res: ServerResponse,
	allowedHosts: ReadonlySet<string> | undefined,
	sseEnders: Set<() => void>,
): Promise<void> {
	try {
		if (!isHostAllowed(allowedHosts, req.headers.host)) {
			writeJson(res, 403, { ok: false, error: "forbidden host header" });
			return;
		}
		await routeRequest(options, req, res, sseEnders);
	} catch (error) {
		reportRequestFailure(options.onError, res, error);
	}
}

function isHostAllowed(allowedHosts: ReadonlySet<string> | undefined, hostHeader: string | undefined): boolean {
	return allowedHosts === undefined || allowedHosts.has(hostHeader ?? "");
}

function reportRequestFailure(
	onError: ((error: unknown) => void) | undefined,
	res: ServerResponse,
	error: unknown,
): void {
	onError?.(error);
	if (!res.headersSent) {
		writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

async function routeRequest(
	options: PetrusServerOptions,
	req: IncomingMessage,
	res: ServerResponse,
	sseEnders: Set<() => void>,
): Promise<void> {
	const path = URL.parse(req.url ?? "/", "http://127.0.0.1")?.pathname;
	if (path === undefined) {
		writeJson(res, 400, { ok: false, error: "malformed request target" });
		return;
	}
	if (req.method === "POST") {
		await routePostRequest(options, path, req, res);
		return;
	}
	routeGetRequest(options, req, res, path, sseEnders);
}

async function routePostRequest(
	options: PetrusServerOptions,
	path: string,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	if (path.startsWith("/rpc/")) {
		await handleRpcPost(options, path.slice("/rpc/".length), req, res);
		return;
	}
	const handled = await tryHandleWebhook(options, path, req, res);
	if (!handled) {
		writeJson(res, 404, { ok: false, error: "not found" });
	}
}

function routeGetRequest(
	options: PetrusServerOptions,
	req: IncomingMessage,
	res: ServerResponse,
	path: string,
	sseEnders: Set<() => void>,
): void {
	if (req.method !== "GET") {
		writeJson(res, 405, { ok: false, error: "method not allowed" });
		return;
	}
	if (path === "/health") {
		writeJson(res, 200, {
			ok: true,
			value: {
				rehydratedVersions: options.host.rehydratedVersions,
				liveSessions: options.host.liveSessionCount(),
				activeIngress: options.host.activeIngressCount(),
			},
		});
		return;
	}
	if (path === "/inbox/events") {
		streamInboxSse(options.host, res, sseEnders);
		return;
	}
	if (path.startsWith("/events/")) {
		streamInstanceSse(options.host, decodeURIComponent(path.slice("/events/".length)), res, sseEnders);
		return;
	}
	serveUiAsset(options.uiFiles, path, res);
}

async function tryHandleWebhook(
	options: PetrusServerOptions,
	path: string,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<boolean> {
	const router = options.webhooks ?? options.host.webhooks;
	const rawBody = await readBodyBuffer(req, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
	const headers = normalizeHeaders(req.headers);
	const response = await router.dispatch({ method: "POST", path, headers, rawBody });
	if (response === undefined) {
		return false;
	}
	writeJson(res, response.status, response.body);
	return true;
}

async function handleRpcPost(
	options: PetrusServerOptions,
	methodName: string,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const raw = await readBodyBuffer(req, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
	const parsedBody = parseBodyJson(raw);
	if (!parsedBody.ok) {
		writeJson(res, 400, { ok: false, error: parsedBody.error });
		return;
	}
	await invokeRpcAndRespond(options.host, methodName, parsedBody.value, res);
}

async function invokeRpcAndRespond(
	host: PetrusHost,
	methodName: string,
	args: unknown,
	res: ServerResponse,
): Promise<void> {
	try {
		const value = await dispatchHostRpc(host, methodName, args, BACKGROUND_CONTEXT);
		if (value === undefined) {
			writeJson(res, 404, { ok: false, error: `unknown RPC method: ${methodName}` });
			return;
		}
		writeJson(res, 200, { ok: true, value });
	} catch (error) {
		writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
	}
}

function streamInstanceSse(
	host: PetrusHost,
	instanceId: string,
	res: ServerResponse,
	sseEnders: Set<() => void>,
): void {
	writeSseHeaders(res);
	const unsubscribe = host.liveFrames(asConversationId(instanceId), (message: LiveMessage) => {
		if (!res.writableEnded) {
			res.write(`data: ${JSON.stringify(message)}\n\n`);
		}
	});
	trackSseConnection(res, unsubscribe, sseEnders);
}

function streamInboxSse(host: PetrusHost, res: ServerResponse, sseEnders: Set<() => void>): void {
	writeSseHeaders(res);
	const push = (): void => {
		void host.inbox().then(
			(snapshot) => {
				if (!res.writableEnded) {
					res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
				}
			},
			() => undefined,
		);
	};
	const unsubscribe = host.watchChanges(push);
	push();
	trackSseConnection(res, unsubscribe, sseEnders);
}

function trackSseConnection(res: ServerResponse, unsubscribe: () => void, sseEnders: Set<() => void>): void {
	let ended = false;
	const end = (): void => {
		if (ended) {
			return;
		}
		ended = true;
		unsubscribe();
		sseEnders.delete(end);
		if (!res.writableEnded) {
			res.end();
		}
	};
	sseEnders.add(end);
	res.once("close", end);
}

function writeSseHeaders(res: ServerResponse): void {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
}

function serveUiAsset(uiFiles: ReadonlyMap<string, UiAsset> | undefined, path: string, res: ServerResponse): void {
	const key = path === "/" ? "/index.html" : path;
	const asset = uiFiles?.get(key);
	if (asset !== undefined) {
		writeRaw(res, 200, asset.type, asset.body);
		return;
	}
	if (key === "/index.html") {
		writeRaw(res, 200, "text/html; charset=utf-8", BUILTIN_UI_HTML);
		return;
	}
	writeJson(res, 404, { ok: false, error: "not found" });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
	writeRaw(res, status, "application/json; charset=utf-8", Buffer.from(JSON.stringify(body), "utf8"));
}

function writeRaw(res: ServerResponse, status: number, contentType: string, body: Buffer): void {
	res.writeHead(status, {
		"content-type": contentType,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	res.end(body);
}

function parseBodyJson(
	raw: Buffer,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
	const text = raw.toString("utf8").trim();
	if (text === "") {
		return { ok: true, value: {} };
	}
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (error) {
		return { ok: false, error: `invalid JSON body: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolveBody, rejectBody) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > maxBytes) {
				req.destroy();
				rejectBody(new Error(`request body exceeds ${String(maxBytes)} bytes`));
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			resolveBody(Buffer.concat(chunks));
		});
		req.on("error", rejectBody);
	});
}

function normalizeHeaders(headers: IncomingMessage["headers"]): Record<string, string | undefined> {
	const result: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(headers)) {
		result[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
	}
	return result;
}

async function closeTcpAndIpc(tcp: Server | undefined, ipc: IpcChordHandle | undefined): Promise<void> {
	if (tcp !== undefined) {
		await closeHttpServer(tcp);
	}
	if (ipc !== undefined) {
		await closeChordIpc(ipc);
	}
}

async function closeChordIpc(ipc: IpcChordHandle): Promise<void> {
	for (const socket of [...ipc.sockets]) {
		socket.destroy();
	}
	await new Promise<void>((resolveClose) => {
		ipc.server.close(() => {
			resolveClose();
		});
	});
	await ipc.chordHost.close(BACKGROUND_CONTEXT).catch(() => undefined);
	await unlink(ipc.socketPath).catch(() => undefined);
}

function closeHttpServer(server: Server): Promise<void> {
	return new Promise((resolveClose) => {
		server.close(() => {
			resolveClose();
		});
		server.closeAllConnections();
	});
}

/**
 * Creates a local IPC (Chord v2 `Link` over Unix domain socket) or loopback HTTP client for a running `PetrusServer`.
 */
export function createPetrusClient(target: PetrusClientTarget): PetrusClient {
	if (target.socketPath !== undefined) {
		const socketPath = target.socketPath;
		return {
			health: () => callChordOverUnixSocket(socketPath, "health", {}),
			call: (method, args) => callChordOverUnixSocket(socketPath, method, args),
		};
	}
	const baseUrl = target.baseUrl;
	return {
		health: () => sendHttpClientRequest(baseUrl, "GET", "/health"),
		call: (method, args) => sendHttpClientRequest(baseUrl, "POST", `/rpc/${encodeURIComponent(method)}`, args),
	};
}

async function callChordOverUnixSocket(
	socketPath: string,
	method: string,
	args: Readonly<Record<string, unknown>>,
): Promise<JsonValue> {
	const link = await connectSocketLink(socketPath);
	const clientHost = createHost<LocalIpcPrincipal>({
		principal: CLIENT_PRINCIPAL,
		onError: () => undefined,
	});
	try {
		await clientHost.load([], BACKGROUND_CONTEXT);
		clientHost.connect(link, { principal: DAEMON_PRINCIPAL, trusted: true }, BACKGROUND_CONTEXT);
		const proxy = await clientHost.get(PetrusHostContract, { hostId: DAEMON_HOST_ID }, BACKGROUND_CONTEXT);
		return await invokePetrusChordProxy(proxy, method, args, BACKGROUND_CONTEXT);
	} finally {
		link.close();
		await clientHost.close(BACKGROUND_CONTEXT).catch(() => undefined);
	}
}

function sendHttpClientRequest(
	baseUrl: string,
	method: "GET" | "POST",
	path: string,
	body?: Readonly<Record<string, unknown>>,
): Promise<JsonValue> {
	return new Promise((resolveRes, rejectRes) => {
		const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
		const options = buildHttpClientOptions(baseUrl, method, path, payload);
		const req = httpRequest(options, (res) => {
			collectClientResponse(res, resolveRes, rejectRes);
		});
		req.on("error", rejectRes);
		if (payload !== undefined) {
			req.write(payload);
		}
		req.end();
	});
}

function buildHttpClientOptions(
	baseUrl: string,
	method: "GET" | "POST",
	path: string,
	payload: Buffer | undefined,
): RequestOptions {
	const headers: Record<string, string> =
		payload === undefined
			? {}
			: {
					"content-type": "application/json",
					"content-length": String(payload.length),
				};
	const parsed = new URL(path, baseUrl);
	return {
		hostname: parsed.hostname,
		port: parsed.port,
		method,
		path: `${parsed.pathname}${parsed.search}`,
		headers: { ...headers, host: parsed.host },
	};
}

function collectClientResponse(
	res: IncomingMessage,
	resolveRes: (value: JsonValue) => void,
	rejectRes: (error: Error) => void,
): void {
	const chunks: Buffer[] = [];
	res.on("data", (chunk: Buffer) => {
		chunks.push(chunk);
	});
	res.on("end", () => {
		finalizeClientResponse(res.statusCode ?? 500, Buffer.concat(chunks).toString("utf8"), resolveRes, rejectRes);
	});
	res.on("error", rejectRes);
}

function finalizeClientResponse(
	statusCode: number,
	text: string,
	resolveRes: (value: JsonValue) => void,
	rejectRes: (error: Error) => void,
): void {
	const parsed = parseRpcEnvelope(text);
	if (!parsed.ok) {
		rejectRes(new Error(parsed.error));
		return;
	}
	const failure = extractClientFailure(statusCode, parsed.value);
	if (failure !== undefined) {
		rejectRes(new Error(failure));
		return;
	}
	resolveRes(serializeJson(parsed.value.value ?? null));
}

function extractClientFailure(
	statusCode: number,
	envelope: { readonly ok: boolean; readonly error?: string },
): string | undefined {
	if (statusCode < 400 && envelope.ok) {
		return undefined;
	}
	return envelope.error ?? `RPC request failed with status ${String(statusCode)}`;
}

function parseRpcEnvelope(
	text: string,
):
	| { readonly ok: true; readonly value: { readonly ok: boolean; readonly value?: unknown; readonly error?: string } }
	| { readonly ok: false; readonly error: string } {
	return parseValidatedJson(text, rpcValidators.response, "RPC response");
}
