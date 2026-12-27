import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, str, unknown } from "@earendil-works/pi-schema";
import { createPetrusClient, openPetrusHost } from "@petrus/host";
import { describe, expect, test } from "vitest";
import {
	connectToPetrus,
	createPetrusMcpServer,
	handleStopHook,
	inProcessCaller,
	lazyCaller,
	MCP_PROTOCOL_VERSION,
	petrusTools,
	openLocalFallbackHost,
	readAntigravityEnvironment,
	readNetFiles,
	redactSecrets,
	serveMcpLines,
	waitAtMost,
} from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	fakeCommandRunner,
	fakeLanguageServer,
	idleTimer,
	makeTempDir,
	parseWith,
	requireDefined,
} from "./helpers.ts";

const subPnet = `net sub
colour Item = "a" | "b"
place (inp): Item
place (out): Item
(inp) -x-> [step] -x-> (out)
`;

const mainPnet = `net main
use s = "./sub/sub.pnet"
colour Item = "a" | "b"
place (start): Item
fuse start = s.inp
marking initial (start) <- "a"
final (s.out)
`;

const playSource = `play basic
net "main.pnet"
fire [s.step] x = "a"
expect (s.out) == "a"
expect quiescent
`;

const initResult = obj({ protocolVersion: str(), serverInfo: obj({ name: str(), version: str() }) }, { open: true });
const listResult = obj({ tools: arr(obj({ name: str(), description: str(), inputSchema: unknown() })) });
const toolResult = obj({ content: arr(obj({ type: str(), text: str() })), isError: bool() });

function readFile(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

describe("readNetFiles", () => {
	test("recursively collects used sub-nets once and reports missing files", () => {
		const dir = makeTempDir();
		mkdirSync(join(dir, "sub"), { recursive: true });
		writeFileSync(join(dir, "main.pnet"), `${mainPnet}\nuse dup = "./sub/sub.pnet"\n`);
		writeFileSync(join(dir, "sub", "sub.pnet"), subPnet);

		const loaded = readNetFiles(join(dir, "main.pnet"), readFile);
		expect(loaded.subFiles).toStrictEqual({ "sub/sub.pnet": subPnet });

		writeFileSync(join(dir, "broken.pnet"), 'net b\nuse m = "./missing.pnet"\n');
		expect(() => readNetFiles(join(dir, "broken.pnet"), readFile)).toThrow("sub-net file not found");
		expect(() => readNetFiles(join(dir, "nope.pnet"), readFile)).toThrow("net file not found");
	});
});

describe("connectToPetrus, lazyCaller, inProcessCaller and waitAtMost", () => {
	test("returns remote client when health succeeds, falls back to local host on error/timeout, or throws guidance", async () => {
		const clock = createTestClock(1_000);
		const calls: string[] = [];
		const okClient = {
			health: () => Promise.resolve({ ok: true }),
			call: (method: string) => {
				calls.push(method);
				return Promise.resolve({ method });
			},
		};
		const connected = await connectToPetrus({
			socketPath: "/tmp/petrus.sock",
			createClient: () => okClient,
			setTimer: idleTimer,
		});
		expect(await connected.call("inbox", {})).toStrictEqual({ method: "inbox" });
		expect(calls).toStrictEqual(["inbox"]);

		// When health fails and no local fallback is provided, throw actionable instructions.
		await expect(
			connectToPetrus({
				socketPath: "/tmp/missing.sock",
				createClient: () => ({
					health: () => Promise.reject(new Error("ENOENT")),
					call: () => Promise.resolve(null),
				}),
				setTimer: idleTimer,
			}),
		).rejects.toThrow("No Petrus host answers at /tmp/missing.sock");

		// When health times out and openLocalHost is provided, open in-process host.
		const host = await openPetrusHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource() },
			BACKGROUND_CONTEXT,
		);
		try {
			const fallbackPromise = connectToPetrus({
				socketPath: "/tmp/slow.sock",
				createClient: () => ({ health: () => new Promise(() => undefined), call: () => Promise.resolve(null) }),
				setTimer: clock.setTimer,
				timeoutMs: 250,
				openLocalHost: () => Promise.resolve(host),
			});
			clock.advance(250);
			const fallback = await fallbackPromise;
			expect(await fallback.call("listInstances", {})).toStrictEqual([]);
			await expect(inProcessCaller(host).call("nonexistent", {})).rejects.toThrow("unknown Petrus method");
		} finally {
			await host.close();
		}
	});

	test("lazyCaller caches a live connection and retries after a failed attempt", async () => {
		let attempts = 0;
		const caller = { call: (): Promise<JsonValue> => Promise.resolve("ok") };
		const get = lazyCaller(() => {
			attempts += 1;
			return attempts === 1 ? Promise.reject(new Error("not up yet")) : Promise.resolve(caller);
		});

		await expect(get()).rejects.toThrow("not up yet");
		const first = await get();
		const second = await get();
		expect(first).toBe(caller);
		expect(second).toBe(caller);
		expect(attempts).toBe(2);
	});

	test("waitAtMost resolves value, error or timeout and cancels its timer", async () => {
		const clock = createTestClock(0);
		expect(await waitAtMost(Promise.resolve(42), clock.setTimer, 100)).toStrictEqual({ kind: "value", value: 42 });
		expect(await waitAtMost(Promise.reject(new Error("boom")), clock.setTimer, 100)).toMatchObject({ kind: "error" });
		const pending = waitAtMost(new Promise(() => undefined), clock.setTimer, 50);
		clock.advance(50);
		expect(await pending).toStrictEqual({ kind: "timeout" });
		expect(clock.armed()).toBe(0);
	});
});

describe("createPetrusMcpServer and serveMcpLines", () => {
	test("handles initialize, ping, tools/list, notifications, invalid JSON lines and all 6 tools", async () => {
		const dir = makeTempDir();
		mkdirSync(join(dir, "sub"), { recursive: true });
		writeFileSync(join(dir, "main.pnet"), mainPnet);
		writeFileSync(join(dir, "sub", "sub.pnet"), subPnet);
		writeFileSync(join(dir, "basic.play"), playSource);
		writeFileSync(
			join(dir, "workflow.json"),
			JSON.stringify({ workflowId: "json-wf", net: "./main.pnet", bindings: {}, startLimit: 20 }),
		);
		writeFileSync(join(dir, "bad.json"), "{");
		writeFileSync(join(dir, "no-net.json"), JSON.stringify({ workflowId: "no-net", bindings: {} }));

		const clock = createTestClock(2_000);
		const host = await openPetrusHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("mcp") },
			BACKGROUND_CONTEXT,
		);
		const server = createPetrusMcpServer({
			caller: () => Promise.resolve(inProcessCaller(host)),
			readFile,
			cwd: dir,
			version: "1.2.3",
		});

		try {
			const initDefault = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize" });
			const initParsed = parseWith(
				initResult,
				parseWith(obj({ result: unknown() }, { open: true }), initDefault).result,
			);
			expect(initParsed.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
			expect(initParsed.serverInfo).toStrictEqual({ name: "petrus", version: "1.2.3" });

			const initCustom = await server.handle({
				jsonrpc: "2.0",
				id: "init-2",
				method: "initialize",
				params: { protocolVersion: "2024-11-05" },
			});
			expect(
				parseWith(initResult, parseWith(obj({ result: unknown() }, { open: true }), initCustom).result)
					.protocolVersion,
			).toBe("2024-11-05");

			expect(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
			expect(await server.handle({ jsonrpc: "2.0", id: 2, method: "ping" })).toStrictEqual({
				jsonrpc: "2.0",
				id: 2,
				result: {},
			});

			const listed = parseWith(
				listResult,
				parseWith(
					obj({ result: unknown() }, { open: true }),
					await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
				).result,
			);
			expect(listed.tools.map((tool) => tool.name)).toStrictEqual([
				"petrus_check",
				"petrus_play",
				"petrus_deploy",
				"petrus_deliver",
				"petrus_settle",
				"petrus_status",
			]);

			// Stream lines over stdio helper: blank line, broken JSON, valid calls.
			const out: string[] = [];
			const lines: AsyncIterable<string> = {
				[Symbol.asyncIterator]: () => {
					const items = [
						"   ",
						"{not json",
						JSON.stringify({
							jsonrpc: "2.0",
							id: 10,
							method: "tools/call",
							params: { name: "petrus_play", arguments: { netFile: "main.pnet", playFile: "basic.play" } },
						}),
						JSON.stringify({
							jsonrpc: "2.0",
							id: 11,
							method: "tools/call",
							params: { name: "petrus_check", arguments: { pnetSource: subPnet, maxStates: 100 } },
						}),
						JSON.stringify({
							jsonrpc: "2.0",
							id: 12,
							method: "tools/call",
							params: { name: "petrus_deploy", arguments: { manifestFile: "workflow.json" } },
						}),
						JSON.stringify({
							jsonrpc: "2.0",
							id: 13,
							method: "tools/call",
							params: {
								name: "petrus_deploy",
								arguments: {
									workflowId: "inline",
									pnetSource: subPnet + '\nhandler [submit]\n  variant done: -"b"-> (inp)\n',
									startLimit: 5,
									start: true,
								},
							},
						}),
						JSON.stringify({ jsonrpc: "2.0", id: 14, method: "tools/call", params: {} }),
					];
					let index = 0;
					return {
						next: () => {
							const value = items[index];
							index += 1;
							return Promise.resolve(
								value === undefined ? { done: true, value: undefined } : { done: false, value },
							);
						},
					};
				},
			};
			await serveMcpLines(server, lines, (line) => out.push(line));
			expect(out).toHaveLength(6);
			const parsedLines = out.map((line) => parseWith(obj({ id: unknown() }, { open: true }), JSON.parse(line)));
			const byId = new Map(parsedLines.map((msg) => [msg.id, msg]));
			expect(
				parseWith(obj({ error: obj({ code: int() }, { open: true }) }, { open: true }), byId.get(null)).error.code,
			).toBe(-32700);
			const playOut = parseWith(
				toolResult,
				parseWith(obj({ result: unknown() }, { open: true }), byId.get(10)).result,
			);
			expect(playOut.isError).toBe(false);
			expect(
				parseWith(
					obj({ passed: bool() }, { open: true }),
					JSON.parse(requireDefined(playOut.content[0], "play").text),
				).passed,
			).toBe(true);

			const inlineDeploy = parseWith(
				toolResult,
				parseWith(obj({ result: unknown() }, { open: true }), byId.get(13)).result,
			);
			expect(inlineDeploy.isError).toBe(false);
			expect(
				parseWith(obj({ error: obj({ code: int() }, { open: true }) }, { open: true }), byId.get(14)).error.code,
			).toBe(-32602);
			const instanceId = parseWith(
				obj({ started: obj({ instanceId: int() }, { open: true }) }, { open: true }),
				JSON.parse(requireDefined(inlineDeploy.content[0], "deploy").text),
			).started.instanceId;

			const delivered = await server.handle({
				jsonrpc: "2.0",
				id: 15,
				method: "tools/call",
				params: {
					name: "petrus_deliver",
					arguments: { instanceId, deliveryKey: "req-1", events: [{ transition: "submit" }] },
				},
			});
			expect(
				parseWith(toolResult, parseWith(obj({ result: unknown() }, { open: true }), delivered).result).isError,
			).toBe(false);

			// Validation / argument error branches in tools.
			for (const args of [
				{ name: "petrus_check", arguments: {} },
				{ name: "petrus_play", arguments: { pnetSource: subPnet } },
				{ name: "petrus_play", arguments: { pnetSource: subPnet, playFile: "absent.play" } },
				{ name: "petrus_deploy", arguments: {} },
				{ name: "petrus_deploy", arguments: { manifestFile: "bad.json" } },
				{ name: "petrus_deploy", arguments: { manifestFile: "no-net.json" } },
			]) {
				const res = await server.handle({ jsonrpc: "2.0", id: 20, method: "tools/call", params: args });
				expect(
					parseWith(toolResult, parseWith(obj({ result: unknown() }, { open: true }), res).result).isError,
				).toBe(true);
			}

			// Unexpected deploy answer shape when start: true.
			const badDeployServer = createPetrusMcpServer({
				caller: () => Promise.resolve({ call: () => Promise.resolve({ weird: true }) }),
				readFile,
				cwd: dir,
				version: "1",
			});
			const badDeploy = await badDeployServer.handle({
				jsonrpc: "2.0",
				id: 21,
				method: "tools/call",
				params: { name: "petrus_deploy", arguments: { workflowId: "w", pnetSource: subPnet, start: true } },
			});
			expect(
				parseWith(toolResult, parseWith(obj({ result: unknown() }, { open: true }), badDeploy).result).isError,
			).toBe(true);
		} finally {
			await host.close();
		}
	});

	test("redactSecrets ignores short secrets and truncates long text", () => {
		expect(redactSecrets("abc secret-val", ["abc", "secret-val"])).toBe("abc [redacted]");
		const long = "x".repeat(400);
		expect(redactSecrets(long, [])).toBe(`${"x".repeat(300)}…`);
	});

	test("openLocalFallbackHost wires AntigravityAgentPort, createNodeShellRunner and Unix socket IPC for Stop hook", async () => {
		const dir = makeTempDir();
		const socketPath = join(dir, "fallback.sock");
		const sqlitePath = join(dir, "fallback.sqlite");
		const agentAndShellNet = `net auto_start_wf
colour Item = "a"
place (incoming): Item
place (reviewed): Item
place (done): Item
place (failed): Item
(incoming) -x-> [review]
handler [review]
  variant ok: -x-> (reviewed)
  variant err: -x-> (failed)
(reviewed) -x-> [publish]
handler [publish]
  variant ok: -x-> (done)
  variant err: -x-> (failed)
marking initial (incoming) <- "a"
final (done), (failed)
`;
		const ls = fakeLanguageServer({ csrfToken: "tok-fallback" });
		const clock = createTestClock(3_000);
		const fallback = await openLocalFallbackHost({
			environment: readAntigravityEnvironment({
				ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
				ANTIGRAVITY_CSRF_TOKEN: "tok-fallback",
				ANTIGRAVITY_PROJECT_ID: "proj-auto",
			}),
			sqlitePath,
			socketPath,
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("fb"),
			fetch: ls.fetch,
			runCommand: fakeCommandRunner().run,
		});
		try {
			const mcp = createPetrusMcpServer({
				caller: () => Promise.resolve(fallback.caller),
				readFile,
				cwd: dir,
				version: "test",
			});
			const deployed = await mcp.handle({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "petrus_deploy",
					arguments: {
						workflowId: "auto-wf",
						pnetSource: agentAndShellNet,
						bindings: {
							review: { driver: "agent", config: { prompt: "Review {{x}}" } },
							publish: {
								driver: "shell",
								config: { command: process.execPath, args: ["-e", "console.log('ok')"] },
							},
						},
						start: true,
					},
				},
			});
			const deployText = requireDefined(
				parseWith(toolResult, parseWith(obj({ result: unknown() }, { open: true }), deployed).result).content[0],
				"deploy output",
			).text;
			const instanceId = parseWith(
				obj({ started: obj({ instanceId: int() }, { open: true }) }, { open: true }),
				JSON.parse(deployText),
			).started.instanceId;
			await fallback.host.waitUntilQuiescent(BACKGROUND_CONTEXT);

			const conv = requireDefined(ls.conversations[0], "dispatched conversation");
			const ipcClient = createPetrusClient({ socketPath });
			const hookRes = await handleStopHook(
				{ conversationId: conv.id, terminationReason: "NO_TOOL_CALL", continuationActive: false },
				ipcClient,
				{ clock, setTimer: idleTimer },
			);
			expect(hookRes).toMatchObject({ decision: "continue" });

			const op = requireDefined((await fallback.host.inbox()).pendingOps[0], "pending agent op");
			await fallback.host.settle({
				instanceId: op.instanceId,
				operationId: op.operationId,
				result: { variant: "ok", summary: "done" },
			});
			await fallback.host.waitUntilQuiescent(BACKGROUND_CONTEXT);
			expect((await fallback.host.inbox()).pendingOps).toHaveLength(0);
			const snap = requireDefined(await fallback.host.snapshot(op.instanceId), "final snapshot");
			expect(snap.inFlight).toHaveLength(0);
			expect(instanceId).toBe(op.instanceId);
		} finally {
			await fallback.close();
		}

		// Closes the opened host if binding the IPC socket fails, and supports socketless fallback too.
		let hostClosedOnSocketFailure = false;
		await expect(
			openLocalFallbackHost({
				environment: readAntigravityEnvironment({}),
				sqlitePath: join(dir, "fail.sqlite"),
				socketPath: join(dir, "fail.sock"),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("fb2"),
				fetch: ls.fetch,
				runCommand: fakeCommandRunner().run,
				openHost: async (opts) => {
					const { sqlitePath: _unused, ...rest } = opts;
					const inner = await openPetrusHost({ ...rest, storage: new MemoryStorage() });
					return {
						...inner,
						close: async () => {
							hostClosedOnSocketFailure = true;
							await inner.close();
						},
					};
				},
				openServer: () => Promise.reject(new Error("socket busy")),
			}),
		).rejects.toThrow("socket busy");
		expect(hostClosedOnSocketFailure).toBe(true);

		const socketless = await openLocalFallbackHost({
			environment: readAntigravityEnvironment({}),
			sqlitePath: join(dir, "no-sock.sqlite"),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("fb3"),
			fetch: ls.fetch,
			runCommand: fakeCommandRunner().run,
		});
		expect(socketless.ipc).toBeUndefined();
		await socketless.close();
	});
});

test("status returns the inbox when a broken instance prevents listing", async () => {
	const status = requireDefined(
		petrusTools.find((tool) => tool.name === "petrus_status"),
		"status",
	);
	const inbox = { pendingOps: [{ operationId: "approve/1" }], brokenInstances: [{ instanceId: 32 }] };
	const call = (method: string): Promise<JsonValue> =>
		method === "inbox" ? Promise.resolve(inbox) : Promise.reject(new Error("invalid record"));
	const result = await status.run(
		{},
		{ caller: () => Promise.resolve({ call }), cwd: ".", readFile: () => undefined },
	);
	expect(result).toStrictEqual({ inbox, instanceListError: "invalid record" });
});
