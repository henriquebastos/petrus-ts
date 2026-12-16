import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { describe, expect, test } from "vitest";
import { createNodeCliEnv, runBin } from "../bin/petrus.ts";
import type { CliEnv } from "../src/index.ts";
import { defaultHostPaths, jsonValueSchema, openPetrusHost, openPetrusServer, runCli } from "../src/index.ts";
import {
	createNonceSource,
	createTestClock,
	ctx,
	humanGatePnet,
	makeTempDir,
	parseWith,
	pureOrderPnet,
} from "./helpers.ts";

const runOutputSchema = obj(
	{
		viewUrl: opt(str()),
		snapshot: obj(
			{ state: obj({ marking: obj({ done: arr(jsonValueSchema) }, { open: true }) }, { open: true }) },
			{ open: true },
		),
	},
	{ open: true },
);

const snapOpsSchema = obj({ pendingOps: arr(obj({ operationId: str() }, { open: true })) }, { open: true });

function makeTestCliEnv(cwd: string, clock = createTestClock(90_000)): CliEnv {
	const paths = defaultHostPaths(cwd);
	return {
		cwd,
		defaultDbPath: paths.dbPath,
		defaultSocketPath: paths.socketPath,
		readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
		fileExists: existsSync,
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("cli"),
	};
}

describe("petrus CLI commands", () => {
	test("supports help, check, play, run --once (--view / --adapter), ui, and createNodeCliEnv", async () => {
		const dir = makeTempDir("petrus-cli-");
		const netPath = join(dir, "order.pnet");
		const playPath = join(dir, "order.play");
		writeFileSync(netPath, pureOrderPnet);
		writeFileSync(playPath, 'play order_play\nnet "./order.pnet"\nfire [finish] x = "a"\nexpect (done) == "a"\n');

		const env = makeTestCliEnv(dir);
		const help = await runCli(["--help"], env);
		expect(help.exitCode).toBe(0);
		expect(help.stdout).toContain("Usage: petrus <command>");

		const checked = await runCli(["check", "order.pnet", "--max-states", "1000"], env);
		expect(checked.exitCode).toBe(0);

		const played = await runCli(["play", "order.play"], env);
		expect(played.exitCode).toBe(0);

		const ran = await runCli(["run", "order.pnet", "--once", "--adapter", "scripted", "--view", "0"], env);
		expect(ran.exitCode).toBe(0);
		const ranJson = parseWith(runOutputSchema, JSON.parse(ran.stdout));
		expect(ranJson.viewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(ranJson.snapshot.state.marking.done).toStrictEqual(["a"]);

		const uiWithUrl = await runCli(["ui", "--url", "http://127.0.0.1:4321"], env);
		expect(uiWithUrl.exitCode).toBe(0);
		expect(uiWithUrl.stdout).toContain("http://127.0.0.1:4321");

		const uiLocal = await runCli(["ui", "--port", "0"], env);
		expect(uiLocal.exitCode).toBe(0);
		expect(uiLocal.stdout).toContain("http://127.0.0.1:");

		const daemon = await runCli(["daemon", "--port", "0"], env);
		expect(daemon.exitCode).toBe(0);
		expect(daemon.stdout).toContain('"status": "running"');

		// Verify Node composition root helper constructs valid seams
		const nodeEnv = createNodeCliEnv(dir);
		expect(nodeEnv.clock.now()).toBeGreaterThan(0);
		const cancel = nodeEnv.setTimer(() => undefined, 10_000);
		cancel();
		expect(nodeEnv.nonce()).not.toBe(nodeEnv.nonce());
		expect(nodeEnv.readFile(netPath)).toContain("net pure_order");

		// Exercise runBin helper for both stdout and stderr paths
		const outChunks: string[] = [];
		const errChunks: string[] = [];
		const okCode = await runBin(["--help"], dir, {
			writeStdout: (s) => outChunks.push(s),
			writeStderr: (s) => errChunks.push(s),
		});
		expect(okCode).toBe(0);
		expect(outChunks.join("")).toContain("Usage: petrus");

		const errCode = await runBin(["not-a-command"], dir, {
			writeStdout: (s) => outChunks.push(s),
			writeStderr: (s) => errChunks.push(s),
		});
		expect(errCode).toBe(1);
		expect(errChunks.join("")).toContain("unknown command");

		// Exercise --flag=value, --tokens, --adapter=pi fail-fast, unreachable doctor, and invalid port flag
		const withEq = await runCli(
			["run", "order.pnet", "--once", "--adapter=scripted", '--tokens={"ready":["b"]}'],
			env,
		);
		expect(withEq.exitCode).toBe(0);
		const unconfiguredPi = await runCli(["run", "order.pnet", "--once", "--adapter=pi"], env);
		expect(unconfiguredPi.exitCode).toBe(1);
		expect(unconfiguredPi.stderr).toContain("--adapter pi requires a configured Pi model/provider");
		const badPort = await runCli(["ui", "--port=notanumber"], env);
		expect(badPort.exitCode).toBe(1);
		const docUnreachable = await runCli(["doctor", "--socket", join(dir, "missing.sock")], env);
		expect(docUnreachable.exitCode).toBe(0);
		expect(JSON.parse(docUnreachable.stdout)).toMatchObject({ daemon: { reachable: false } });
	});

	test("connects to running daemon over Unix socket IPC for deploy, ps, emit, inspect, decide, abort, resolve, and doctor", async () => {
		const dir = makeTempDir("petrus-cli-ipc-");
		const netPath = join(dir, "gate.pnet");
		const manifestPath = join(dir, "workflow.toml");
		writeFileSync(netPath, humanGatePnet);
		writeFileSync(
			manifestPath,
			`
workflowId = "gate"
net = "./gate.pnet"

[bindings.approve]
driver = "human"
[bindings.approve.config]
prompt = "Approve {{x}}?"
`,
		);

		const clock = createTestClock(100_000);
		const env = makeTestCliEnv(dir, clock);
		const engine = await openPetrusHost(
			{ storage: new MemoryStorage(), clock, setTimer: clock.setTimer, nonce: createNonceSource("daemon") },
			ctx,
		);
		const server = await openPetrusServer({ host: engine, port: 0, socketPath: env.defaultSocketPath });
		try {
			const doctor = await runCli(["doctor"], env);
			expect(doctor.exitCode).toBe(0);
			expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true, daemon: { reachable: true } });

			const dep = await runCli(["deploy", "workflow.toml"], env);
			expect(dep.exitCode).toBe(0);
			const deployedJson = parseWith(
				obj({ workflowId: str(), versionId: str() }, { open: true }),
				JSON.parse(dep.stdout),
			);
			expect(JSON.parse(dep.stdout)).toMatchObject({ workflowId: "gate", created: true });

			const depStarted = await runCli(["deploy", "--start", "workflow.toml", '--tokens={"pending":["ord-3"]}'], env);
			expect(depStarted.exitCode).toBe(0);
			expect(JSON.parse(depStarted.stdout)).toMatchObject({
				deployed: { workflowId: "gate" },
				started: { workflowId: "gate" },
			});
			await engine.waitUntilQuiescent(ctx);

			const startedRes = await runCli(
				["start", "gate", "--version", deployedJson.versionId, "--tokens", '{"pending":["ord-3"]}'],
				env,
			);
			expect(startedRes.exitCode).toBe(0);
			expect(JSON.parse(startedRes.stdout)).toMatchObject({ workflowId: "gate", versionId: deployedJson.versionId });
			await engine.waitUntilQuiescent(ctx);

			const inst1 = await engine.start({ workflowId: "gate" });
			const emitRes = await runCli(
				["emit", String(inst1.instanceId), "--place", "pending", "--token", '"ord-1"', "--request-id", "req-1"],
				env,
			);
			expect(emitRes.exitCode).toBe(0);
			await engine.waitUntilQuiescent(ctx);

			const psRes = await runCli(["ps"], env);
			expect(psRes.exitCode).toBe(0);
			expect(JSON.parse(psRes.stdout)).toHaveLength(3);

			const insp = await runCli(["inspect", String(inst1.instanceId)], env);
			expect(insp.exitCode).toBe(0);
			const op1 = firstOpId(parseWith(snapOpsSchema, JSON.parse(insp.stdout)).pendingOps);

			const decideRes = await runCli(
				["decide", String(inst1.instanceId), op1, "--variant", "publish", "--note", "ship it", "--actor", "cli"],
				env,
			);
			expect(decideRes.exitCode).toBe(0);
			expect(JSON.parse(decideRes.stdout)).toStrictEqual({ accepted: true, status: "delivered" });
			await engine.waitUntilQuiescent(ctx);

			// Exercise abort + resolve on a second instance
			const inst2 = await engine.start({ workflowId: "gate" });
			await runCli(["emit", String(inst2.instanceId), "--place", "pending", "--token", '"ord-2"'], env);
			await engine.waitUntilQuiescent(ctx);
			const snap2 = await engine.snapshot(inst2.instanceId);
			const op2 = firstOpId(snap2?.pendingOps ?? []);

			const abortRes = await runCli(["abort", String(inst2.instanceId), op2], env);
			expect(abortRes.exitCode).toBe(0);
			await engine.waitUntilQuiescent(ctx);

			const resolveRes = await runCli(["resolve", String(inst2.instanceId), op2, "--variant", "hold"], env);
			expect(resolveRes.exitCode).toBe(0);
			await engine.waitUntilQuiescent(ctx);

			const afterResolve = await engine.snapshot(inst2.instanceId);
			expect(afterResolve?.state.marking).toMatchObject({ held: ["ord-2"] });

			// Unknown command, missing flag values, bad JSON before deploy mutation, and deploy --start versionId pinning.
			expect((await runCli(["unknown-cmd"], env)).exitCode).toBe(1);
			expect((await runCli(["run", "gate.pnet", "--once", "--adapter", "bad"], env)).exitCode).toBe(1);
			expect(
				(await runCli(["emit", String(inst1.instanceId), "--place", "pending", "--token", "{bad"], env)).exitCode,
			).toBe(1);
			const missingVer = await runCli(["start", "gate", "--version"], env);
			expect(missingVer.exitCode).toBe(1);
			expect(missingVer.stderr).toContain("flag --version requires a value");
			const missingTok = await runCli(["start", "gate", "--tokens"], env);
			expect(missingTok.exitCode).toBe(1);
			expect(missingTok.stderr).toContain("flag --tokens requires a value");
			const missingDoctorUrl = await runCli(["doctor", "--url"], env);
			expect(missingDoctorUrl.exitCode).toBe(1);
			expect(missingDoctorUrl.stderr).toContain("flag --url requires a value");

			const rpcCalls: { readonly method: string; readonly args: Readonly<Record<string, unknown>> }[] = [];
			const spyEnv: CliEnv = {
				...env,
				createClient: () => ({
					health: () => Promise.resolve({ ok: true }),
					call: (method, args) => {
						rpcCalls.push({ method, args });
						if (method === "deploy") {
							return Promise.resolve({ workflowId: "gate", versionId: "gate@v1-exact", created: false });
						}
						return Promise.resolve({
							instanceId: 99,
							workflowId: "gate",
							versionId: typeof args.versionId === "string" ? args.versionId : "latest",
						});
					},
				}),
			};
			const badDeployTokens = await runCli(["deploy", "workflow.toml", "--start", "--tokens", "{"], spyEnv);
			expect(badDeployTokens.exitCode).toBe(1);
			expect(rpcCalls).toStrictEqual([]);

			const pinnedDeploy = await runCli(["deploy", "workflow.toml", "--start"], spyEnv);
			expect(pinnedDeploy.exitCode).toBe(0);
			expect(rpcCalls.map((c) => c.method)).toStrictEqual(["deploy", "start"]);
			expect(rpcCalls[1]?.args).toMatchObject({ workflowId: "gate", versionId: "gate@v1-exact" });
		} finally {
			await server.close();
			await engine.close(ctx);
		}
	});
});

function firstOpId(ops: readonly { readonly operationId: string }[]): string {
	const id = ops[0]?.operationId;
	expect(id).toBeTruthy();
	return id ?? "";
}
