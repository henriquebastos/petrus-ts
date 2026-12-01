import { readdir, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { extname, join, relative, sep } from "node:path";
import type { LiveMessage } from "@petrus/net-view-model";
import type { LiveFeed } from "./live-feed.ts";

/** The files of the built app, by the path of their URL, with their content type. */
export type AppFiles = ReadonlyMap<string, { readonly type: string; readonly body: Buffer }>;

const contentTypes: Readonly<Record<string, string>> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".map": "application/json",
	".svg": "image/svg+xml",
};

/**
 * Reads the built app into memory, once: every file under the directory. `undefined` when the directory has no
 * `index.html`, which is an app that was not built. The server then serves from this map, so no path of a request
 * reaches the disk.
 */
export async function readApp(directory: string): Promise<AppFiles | undefined> {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
	const files = new Map<string, { readonly type: string; readonly body: Buffer }>();
	for (const entry of entries.filter((found) => found.isFile())) {
		const path = join(entry.parentPath, entry.name);
		const type = contentTypes[extname(entry.name)] ?? "application/octet-stream";
		files.set(`/${relative(directory, path).split(sep).join("/")}`, { type, body: await readFile(path) });
	}
	return files.has("/index.html") ? files : undefined;
}

export type ViewServerOptions = {
	/** The port to listen on, on 127.0.0.1. With 0 the system chooses one. */
	readonly port: number;
	readonly app: AppFiles;
	readonly feed: Pick<LiveFeed, "opening" | "listen">;
	/**
	 * How many bytes may wait for a display that reads too slowly. Past it the display is dropped: it connects again
	 * and gets a snapshot. What a display is sent when it connects does not count until it has read it.
	 */
	readonly maxBufferedBytes: number;
};

/** A server that listens. `close` ends the displays and frees the port. */
export type ViewServer = { readonly port: number; readonly close: () => Promise<void> };

function respond(response: ServerResponse, status: number, type: string, body: string | Buffer): void {
	response.writeHead(status, {
		"content-type": type,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	response.end(body);
}

function refuse(response: ServerResponse, status: number, reason: string): void {
	respond(response, status, "text/plain; charset=utf-8", `${reason}\n`);
}

/**
 * The path of the request target, or `undefined` for a malformed target, such as `//`: `new URL` would throw for it.
 */
function pathOf(request: IncomingMessage): string | undefined {
	return URL.parse(request.url ?? "/", "http://127.0.0.1")?.pathname;
}

/** Sends the feed to one display as Server-Sent Events, and gives the function that ends it. */
function streamFeed(response: ServerResponse, { feed, maxBufferedBytes }: ViewServerOptions): () => void {
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	/** False when the message waits in the buffer of the response, because the display has not read what came before. */
	const send = (message: LiveMessage): boolean => response.write(`data: ${JSON.stringify(message)}\n\n`);
	let openingWaits = false;
	for (const message of feed.opening()) {
		if (!send(message)) openingWaits = true;
	}
	// How many bytes may wait for this display. The snapshot of a long run is larger than the limit, so the bytes
	// of an opening that waits are allowed on top of it, until the display has read the buffer empty once.
	let allowance = maxBufferedBytes;
	if (openingWaits) {
		allowance += response.writableLength;
		response.once("drain", () => {
			allowance = maxBufferedBytes;
		});
	}
	const stopListening = feed.listen((message) => {
		if (response.writableLength > allowance) {
			response.destroy();
		} else {
			send(message);
		}
	});
	response.once("close", stopListening);
	// The `close` event comes some turns after the end, and a message written between the two is an error of the
	// response. So the display stops listening before its response ends.
	return () => {
		stopListening();
		response.end();
	};
}

/**
 * Serves the built app and the feed of the running host, to this machine only: it listens on 127.0.0.1. A page of
 * another site could still reach it through a name that it points at 127.0.0.1, so a request must name this
 * server in its `Host` header. It only answers GET: nothing here changes the host. No request ends the host
 * either: a malformed request target gets 400, and a request whose answer throws loses its connection.
 */
export async function openViewServer(options: ViewServerOptions): Promise<ViewServer> {
	/** For each display that is connected, the function that ends its stream. */
	const displayEnders = new Set<() => void>();
	/** The values of the `Host` header that name this server. None until it listens and knows its port. */
	let ownHostHeaders: ReadonlySet<string> = new Set();
	const route = (request: IncomingMessage, response: ServerResponse): void => {
		const path = pathOf(request);
		if (path === undefined) {
			refuse(response, 400, "The request target is malformed");
			return;
		}
		// The page asks for the feed at this path: `viewer/main.tsx` opens `./events`, relative to the page at `/`.
		if (path === "/events") {
			const end = streamFeed(response, options);
			displayEnders.add(end);
			response.once("close", () => displayEnders.delete(end));
			return;
		}
		const file = options.app.get(path === "/" ? "/index.html" : path);
		if (file === undefined) {
			refuse(response, 404, "Not found");
		} else {
			respond(response, 200, file.type, file.body);
		}
	};
	const answer = (request: IncomingMessage, response: ServerResponse): void => {
		if (request.method !== "GET") {
			response.setHeader("allow", "GET");
			refuse(response, 405, "Only GET");
		} else if (!ownHostHeaders.has(request.headers.host ?? "")) {
			refuse(response, 403, "This server answers only to its own address");
		} else {
			route(request, response);
		}
	};
	const server = createServer((request, response) => {
		// A throw of this listener would end the process, and the host with it. The request loses its connection instead.
		try {
			answer(request, response);
		} catch {
			response.destroy();
		}
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, "127.0.0.1", () => {
			const address = server.address();
			resolve(typeof address === "object" && address !== null ? address.port : options.port);
		});
	});
	ownHostHeaders = new Set([`127.0.0.1:${String(port)}`, `localhost:${String(port)}`]);
	return {
		port,
		close: async () => {
			for (const end of displayEnders) end();
			const closed = new Promise<void>((resolve) => {
				server.close(() => {
					resolve();
				});
			});
			// A browser keeps idle connections open, and the server would wait for them.
			server.closeAllConnections();
			await closed;
		},
	};
}
