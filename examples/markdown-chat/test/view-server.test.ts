import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveMessage } from "@petrus/net-view-model";
import { afterEach, describe, expect, test } from "vitest";
import { createLiveFeed } from "../src/live-feed.ts";
import type { AppFiles, ViewServer, ViewServerOptions } from "../src/view-server.ts";
import { openViewServer, readApp } from "../src/view-server.ts";
import type { Events } from "./live-messages.ts";
import { framesOf, openEvents, snapshotOf } from "./live-messages.ts";
import { until } from "./waiting.ts";

const app: AppFiles = new Map([
	["/index.html", { type: "text/html; charset=utf-8", body: Buffer.from("<!doctype html><title>app</title>") }],
	["/assets/app.js", { type: "text/javascript; charset=utf-8", body: Buffer.from("console.log('app')") }],
]);

/** An IPv4 address of this machine that other machines can reach, when it has one. */
const outsideAddress = Object.values(networkInterfaces())
	.flatMap((addresses) => addresses ?? [])
	.find(({ family, internal }) => family === "IPv4" && !internal)?.address;

let servers: ViewServer[] = [];
let streams: Events[] = [];

afterEach(async () => {
	for (const stream of streams) stream.close();
	await Promise.all(servers.map((server) => server.close()));
	servers = [];
	streams = [];
});

async function serverOver(
	feed: ViewServerOptions["feed"],
	others: Partial<ViewServerOptions> = {},
): Promise<ViewServer> {
	const server = await openViewServer({ port: 0, app, feed, maxBufferedBytes: 1_048_576, ...others });
	servers.push(server);
	return server;
}

async function eventsOf(server: ViewServer): Promise<Events> {
	const stream = await openEvents(`http://127.0.0.1:${String(server.port)}/events`);
	streams.push(stream);
	return stream;
}

/**
 * The status of a GET with this `Host` header, which `fetch` does not let a caller set, and this request target,
 * which `fetch` would parse and write anew.
 */
function statusFor(port: number, host: string, path = "/"): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		request({ host: "127.0.0.1", port, path, headers: { host } }, (response) => {
			response.resume();
			resolve(response.statusCode);
		})
			.on("error", reject)
			.end();
	});
}

describe("openViewServer", () => {
	test("serves the files of the app from memory, the index at the root, and nothing else", async () => {
		const { port } = await serverOver(createLiveFeed({ now: () => 0 }));
		const origin = `http://127.0.0.1:${String(port)}`;
		const index = await fetch(`${origin}/`);
		expect([index.status, index.headers.get("content-type"), await index.text()]).toStrictEqual([
			200,
			"text/html; charset=utf-8",
			"<!doctype html><title>app</title>",
		]);
		const script = await fetch(`${origin}/assets/app.js?v=1`);
		expect([script.status, script.headers.get("content-type"), await script.text()]).toStrictEqual([
			200,
			"text/javascript; charset=utf-8",
			"console.log('app')",
		]);
		expect((await fetch(`${origin}/assets/../../package.json`)).status).toBe(404);
		expect((await fetch(`${origin}/missing`)).status).toBe(404);
	});

	test("answers 405 to a request that is no GET", async () => {
		const { port } = await serverOver(createLiveFeed({ now: () => 0 }));
		const response = await fetch(`http://127.0.0.1:${String(port)}/events`, { method: "POST", body: "{}" });
		expect([response.status, response.headers.get("allow")]).toStrictEqual([405, "GET"]);
	});

	test("answers 403 to a Host header that does not name its own address", async () => {
		const { port } = await serverOver(createLiveFeed({ now: () => 0 }));
		expect(await statusFor(port, `127.0.0.1:${String(port)}`)).toBe(200);
		expect(await statusFor(port, `localhost:${String(port)}`)).toBe(200);
		expect(await statusFor(port, `chat.example:${String(port)}`)).toBe(403);
		expect(await statusFor(port, "127.0.0.1")).toBe(403);
	});

	test("a malformed request target gets 400", async () => {
		const { port } = await serverOver(createLiveFeed({ now: () => 0 }));
		const own = `127.0.0.1:${String(port)}`;
		for (const target of ["//", "///", "//[", "http://"]) {
			expect([target, await statusFor(port, own, target)]).toStrictEqual([target, 400]);
		}
		expect(await statusFor(port, own)).toBe(200);
	});

	test("a request whose answer throws loses its connection, and the server goes on", async () => {
		const broken: ViewServerOptions["feed"] = {
			opening: () => {
				throw new Error("the feed has no snapshot");
			},
			listen: () => () => undefined,
		};
		const { port } = await serverOver(broken);
		await expect(fetch(`http://127.0.0.1:${String(port)}/events`)).rejects.toThrow("fetch failed");
		expect((await fetch(`http://127.0.0.1:${String(port)}/`)).status).toBe(200);
	});

	test.skipIf(outsideAddress === undefined)("listens on 127.0.0.1 only", async () => {
		const { port } = await serverOver(createLiveFeed({ now: () => 0 }));
		const outcome = await new Promise<string>((resolve) => {
			const socket = connect(port, outsideAddress);
			socket.once("connect", () => {
				socket.destroy();
				resolve("connected");
			});
			socket.once("error", (error) => {
				resolve(error.message);
			});
		});
		expect(outcome).toContain("ECONNREFUSED");
	});

	test("a display gets the snapshot first, then every note so far in seq order, then each message as it comes", async () => {
		const feed = createLiveFeed({ now: () => 5 });
		feed.note("chat");
		feed.setSnapshot(() => snapshotOf(1));
		feed.note("block 1 written");
		const server = await serverOver(feed);
		const stream = await eventsOf(server);
		await until(() => stream.messages().length === 3, "the snapshot and the two notes");
		feed.emit(framesOf(1, 3));
		feed.note("closed");
		await until(() => stream.messages().length === 5, "the frames and the third note");
		expect(stream.messages()).toStrictEqual([
			snapshotOf(1),
			{ type: "note", seq: 0, note: { position: 0, at: 5, source: "host", text: "chat" } },
			{ type: "note", seq: 1, note: { position: 2, at: 5, source: "host", text: "block 1 written" } },
			framesOf(1, 3),
			{ type: "note", seq: 2, note: { position: 4, at: 5, source: "host", text: "closed" } },
		]);
	});

	test("a message that comes at the moment a display connects is sent after the snapshot", async () => {
		// This feed has a message for a display at the very moment it starts to listen.
		const eager: ViewServerOptions["feed"] = {
			opening: () => [snapshotOf(1)],
			listen: (listener) => {
				listener(framesOf(1, 2));
				return () => undefined;
			},
		};
		const stream = await eventsOf(await serverOver(eager));
		await until(() => stream.messages().length === 2, "the snapshot and the frames");
		expect(stream.messages()).toStrictEqual([snapshotOf(1), framesOf(1, 2)]);
	});

	test("what a display is sent when it connects may wait past the limit, and a message that comes meanwhile follows it", async () => {
		const lines: LiveMessage[] = Array.from({ length: 20 }, (_, seq) => ({
			type: "note",
			seq,
			note: { position: 2, at: 0, source: "host", text: "x".repeat(100_000) },
		}));
		// The message comes while two million bytes of the opening still wait for the display.
		const eager: ViewServerOptions["feed"] = {
			opening: () => [snapshotOf(1), ...lines],
			listen: (listener) => {
				listener(framesOf(1, 2));
				return () => undefined;
			},
		};
		const stream = await eventsOf(await serverOver(eager, { maxBufferedBytes: 10_000 }));
		await until(() => stream.messages().length === 22, "the snapshot, the notes and the frames");
		expect(stream.messages().at(-1)).toStrictEqual(framesOf(1, 2));
	});

	test("drops a display that does not read, once more than the limit waits for it", async () => {
		const listeners = new Set<(message: LiveMessage) => void>();
		const counted: ViewServerOptions["feed"] = {
			opening: () => [snapshotOf(1)],
			listen: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const { port } = await serverOver(counted, { maxBufferedBytes: 10_000 });
		const socket = connect(port, "127.0.0.1");
		socket.on("error", () => undefined);
		socket.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n\r\n`);
		socket.pause();
		await until(() => listeners.size === 1, "the display to listen");
		const line: LiveMessage = {
			type: "note",
			seq: 0,
			note: { position: 0, at: 0, source: "host", text: "x".repeat(65_536) },
		};
		// The system holds some of what is sent to a display that does not read; past that it waits in the server.
		for (let sent = 0; sent < 2_000 && listeners.size === 1; sent += 1) {
			for (const listener of listeners) listener(line);
			await new Promise((resolve) => setImmediate(resolve));
		}
		socket.destroy();
		expect(listeners.size).toBe(0);
	});

	test("a message that comes while the server closes is not written to a display that has ended", async () => {
		const listeners = new Set<(message: LiveMessage) => void>();
		const counted: ViewServerOptions["feed"] = {
			opening: () => [snapshotOf(1)],
			listen: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const server = await openViewServer({ port: 0, app, feed: counted, maxBufferedBytes: 1_048_576 });
		const stream = await openEvents(`http://127.0.0.1:${String(server.port)}/events`);
		await until(() => listeners.size === 1, "the display to listen");
		const closing = server.close();
		// The displays have ended, and the server still waits for their connections to close.
		const stillListening = listeners.size;
		for (const listener of listeners) listener(framesOf(1, 2));
		await closing;
		await stream.ended;
		// A write after the end is an error of the response one turn later, and nobody listens for it.
		await new Promise((resolve) => setImmediate(resolve));
		expect([stillListening, stream.messages()]).toStrictEqual([0, [snapshotOf(1)]]);
	});

	test("close ends the displays and frees the port, and a port that is taken rejects", async () => {
		const feed = createLiveFeed({ now: () => 0 });
		const first = await openViewServer({ port: 0, app, feed, maxBufferedBytes: 1_048_576 });
		const stream = await openEvents(`http://127.0.0.1:${String(first.port)}/events`);
		await expect(openViewServer({ port: first.port, app, feed, maxBufferedBytes: 1 })).rejects.toThrow("EADDRINUSE");
		await first.close();
		await stream.ended;
		const second = await serverOver(feed, { port: first.port });
		expect(second.port).toBe(first.port);
	});
});

describe("readApp", () => {
	const directory = mkdtempSync(join(tmpdir(), "markdown-chat-app-"));
	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	test("is undefined for a directory with no index.html, and for no directory", async () => {
		expect(await readApp(join(directory, "missing"))).toBeUndefined();
		mkdirSync(join(directory, "assets"), { recursive: true });
		writeFileSync(join(directory, "assets", "app.js"), "app");
		expect(await readApp(directory)).toBeUndefined();
	});

	test("reads every file under the directory once, by its URL path and with its content type", async () => {
		mkdirSync(join(directory, "assets"), { recursive: true });
		writeFileSync(join(directory, "index.html"), "<!doctype html>");
		writeFileSync(join(directory, "assets", "app.js"), "app");
		writeFileSync(join(directory, "assets", "font.woff2"), "font");
		const files = await readApp(directory);
		writeFileSync(join(directory, "index.html"), "changed on the disk");
		expect([...(files ?? [])].map(([path, { type, body }]) => [path, type, body.toString()]).sort()).toStrictEqual([
			["/assets/app.js", "text/javascript; charset=utf-8", "app"],
			["/assets/font.woff2", "application/octet-stream", "font"],
			["/index.html", "text/html; charset=utf-8", "<!doctype html>"],
		]);
	});
});
