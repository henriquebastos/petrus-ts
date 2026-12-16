import type { TaskId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { bool, compile, nullable, num, obj, str } from "@earendil-works/pi-schema";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import { definitionOrder, placeId, transitionId } from "@petrus/petri-net";
import type { ColourSet, Net, Place } from "@petrus/petri-net";
import type { Execution, HandlerTransition } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { describe, expect, onTestFinished, test } from "vitest";
import type { ArtifactId, ArtifactStore, ShellCommand, ShellOutputValue, ShellRunner } from "../src/index.ts";
import {
	artifactId,
	bindLoweredNet,
	createArtifactStore,
	createDefaultDriverRegistry,
	DEFAULT_SHELL_MAX_INLINE_BYTES,
	delayDriver,
	getArtifact,
	listPendingOps,
	operationId,
	putArtifactInTx,
	shellDriver,
} from "../src/index.ts";
import { context, createClock, createDisk, createRuntimeDisk } from "./disk.ts";

const shellPnet = `
net ci_runner

colour Job = "ok-job" | "fail-job" | "timeout-job" | "json-job"

place (queued): Job
place (passed): Job
place (failed): Job
place (timed_out): Job
place (cancelled): Job

(queued) -x-> [run_ci]
handler [run_ci]
  variant ok: -x-> (passed)
  variant fail: -x-> (failed)
  variant timeout: -x-> (timed_out)
  variant aborted: -x-> (cancelled)
`;

const delayPnet = `
net cooldown

colour Tick = "t1"

place (start): Tick
place (ready): Tick

(start) -x-> [wait_step]
handler [wait_step]
  variant done: -x-> (ready)
`;

const anyColour: ColourSet = { name: "any", contains: () => true };

const shellOutputValidator = compile(
	obj({
		exitCode: nullable(num()),
		output: str(),
		truncated: bool(),
		droppedBytes: num(),
		droppedLines: num(),
		artifactId: str(),
	}),
);

function parseShellOutput(token: unknown): ShellOutputValue {
	const parsed = shellOutputValidator.validate(token);
	if (!parsed.ok) {
		throw new Error("expected ShellOutputValue token");
	}
	return { ...parsed.value, artifactId: artifactId(parsed.value.artifactId) };
}

describe("shell driver and ArtifactStore", () => {
	test("maps exit code 0, non-zero, timeout, and JSON stdout to declared variants and archives full output", async () => {
		const parsed = readNet(shellPnet);
		if (!parsed.ok) {
			throw new Error("invalid shell pnet");
		}
		const seen: ShellCommand[] = [];
		const runner: ShellRunner = {
			run: (command) => {
				seen.push(command);
				if (command.args[0] === "ok-job") {
					return Promise.resolve({ exitCode: 0, stdout: "all tests green", stderr: "" });
				}
				if (command.args[0] === "fail-job") {
					return Promise.resolve({ exitCode: 1, stdout: "assertion failed", stderr: "boom" });
				}
				return Promise.resolve({ exitCode: null, stdout: "", stderr: "killed", timedOut: true });
			},
		};
		const clock = createClock(100);
		const bound = bindLoweredNet(
			parsed.value,
			{
				run_ci: {
					driver: "shell",
					config: {
						command: "pnpm",
						args: ["{{x}}"],
						cwd: "/repo/{{x}}",
						env: { CI: "true" },
						envAllowlist: ["CI"],
						timeoutMs: 5_000,
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock, shellRunner: runner },
		);
		const runtime = createRuntime({
			name: "shell-basic",
			nonce: "s1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 20,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, settle } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue(
			{ requestId: "jobs", tokens: { [placeId("queued")]: ["ok-job", "fail-job", "timeout-job"] } },
			context,
		);
		await settle();

		expect(seen).toHaveLength(3);
		expect(seen[0]?.cwd).toBe("/repo/ok-job");
		expect(seen[0]?.env).toStrictEqual({ CI: "true" });
		expect((await instance.state(context)).marking).toStrictEqual({
			[placeId("passed")]: ["ok-job"],
			[placeId("failed")]: ["fail-job"],
			[placeId("timed_out")]: ["timeout-job"],
		});
		expect(await listPendingOps(harness, convId, context)).toStrictEqual([]);
		expect(disk.reports()).toStrictEqual([]);
	});

	test("bounds inline output with boundOutput at 64 KiB and stores full untruncated output in ArtifactStore", async () => {
		const inputPlace: Place = { id: placeId("in"), colourSet: anyColour };
		const outPlace: Place = { id: placeId("out"), colourSet: anyColour };
		const transition: HandlerTransition = {
			id: transitionId("big_cmd"),
			variables: { x: anyColour },
			guard: () => true,
			inputs: [{ place: inputPlace, variables: ["x"] }],
			variants: {
				ok: {
					value: anyColour,
					outputs: [{ place: outPlace, expression: (_binding, value) => [value] }],
				},
			},
		};
		const bigLine = "a".repeat(200);
		const fullStdout = Array.from({ length: 500 }, (_, i) => `line-${String(i)}:${bigLine}`).join("\n");
		expect(Buffer.byteLength(fullStdout, "utf8")).toBeGreaterThan(DEFAULT_SHELL_MAX_INLINE_BYTES);

		const clock = createClock(500);
		const exec = shellDriver.bind(
			transition,
			{ command: "cat", args: ["huge.log"] },
			{
				namespace: "shell-big",
				clock,
				shellRunner: {
					run: () => Promise.resolve({ exitCode: 0, stdout: fullStdout, stderr: "" }),
				},
			},
		);
		const net: Net = { places: [inputPlace, outPlace], transitions: [] };
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "shell-big",
					nonce,
					net,
					executions: [exec],
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const proc1 = await disk.open();
		const convId = (await proc1.harness.root(context)).id;
		await runtime()
			.instance(proc1.harness, convId)
			.enqueue({ requestId: "big-1", tokens: { [inputPlace.id]: ["run"] } }, context);
		await proc1.settle();
		const state = await runtime().instance(proc1.harness, convId).state(context);
		const value = parseShellOutput(state.marking[outPlace.id]?.[0]);
		expect(value.exitCode).toBe(0);
		expect(value.truncated).toBe(true);
		expect(value.droppedBytes).toBeGreaterThan(0);
		expect(Buffer.byteLength(value.output, "utf8")).toBeLessThanOrEqual(DEFAULT_SHELL_MAX_INLINE_BYTES);
		await proc1.harness.close(context);

		// Full output survives process reopen in ArtifactStore.
		const proc2 = await disk.open();
		onTestFinished(() => proc2.harness.close(context));
		const artifact = await getArtifact(proc2.harness, convId, value.artifactId, context);
		expect(artifact?.content).toBe(fullStdout);
		expect(artifact?.metadata).toMatchObject({ exitCode: 0, truncated: true });
		await verifyStandaloneArtifactStore(proc2.harness, convId);
	});

	test("handles shell bind validation, stderr-only output, non-zero without fail variant, JSON errors, and runner throws", async () => {
		const strictNumber: ColourSet = { name: "num", contains: (token) => typeof token === "number" };
		const inputPlace: Place = { id: placeId("in"), colourSet: anyColour };
		const outPlace: Place = { id: placeId("out"), colourSet: anyColour };
		const okOnly: HandlerTransition = {
			id: transitionId("cmd"),
			variables: { x: anyColour },
			guard: () => true,
			inputs: [{ place: inputPlace, variables: ["x"] }],
			variants: {
				ok: { value: anyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] },
			},
		};
		const clock = createClock(0);
		const noopRunner: ShellRunner = { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "warn" }) };

		expect(() =>
			shellDriver.bind(
				okOnly,
				{ command: "echo", okVariant: "missing" },
				{ namespace: "s", clock, shellRunner: noopRunner },
			),
		).toThrow('shell ok variant "missing" is not declared');
		expect(() =>
			shellDriver.bind(
				okOnly,
				{ command: "echo", failVariant: "missing" },
				{ namespace: "s", clock, shellRunner: noopRunner },
			),
		).toThrow('shell fail variant "missing" is not declared');

		// Variant accepting neither ShellOutputValue nor null ends failed clearly (on its own input place so it actually runs!).
		const badInputPlace: Place = { id: placeId("bad_in"), colourSet: anyColour };
		const badValueTransition: HandlerTransition = {
			...okOnly,
			id: transitionId("bad_val"),
			inputs: [{ place: badInputPlace, variables: ["x"] }],
			variants: { ok: { value: strictNumber, outputs: [] } },
		};
		let badRunnerCalls = 0;
		const badExec = shellDriver.bind(
			badValueTransition,
			{ command: "echo" },
			{
				namespace: "s-bad",
				clock,
				shellRunner: {
					run: () => {
						badRunnerCalls += 1;
						return Promise.resolve({ exitCode: 0, stdout: "", stderr: "warn" });
					},
				},
			},
		);

		// Non-zero exit without fail variant ends failed; invalid JSON stdout faults; runner throw faults.
		const failRunner: ShellRunner = {
			run: (cmd) => {
				if (cmd.binding.x === "bad-json") {
					return Promise.resolve({ exitCode: 0, stdout: "{not-json", stderr: "" });
				}
				if (cmd.binding.x === "bad-shape") {
					return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ wrong: 1 }), stderr: "" });
				}
				if (cmd.binding.x === "crash") {
					return Promise.reject(new Error("spawn ENOENT"));
				}
				return Promise.resolve({ exitCode: 2, stdout: "", stderr: "failed" });
			},
		};
		const okExec = shellDriver.bind(
			okOnly,
			{ command: "run", parseJsonStdout: true },
			{ namespace: "s-err", clock, shellRunner: failRunner },
		);
		const net: Net = { places: [inputPlace, badInputPlace, outPlace], transitions: [] };
		const runtime = createRuntime({
			name: "shell-errors",
			nonce: "s4",
			net,
			executions: [okExec, badExec],
			policy: definitionOrder,
			clock,
			startLimit: 20,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, settle } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		await runtime.instance(harness, convId).enqueue(
			{
				requestId: "errs",
				tokens: {
					[inputPlace.id]: ["bad-json", "bad-shape", "crash", "nonzero"],
					[badInputPlace.id]: ["incompat-ok"],
				},
			},
			context,
		);
		await settle();
		expect(badRunnerCalls).toBe(1);
		// All 5 failing/faulting executions stay unresolved without crashing the Harness.
		expect(await runtime.instance(harness, convId).inFlight(context)).toHaveLength(5);
	});

	test("caps parseJsonStdout values at maxInlineBytes (1d), archives malformed JSON (2d), and uses putInTx storedId (2e)", async () => {
		const inputPlace: Place = { id: placeId("in"), colourSet: anyColour };
		const okPlace: Place = { id: placeId("ok"), colourSet: anyColour };
		const failPlace: Place = { id: placeId("fail"), colourSet: anyColour };
		const transition: HandlerTransition = {
			id: transitionId("json_cmd"),
			variables: { x: anyColour },
			guard: () => true,
			inputs: [{ place: inputPlace, variables: ["x"] }],
			variants: {
				ok: { value: anyColour, outputs: [{ place: okPlace, expression: (_b, v) => [v] }] },
				fail: { value: anyColour, outputs: [{ place: failPlace, expression: (_b, v) => [v] }] },
			},
		};
		const hugePayload = "x".repeat(70_000);
		const hugeJson = JSON.stringify({ variant: "ok", value: hugePayload });
		const malformedStdout = "{not valid json";
		const nestedObjValue = { nested: { flag: true }, items: [1, "a"] };
		const nestedObjJson = JSON.stringify({ variant: "ok", value: nestedObjValue });
		// 2c + 3a: 5,000 × `1e14` is ~25 KiB raw JSON (under 64 KiB!) but serializes to ~80 KiB (above 64 KiB cap!).
		const expandedNumbersJson = `{"variant":"ok","value":[${Array.from({ length: 5_000 }, () => "1e14").join(",")}]}`;

		const clock = createClock(100);
		class CustomArtifactStore implements ArtifactStore {
			#prefix = "custom-art";
			#counter = 0;
			put(): Promise<ArtifactId> {
				return Promise.resolve(artifactId("unused"));
			}
			get(): Promise<undefined> {
				return Promise.resolve(undefined);
			}
			putInTx(
				tx: Parameters<ArtifactStore["putInTx"]>[0],
				convId: Parameters<ArtifactStore["putInTx"]>[1],
				artifact: Parameters<ArtifactStore["putInTx"]>[2],
			): Promise<ArtifactId> {
				this.#counter += 1;
				const storedId = artifactId(`${this.#prefix}-${String(this.#counter)}`);
				return putArtifactInTx(tx, convId, { ...artifact, id: storedId });
			}
		}
		const customStore = new CustomArtifactStore();
		const stdoutByJob: Record<string, string> = {
			huge: hugeJson,
			bad: malformedStdout,
			nested: nestedObjJson,
			expanded: expandedNumbersJson,
		};
		const exec = shellDriver.bind(
			transition,
			{ command: "emit", parseJsonStdout: true },
			{
				namespace: "shell-json-cap",
				clock,
				artifacts: customStore,
				shellRunner: {
					run: (cmd) =>
						Promise.resolve({
							exitCode: 0,
							stdout:
								typeof cmd.binding.x === "string"
									? (stdoutByJob[cmd.binding.x] ?? malformedStdout)
									: malformedStdout,
							stderr: "",
						}),
				},
			},
		);
		const runtime = createRuntime({
			name: "shell-json-cap",
			nonce: "s-cap",
			net: { places: [inputPlace, okPlace, failPlace], transitions: [] },
			executions: [exec],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, settle } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;

		await runtime
			.instance(harness, convId)
			.enqueue({ requestId: "cap", tokens: { [inputPlace.id]: ["huge", "bad", "nested", "expanded"] } }, context);
		await settle();

		const state = await runtime.instance(harness, convId).state(context);
		expect(state.marking[okPlace.id]).toStrictEqual([nestedObjValue]);
		const failed = (state.marking[failPlace.id] ?? []).map(parseShellOutput);
		expect(failed).toHaveLength(3);
		await assertArchivedOutputs(harness, convId, failed, new Set([hugeJson, malformedStdout, expandedNumbersJson]));
		expect(disk.reports()).toStrictEqual([]);
	});

	test("preserves archived artifact and ends failed on incompatible fail colour set (2d, 3f, 3g) and passes instanceId to ShellRunner (2i)", async () => {
		const numOnly: ColourSet = { name: "num", contains: (token) => typeof token === "number" };
		const inPlace: Place = { id: placeId("in"), colourSet: anyColour };
		const outPlace: Place = { id: placeId("out"), colourSet: anyColour };
		const longFailVariant = "f".repeat(300);
		const badFailTransition: HandlerTransition = {
			id: transitionId("bad_fail"),
			variables: { x: anyColour },
			guard: () => true,
			inputs: [{ place: inPlace, variables: ["x"] }],
			variants: {
				ok: { value: anyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] },
				[longFailVariant]: { value: numOnly, outputs: [] },
			},
		};
		const clock = createClock(0);
		const seenInstances: number[] = [];
		const longErr = "e".repeat(300);
		const exec = shellDriver.bind(
			badFailTransition,
			{ command: "run", parseJsonStdout: true, failVariant: longFailVariant },
			{
				namespace: "shell-incompat-fail",
				clock,
				shellRunner: {
					run: (cmd) => {
						seenInstances.push(cmd.instanceId);
						return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ variant: longErr }), stderr: "" });
					},
				},
			},
		);
		const capturedTaskIds: TaskId[] = [];
		const trackedExec: Execution = {
			...exec,
			launch: async (tx, input, owner) => {
				const id = await exec.launch(tx, input, owner);
				capturedTaskIds.push(id);
				return id;
			},
		};
		const runtime = createRuntime({
			name: "shell-incompat-fail",
			nonce: "sif-1",
			net: { places: [inPlace, outPlace], transitions: [] },
			executions: [trackedExec],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, settle } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convA = (await harness.root(context)).id;
		const convB = (await harness.createConversation({ ownership: { kind: "ownerless" } }, context)).id;

		await runtime.instance(harness, convA).enqueue({ requestId: "a1", tokens: { [inPlace.id]: ["x"] } }, context);
		await runtime.instance(harness, convB).enqueue({ requestId: "b1", tokens: { [inPlace.id]: ["x"] } }, context);
		await settle();

		// 2i: ShellRunner receives distinct ConversationId per instance.
		expect(seenInstances).toStrictEqual([convA, convB]);
		// 2d, 3a & 3g: Artifact committed, worker ended "failed" with { artifactId } detail and bounded message <= 128 chars.
		const archivedA = await getArtifact(harness, convA, artifactId("shell:bad_fail/1:output"), context);
		expect(archivedA?.content).toBe(JSON.stringify({ variant: longErr }));
		await assertFailedShellTasks(harness, capturedTaskIds, "shell:bad_fail/1:output");
		expect(disk.reports()).toStrictEqual([]);
		await verifyThrowingPredicateFailsTaskInsteadOfFailVariant();
		await verifyDeepNestedJsonStdoutAndGetterResult();
		await verifyThirtyDayShellTimeoutSurvives32BitTimerClamping();
		await verifyShellRedactsSecretsFromOutputAndArtifacts();
	});

	test("caps maxInlineBytes at 64 KiB, filters config.env via envAllowlist, and enforces hard deadline across synchronous runner startup", async () => {
		const parsed = readNet(shellPnet);
		if (!parsed.ok) {
			throw new Error("invalid shell pnet");
		}
		const handler = parsed.value.handlers[0];
		if (handler === undefined) {
			throw new Error("expected run_ci handler");
		}
		const clock = createClock(0);
		// Rejects maxInlineBytes above the 64 KiB cap in schema validation.
		expect(() =>
			shellDriver.bind(
				handler,
				{ command: "echo", maxInlineBytes: DEFAULT_SHELL_MAX_INLINE_BYTES + 1 },
				{
					namespace: "shell-cap",
					clock,
					shellRunner: { run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }) },
				},
			),
		).toThrow("invalid shell driver config for run_ci");

		// Verifies envAllowlist filters config.env and synchronous runner startup does not extend hard timeoutMs.
		const observedEnvs: (Readonly<Record<string, string>> | undefined)[] = [];
		let capturedSignal: AbortSignal | undefined;
		let notifySlowStarted = (): void => undefined;
		const slowStarted = new Promise<void>((resolve) => {
			notifySlowStarted = resolve;
		});
		const runner: ShellRunner = {
			run: (command) => {
				observedEnvs.push(command.env);
				if (command.args[0] === "ok-job") {
					return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
				}
				// Synchronously burn 600ms of the 1_000ms budget before returning a pending promise.
				clock.moveTo(600);
				capturedSignal = command.signal;
				notifySlowStarted();
				return new Promise((_resolve, reject) => {
					command.signal.addEventListener("abort", () => {
						reject(new Error(String(command.signal.reason)));
					});
				});
			},
		};
		const bound = bindLoweredNet(
			parsed.value,
			{
				run_ci: {
					driver: "shell",
					config: {
						command: "check",
						args: ["{{x}}"],
						env: { SAFE: "allowed", SECRET: "dropped" },
						envAllowlist: ["SAFE"],
						timeoutMs: 1_000,
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock, shellRunner: runner },
		);
		const runtime = createRuntime({
			name: "shell-allowlist-startup",
			nonce: "sas-1",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		await instance.enqueue({ requestId: "e1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
		await runReady();
		expect(observedEnvs).toStrictEqual([{ SAFE: "allowed" }]);
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("passed")]: ["ok-job"] });
		await verifyFailClosedEnvAllowlistDefault(parsed.value);

		// Now enqueue a command whose synchronous startup advances clock to 600; deadline must fire at 1_000 (NOT 1_600)!
		await instance.enqueue({ requestId: "e2", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
		const running = runReady();
		await slowStarted;
		expect(clock.now()).toBe(600);
		expect(capturedSignal).toBeDefined();
		expect(capturedSignal?.aborted).toBe(false);

		clock.moveTo(1_000);
		await running;
		expect(capturedSignal).toMatchObject({ aborted: true, reason: "timeout" });
		expect((await instance.state(context)).marking).toStrictEqual({
			[placeId("passed")]: ["ok-job"],
			[placeId("timed_out")]: ["timeout-job"],
		});
		expect(disk.reports()).toStrictEqual([]);

		// If command preparation already exhausted timeoutMs (deadlineAt - now() <= 0), runner.run must NOT be called!
		await verifyShellSkipsRunnerWhenDeadlineAlreadyElapsed(parsed.value);
	});

	test("supports parseJsonStdout, timer-driven timeout, and AbortSignal cancellation", async () => {
		const parsed = readNet(shellPnet);
		if (!parsed.ok) {
			throw new Error("invalid shell pnet");
		}
		const clock = createClock(0);
		let capturedSignal: AbortSignal | undefined;
		const runner: ShellRunner = {
			run: (command) => {
				if (command.args[0] === "json-job") {
					return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ variant: "ok" }), stderr: "" });
				}
				capturedSignal = command.signal;
				return new Promise((_resolve, reject) => {
					command.signal.addEventListener("abort", () => {
						reject(new Error(String(command.signal.reason)));
					});
				});
			},
		};
		const bound = bindLoweredNet(
			parsed.value,
			{
				run_ci: {
					driver: "shell",
					config: {
						command: "check",
						args: ["{{x}}"],
						timeoutMs: 2_000,
						parseJsonStdout: true,
						abortVariant: "aborted",
					},
				},
			},
			createDefaultDriverRegistry(),
			{ clock, shellRunner: runner },
		);
		const runtime = createRuntime({
			name: "shell-json-timeout",
			nonce: "s3",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);

		// JSON stdout routes to declared variant.
		await instance.enqueue({ requestId: "j1", tokens: { [placeId("queued")]: ["json-job"] } }, context);
		await runReady();
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("passed")]: ["json-job"] });

		// Hanging command times out via runtime.setTimer when clock advances!
		await instance.enqueue({ requestId: "j2", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
		const runningPromise = runReady();
		await new Promise((resolve) => {
			setImmediate(resolve);
		});
		expect(capturedSignal?.aborted).toBe(false);
		clock.moveTo(2_000);
		await runningPromise;
		expect(capturedSignal?.aborted).toBe(true);
		expect((await instance.state(context)).marking).toStrictEqual({
			[placeId("passed")]: ["json-job"],
			[placeId("timed_out")]: ["timeout-job"],
		});

		// Hanging command aborted via instance.abort cancels signal and routes to abortVariant.
		await verifyShellAbort(instance, runReady);
		expect(disk.reports()).toStrictEqual([]);
	});

	test("enforces hard deadlines on unresponsive runners and late timers (9-2)", async () => {
		const parsed = readNet(shellPnet);
		if (!parsed.ok) {
			throw new Error("invalid shell pnet");
		}
		await verifyUnresponsiveShellRunnerDeadline(parsed.value);
		await verifyDelayedTimerShellStillTimesOut(parsed.value);
	});
});

async function assertFailedShellTasks(
	harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"],
	taskIds: readonly TaskId[],
	expectedArtifactId: string,
): Promise<void> {
	expect(taskIds).toHaveLength(2);
	for (const taskId of taskIds) {
		assertOneFailedShellTask(await harness.getTask(taskId, context), expectedArtifactId);
	}
}

function assertOneFailedShellTask(
	task: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"]["getTask"]>>,
	expectedArtifactId: string,
): void {
	if (task?.state.status !== "terminal" || task.state.outcome.status !== "failed") {
		throw new Error("expected terminal failed shell task");
	}
	expect(task.state.outcome.error.detail).toStrictEqual({ artifactId: expectedArtifactId });
	expect(task.state.outcome.error.message).toHaveLength(128);
	expect(task.state.outcome.error.message.endsWith("...")).toBe(true);
}

async function assertArchivedOutputs(
	harness: Parameters<typeof getArtifact>[0],
	convId: Parameters<typeof getArtifact>[1],
	failed: readonly ShellOutputValue[],
	expectedContents: ReadonlySet<string>,
): Promise<void> {
	const found = new Set<string>();
	for (const item of failed) {
		expect(item.artifactId).toMatch(/^custom-art-/);
		expect(Buffer.byteLength(item.output, "utf8")).toBeLessThanOrEqual(DEFAULT_SHELL_MAX_INLINE_BYTES);
		const archived = await getArtifact(harness, convId, item.artifactId, context);
		if (archived !== undefined) {
			found.add(archived.content);
		}
	}
	expect(found).toStrictEqual(expectedContents);
}

async function verifyStandaloneArtifactStore(
	harness: Parameters<typeof createArtifactStore>[0],
	convId: Parameters<ReturnType<typeof createArtifactStore>["put"]>[0],
): Promise<void> {
	const store = createArtifactStore(harness);
	const diffId = artifactId("diff:1");
	const id = await store.put(
		convId,
		{ id: diffId, kind: "diff", content: "--- a\n+++ b", metadata: { files: 1 }, createdAt: 500 },
		context,
	);
	expect(id).toBe(diffId);
	expect((await store.get(convId, diffId, context))?.metadata).toStrictEqual({ files: 1 });
	await store.put(convId, { id: diffId, kind: "diff", content: "updated", createdAt: 600 }, context);
	const updated = await store.get(convId, diffId, context);
	expect(updated?.content).toBe("updated");
	expect(updated?.metadata).toBeUndefined();
	await expect(
		store.put(convId, { id: artifactId(""), kind: "diff", content: "", createdAt: 500 }, context),
	).rejects.toThrow("artifact id must be non-empty");
	// Compile-time brand guard: OperationId must NOT be accepted where ArtifactId is required!
	const wrongOpId = operationId("run_ci/1");
	// @ts-expect-error -- OperationId must not be accepted where ArtifactId is required
	const _unusedBrandGuard: () => Promise<unknown> = () => getArtifact(harness, convId, wrongOpId, context);
	expect(_unusedBrandGuard).toBeTypeOf("function");
}

async function verifyShellAbort(
	instance: ReturnType<ReturnType<typeof createRuntime>["instance"]>,
	runReady: () => Promise<void>,
): Promise<void> {
	await instance.enqueue({ requestId: "j3", tokens: { [placeId("queued")]: ["fail-job"] } }, context);
	const abortRunPromise = runReady();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	const inFlight = await instance.inFlight(context);
	expect(inFlight).toHaveLength(1);
	const opId = inFlight[0]?.id ?? "";
	await instance.abort(opId, context);
	await abortRunPromise;
	expect((await instance.state(context)).marking).toStrictEqual({
		[placeId("passed")]: ["json-job"],
		[placeId("timed_out")]: ["timeout-job"],
		[placeId("cancelled")]: ["fail-job"],
	});
}

async function verifyUnresponsiveShellRunnerDeadline(lowered: LoweredNet): Promise<void> {
	const clock = createClock(0);
	const unresponsiveRunner: ShellRunner = {
		// Ignores AbortSignal and never settles.
		run: () => new Promise(() => undefined),
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "hang", timeoutMs: 2_000, abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock, shellRunner: unresponsiveRunner },
	);
	const runtime = createRuntime({
		name: "shell-unresponsive",
		nonce: "su-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	const instance = runtime.instance(harness, convId);

	// 1. Timeout resolves cleanly even though runner ignores AbortSignal.
	await instance.enqueue({ requestId: "u-to", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const toPromise = runReady();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	clock.moveTo(2_000);
	clock.moveTo(2_200);
	await toPromise;
	expect((await instance.state(context)).marking).toStrictEqual({ [placeId("timed_out")]: ["timeout-job"] });

	// 2. Abort waits up to killGraceMs (default 200ms) and then abandons cleanly even though runner ignores AbortSignal.
	await instance.enqueue({ requestId: "u-ab", tokens: { [placeId("queued")]: ["fail-job"] } }, context);
	const abPromise = runReady();
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	const opId = (await instance.inFlight(context))[0]?.id ?? "";
	const abortPromise = instance.abort(opId, context);
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	clock.moveTo(2_400);
	await abortPromise;
	await abPromise;
	expect((await instance.state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
		[placeId("cancelled")]: ["fail-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
	await verifyShellAbortWaitsKillGraceBeforeReleasingBusy(lowered);
}

async function verifyDelayedTimerShellStillTimesOut(lowered: LoweredNet): Promise<void> {
	const baseClock = createClock(0);
	let skewMs = 0;
	const skewedClock = {
		...baseClock,
		now: () => baseClock.now() + skewMs,
	};
	const lateSuccessRunner: ShellRunner = {
		run: () => {
			// Advance clock past deadline WITHOUT firing the timer before resolving exitCode 0!
			skewMs = 5_000;
			return Promise.resolve({ exitCode: 0, stdout: "late success", stderr: "" });
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "late", timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{ clock: skewedClock, shellRunner: lateSuccessRunner },
	);
	const runtime = createRuntime({
		name: "shell-late-timer",
		nonce: "slt-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: skewedClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], skewedClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "lt1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["ok-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

describe("delay driver", () => {
	test("sleeps natively until clock.now() + delayMs, survives reopen, and does not write PendingOpsDoc", async () => {
		const parsed = readNet(delayPnet);
		if (!parsed.ok) {
			throw new Error("invalid delay pnet");
		}
		const clock = createClock(1_000);
		const bound = bindLoweredNet(
			parsed.value,
			{ wait_step: { driver: "delay", config: { delayMs: 2_500 } } },
			createDefaultDriverRegistry(),
			{ clock },
		);
		const { disk, runtime } = createRuntimeDisk(
			(nonce) =>
				createRuntime({
					name: "delay-basic",
					nonce,
					net: bound.net,
					executions: bound.executions,
					policy: definitionOrder,
					clock,
					startLimit: 10,
				}),
			clock,
		);
		const proc1 = await disk.open();
		const convId = (await proc1.harness.root(context)).id;
		await runtime()
			.instance(proc1.harness, convId)
			.enqueue({ requestId: "t1", tokens: { [placeId("start")]: ["t1"] } }, context);
		await proc1.runReady();
		expect(proc1.harness.wake()).toStrictEqual({ active: false, at: 3_500 });
		expect(await listPendingOps(proc1.harness, convId, context)).toStrictEqual([]);
		await proc1.harness.close(context);

		// Reopen before deadline with a fresh runtime + unique nonce, then advance clock to exact deadline.
		const proc2 = await disk.open();
		onTestFinished(() => proc2.harness.close(context));
		clock.moveTo(3_499);
		await proc2.runReady();
		expect(
			(await runtime().instance(proc2.harness, convId).state(context)).marking[placeId("ready")],
		).toBeUndefined();

		clock.moveTo(3_500);
		await proc2.runReady();
		expect((await runtime().instance(proc2.harness, convId).state(context)).marking).toStrictEqual({
			[placeId("ready")]: ["t1"],
		});
		expect(disk.reports()).toStrictEqual([]);
	});

	test("supports single-variant auto-resolution, explicit variant, abort handling, and rejects ambiguous multi-variant config", async () => {
		const multi: HandlerTransition = {
			id: transitionId("multi"),
			variables: {},
			guard: () => true,
			inputs: [],
			variants: {
				a: { value: anyColour, outputs: [] },
				b: { value: anyColour, outputs: [] },
			},
		};
		expect(() => delayDriver.bind(multi, { delayMs: 10 }, { namespace: "ns", clock: createClock() })).toThrow(
			"delay driver requires config.variant when transition has multiple variants",
		);

		const singleNet = readNet(`
net delay_variants
colour Tick = "t1" | "t2"
place (in_p): Tick
place (elapsed_p): Tick
place (aborted_p): Tick
(in_p) -x-> [pause]
handler [pause]
  variant elapsed: -x-> (elapsed_p)
  variant aborted: -x-> (aborted_p)
`);
		const soleNet = readNet(`
net delay_sole
colour Tick = "t1"
place (in_p): Tick
place (out_p): Tick
(in_p) -x-> [sole]
handler [sole]
  variant elapsed: -x-> (out_p)
`);
		if (!singleNet.ok || !soleNet.ok) {
			throw new Error("invalid delay nets");
		}
		const clock = createClock(0);
		// Single non-"done" variant resolves automatically.
		const soleBound = bindLoweredNet(
			soleNet.value,
			{ sole: { driver: "delay", config: { delayMs: 0 } } },
			createDefaultDriverRegistry(),
			{ clock },
		);
		expect(soleBound.executions).toHaveLength(1);

		// Multi-variant with explicit variant + abortVariant handles abort cleanly.
		const bound = bindLoweredNet(
			singleNet.value,
			{ pause: { driver: "delay", config: { delayMs: 10_000, variant: "elapsed", abortVariant: "aborted" } } },
			createDefaultDriverRegistry(),
			{ clock },
		);
		const runtime = createRuntime({
			name: "delay-abort",
			nonce: "d2",
			net: bound.net,
			executions: bound.executions,
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const disk = createDisk([runtime.extension], clock);
		const { harness, runReady } = await disk.open();
		onTestFinished(() => harness.close(context));
		const convId = (await harness.root(context)).id;
		const instance = runtime.instance(harness, convId);
		await instance.enqueue({ requestId: "ab", tokens: { [placeId("in_p")]: ["t1"] } }, context);
		await runReady();
		const opId = (await instance.inFlight(context))[0]?.id ?? "";
		expect(await instance.abort(opId, context)).toBe("marked");
		await runReady();
		expect((await instance.state(context)).marking).toStrictEqual({ [placeId("aborted_p")]: ["t1"] });
		expect(disk.reports()).toStrictEqual([]);
		await verifyDelayPersistsVariantAndAbortAcrossReopen(singleNet.value);
	});
});

async function verifyDelayPersistsVariantAndAbortAcrossReopen(lowered: LoweredNet): Promise<void> {
	// 2d: Reopening a sleeping delay task with a changed variant or removed abortVariant must use the snapshotted values!
	const clock = createClock(0);
	const backing = new MemoryStorage();
	const bound1 = bindLoweredNet(
		lowered,
		{ pause: { driver: "delay", config: { delayMs: 5_000, variant: "elapsed", abortVariant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const rt1 = createRuntime({
		name: "delay-reopen-snap",
		nonce: "drs-1",
		net: bound1.net,
		executions: bound1.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk1 = createDisk([rt1.extension], clock, backing);
	const proc1 = await disk1.open();
	const convId = (await proc1.harness.root(context)).id;
	await rt1
		.instance(proc1.harness, convId)
		.enqueue({ requestId: "dr-1", tokens: { [placeId("in_p")]: ["t1", "t2"] } }, context);
	await proc1.runReady();
	const inFlightBefore = await rt1.instance(proc1.harness, convId).inFlight(context);
	expect(inFlightBefore).toHaveLength(2);
	const abortOpId = inFlightBefore[0]?.id;
	if (abortOpId === undefined) {
		throw new Error("expected in-flight delay op");
	}
	await proc1.harness.close(context);

	// Reopen with variant changed from "elapsed" -> "aborted" AND abortVariant removed!
	const bound2 = bindLoweredNet(
		lowered,
		{ pause: { driver: "delay", config: { delayMs: 5_000, variant: "aborted" } } },
		createDefaultDriverRegistry(),
		{ clock },
	);
	const rt2 = createRuntime({
		name: "delay-reopen-snap",
		nonce: "drs-2",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk2 = createDisk([rt2.extension], clock, backing);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	const inst2 = rt2.instance(proc2.harness, convId);
	// Abort first token -> must still use snapshotted abortVariant ("aborted") and release :busy!
	expect(await inst2.abort(abortOpId, context)).toBe("marked");
	await proc2.runReady();
	// Advance past delay for second token -> must still complete with snapshotted variant ("elapsed")!
	clock.moveTo(5_000);
	await proc2.runReady();
	expect((await inst2.state(context)).marking).toStrictEqual({
		[placeId("aborted_p")]: ["t1"],
		[placeId("elapsed_p")]: ["t2"],
	});
	expect(disk1.reports()).toStrictEqual([]);
	expect(disk2.reports()).toStrictEqual([]);
}

async function verifyShellSkipsRunnerWhenDeadlineAlreadyElapsed(lowered: LoweredNet): Promise<void> {
	const harnessClock = createClock(0);
	let driverNowCalls = 0;
	const steppingClock = {
		now: (): number => {
			driverNowCalls += 1;
			return driverNowCalls === 1 ? 0 : 2_000;
		},
	};
	let runnerCalls = 0;
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "check", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock: steppingClock,
			shellRunner: {
				run: () => {
					runnerCalls += 1;
					return Promise.resolve({ exitCode: 0, stdout: "should not run", stderr: "" });
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-elapsed-before-run",
		nonce: "sebr-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: harnessClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], harnessClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "el-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	await runReady();
	expect(runnerCalls).toBe(0);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);

	// Also verify advancing clock past deadlineAt DURING setTimer registration prevents runner.run from executing!
	const baseClock = createClock(0);
	const advancingTimerClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				baseClock.moveTo(2_000);
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let timerAdvanceRunnerCalls = 0;
	const bound2 = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "check", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock: advancingTimerClock,
			shellRunner: {
				run: () => {
					timerAdvanceRunnerCalls += 1;
					return Promise.resolve({ exitCode: 0, stdout: "should not run", stderr: "" });
				},
			},
		},
	);
	const runtime2 = createRuntime({
		name: "shell-elapsed-during-timer",
		nonce: "sedt-1",
		net: bound2.net,
		executions: bound2.executions,
		policy: definitionOrder,
		clock: advancingTimerClock,
		startLimit: 10,
	});
	const disk2 = createDisk([runtime2.extension], advancingTimerClock);
	const proc2 = await disk2.open();
	onTestFinished(() => proc2.harness.close(context));
	const convId2 = (await proc2.harness.root(context)).id;
	await runtime2
		.instance(proc2.harness, convId2)
		.enqueue({ requestId: "el-2", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	await proc2.runReady();
	expect(timerAdvanceRunnerCalls).toBe(0);
	expect((await runtime2.instance(proc2.harness, convId2).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk2.reports()).toStrictEqual([]);

	await verifyShellTimerDriftAndCooperativeTimeoutOutput(lowered);
}

async function verifyShellTimerDriftAndCooperativeTimeoutOutput(lowered: LoweredNet): Promise<void> {
	// 6 & 7: Consecutive 800ms + 100ms drift during setTimer registration still fires at 1_000 (not 1_100 or 1_800),
	// AND cooperative runners using async finally OR async event-loop cleanup on abort preserve full output in ArtifactStore!
	const baseClock = createClock(0);
	let driftStep = 0;
	const driftClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				driftStep += 1;
				if (driftStep === 1) {
					baseClock.moveTo(800);
				} else if (driftStep === 2) {
					baseClock.moveTo(900);
				}
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let notifyStarted = (): void => undefined;
	let started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	const resetStarted = (): void => {
		started = new Promise<void>((resolve) => {
			notifyStarted = resolve;
		});
	};
	const seenOpIds: string[] = [];
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "stream", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock: driftClock,
			shellRunner: {
				run: (command) => {
					seenOpIds.push(command.operationId);
					notifyStarted();
					if (command.args[0] === "timeout-job") {
						// Async `.finally(async () => { await Promise.resolve(); })` cleanup chain on abort!
						const wait = new Promise<{
							readonly exitCode: null;
							readonly stdout: string;
							readonly stderr: string;
						}>((resolve) => {
							command.signal.addEventListener("abort", () => {
								resolve({
									exitCode: null,
									stdout: "partial stdout via async finally",
									stderr: "partial stderr via async finally",
								});
							});
						});
						return wait.finally(async () => {
							await Promise.resolve();
							await Promise.resolve();
						});
					}
					// Async event-loop process cleanup (`setImmediate`) on abort!
					return new Promise((resolve) => {
						command.signal.addEventListener("abort", () => {
							setImmediate(() => {
								resolve({
									exitCode: null,
									stdout: "partial stdout via async close",
									stderr: "partial stderr via async close",
								});
							});
						});
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-drift-coop",
		nonce: "sdc-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: driftClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], driftClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;

	// Case A: consecutive 800ms + 100ms drift + async finally cleanup.
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "dr-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const running1 = proc.runReady();
	await started;
	expect(baseClock.now()).toBe(900);
	// Must fire at 1_000ms (100ms after 800ms+100ms drift), NOT 1_100ms or 1_800ms!
	baseClock.moveTo(1_000);
	await running1;
	await assertTimedOutArtifact(
		proc.harness,
		convId,
		seenOpIds[0],
		"partial stdout via async finally\npartial stderr via async finally",
	);

	// Case B: async event-loop cleanup (`setImmediate`) preserves captured output on timeout.
	resetStarted();
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "dr-2", tokens: { [placeId("queued")]: ["fail-job"] } }, context);
	const running2 = proc.runReady();
	await started;
	baseClock.moveTo(2_000);
	await running2;
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job", "fail-job"],
	});
	await assertTimedOutArtifact(
		proc.harness,
		convId,
		seenOpIds[1],
		"partial stdout via async close\npartial stderr via async close",
	);
	expect(disk.reports()).toStrictEqual([]);

	await verifyRealClockBoundedTimerRegistrations(lowered);
	await verifySixteenTurnCleanupAndAbandonedOutputMetadata(lowered);
	await verifyDeterministicTimerRearmBoundaries(lowered);
}

async function verifyFailClosedEnvAllowlistDefault(lowered: LoweredNet): Promise<void> {
	// Omitting envAllowlist defaults to [] (fail-closed): config.env keys are never forwarded unless allowlisted.
	const clock = createClock(0);
	const observedEnvs: (Readonly<Record<string, string>> | undefined)[] = [];
	const bound = bindLoweredNet(
		lowered,
		{
			run_ci: {
				driver: "shell",
				config: { command: "check", args: ["{{x}}"], env: { SECRET: "must-not-leak" } },
			},
		},
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					observedEnvs.push(command.env);
					return Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-failclosed-env",
		nonce: "sfe-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "fc-1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	await runReady();
	expect(observedEnvs).toStrictEqual([{}]);
	expect(disk.reports()).toStrictEqual([]);
}

function waitEventLoopTurns(turns: number): Promise<void> {
	const step = (remaining: number): Promise<void> => {
		if (remaining <= 0) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			const channel = new MessageChannel();
			channel.port2.onmessage = (): void => {
				channel.port1.close();
				channel.port2.close();
				resolve();
			};
			channel.port1.postMessage(undefined);
		}).then(() => step(remaining - 1));
	};
	return step(turns);
}

async function verifySixteenTurnCleanupAndAbandonedOutputMetadata(lowered: LoweredNet): Promise<void> {
	// 1. A cooperative runner flushing stdout after 16 event-loop turns completes within the 200ms foreground grace window (truncated: false).
	// 2. An unresponsive runner that ignores abort exhausts the 200ms foreground grace window and records truncated: true + outputAbandoned: true.
	const clock = createClock(0);
	const seenOpIds: string[] = [];
	let notifyStarted = (): void => undefined;
	let started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	const resetStarted = (): void => {
		started = new Promise<void>((resolve) => {
			notifyStarted = resolve;
		});
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "flush", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					seenOpIds.push(command.operationId);
					notifyStarted();
					if (command.args[0] === "timeout-job") {
						return new Promise((resolve) => {
							command.signal.addEventListener("abort", () => {
								void waitEventLoopTurns(16).then(() => {
									resolve({ exitCode: null, stdout: "flushed after 16 turns", stderr: "" });
								});
							});
						});
					}
					return new Promise(() => undefined);
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-grace-16",
		nonce: "sg-16",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;

	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "g16-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const r1 = proc.runReady();
	await started;
	clock.moveTo(1_000);
	await r1;
	await assertGraceArtifact(proc.harness, convId, seenOpIds[0], {
		content: "flushed after 16 turns",
		metadata: { timedOut: true, truncated: false },
		expectAbandoned: false,
	});

	resetStarted();
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "g16-2", tokens: { [placeId("queued")]: ["fail-job"] } }, context);
	const r2 = proc.runReady();
	await started;
	clock.moveTo(2_000);
	clock.moveTo(2_200);
	await r2;
	await assertGraceArtifact(proc.harness, convId, seenOpIds[1], {
		content: "",
		metadata: { timedOut: true, truncated: true, outputAbandoned: true },
		expectAbandoned: true,
	});
	expect(disk.reports()).toStrictEqual([]);

	await verifySyncAbortCountsAgainstGraceAndForegroundTimer(lowered);
}

async function verifySyncAbortCountsAgainstGraceAndForegroundTimer(lowered: LoweredNet): Promise<void> {
	// 1. Sync abort listener time counts against killGraceMs (150ms burned in abort listener => only 50ms remaining grace, due at 1_200 not 1_350).
	const baseClock = createClock(0);
	const foregroundDelays: number[] = [];
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				foregroundDelays.push(delayMs);
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let notifyStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "hang", args: ["{{x}}"], timeoutMs: 1_000, killGraceMs: 200 } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					notifyStarted();
					command.signal.addEventListener("abort", () => {
						// Synchronously burn 150ms inside abort listener before returning!
						baseClock.moveTo(baseClock.now() + 150);
					});
					return new Promise(() => undefined);
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-sync-grace",
		nonce: "ssg-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "sg-sync-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const draining = proc.runReady();
	await started;
	baseClock.moveTo(1_000);
	// Grace timer must be foreground (background: false) and armed for ONLY 50ms (200ms - 150ms burned in sync abort listener)!
	expect(foregroundDelays).toStrictEqual([1_000, 50]);
	baseClock.moveTo(1_200);
	await draining;
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);

	// 2. Real foreground setTimeout timer keeps runtime alive and commits settlement on an unresponsive runner.
	const realClock = {
		now: () => performance.now(),
		moveTo: () => undefined,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			const handle = setTimeout(callback, delayMs);
			if (options.background) {
				handle.unref();
			}
			return () => {
				clearTimeout(handle);
			};
		},
	};
	const boundReal = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "hang", args: ["{{x}}"], timeoutMs: 10, killGraceMs: 20 } } },
		createDefaultDriverRegistry(),
		{
			clock: realClock,
			shellRunner: { run: () => new Promise(() => undefined) },
		},
	);
	const rtReal = createRuntime({
		name: "shell-real-grace",
		nonce: "srg-1",
		net: boundReal.net,
		executions: boundReal.executions,
		policy: definitionOrder,
		clock: realClock,
		startLimit: 10,
	});
	const diskReal = createDisk([rtReal.extension], realClock);
	const procReal = await diskReal.open();
	onTestFinished(() => procReal.harness.close(context));
	const convReal = (await procReal.harness.root(context)).id;
	await rtReal
		.instance(procReal.harness, convReal)
		.enqueue({ requestId: "sg-real-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	await procReal.runReady();
	expect((await rtReal.instance(procReal.harness, convReal).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(diskReal.reports()).toStrictEqual([]);
}

async function assertGraceArtifact(
	harness: Parameters<typeof getArtifact>[0],
	convId: Parameters<typeof getArtifact>[1],
	operationId: string | undefined,
	expected: {
		readonly content: string;
		readonly metadata: Readonly<Record<string, unknown>>;
		readonly expectAbandoned: boolean;
	},
): Promise<void> {
	expect(operationId).toBeDefined();
	const art = await getArtifact(harness, convId, artifactId(`shell:${operationId ?? ""}:output`), context);
	expect(art).toBeDefined();
	if (art === undefined) {
		return;
	}
	expect(art.content).toBe(expected.content);
	expect(art.metadata).toMatchObject(expected.metadata);
	if (!expected.expectAbandoned) {
		expect(art.metadata?.outputAbandoned).toBeUndefined();
	}
}

async function verifyDeterministicTimerRearmBoundaries(lowered: LoweredNet): Promise<void> {
	// Deterministic boundaries: 0.5ms drift => 1 reg; 1.0ms drift => 2 regs; 40 consecutive 1ms drifts => capped at 32 regs
	// with cancellation time <= deadlineAt and timed_out marking (3c)!
	expect(await countShellTimerRegistrations(lowered, [0.5])).toBe(1);
	expect(await countShellTimerRegistrations(lowered, [1.0])).toBe(2);
	await verifyShellCapExhaustionCancelsBeforeDeadline(lowered);
	// Pure re-arming must NEVER overshoot deadlineAt AND must NOT prematurely cancel a command completing before deadlineAt!
	await verifyDriftAllowsCommandBeforeDeadline(lowered, [400, 0], 1_000, 800);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(
		lowered,
		[100, 100, 100, 100, 100, 100],
		"repeat100",
		1_000,
		0,
	);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [2, 5, 12, 30, 80], "growing", 1_000, 0);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [400, 100, 400], "dip400", 1_000, 0);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [4, 1, 4], "dip4", 1_000, 0);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [2, 10, 0, 100], "dip100", 1_000, 0);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [1, 2, 5, 100], "spike100", 1_000, 0);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [1, 32, 0], "spike32", 1_000, 900);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(
		lowered,
		[2, 4, 8, 16, 32, 64, 128, 256],
		"exp8",
		1_000,
		1_000,
	);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(
		lowered,
		[1, 2, 3, 4, 5, 6, 7, 200],
		"lin7spike200",
		1_000,
		1_000,
	);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [1, 2, 5, 0], "long120s", 120_000, 119_000);
	await verifyDriftNeverOvershootsAndPreservesSyncOutput(lowered, [1, 350, 0], "long350", 120_000, 119_000);
	await verifySyncClockJumpAcrossGracePreservesCooperativeOutput(lowered);
}

async function verifyDriftAllowsCommandBeforeDeadline(
	lowered: LoweredNet,
	driftsMs: readonly number[],
	timeoutMs: number,
	completeAtMs: number,
): Promise<void> {
	// 1a: [400, 0] drift on a 1_000ms timeout must land at 1_000ms so an 800ms command succeeds (`passed`)!
	const baseClock = createClock(0);
	let step = 0;
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				const drift = driftsMs[step] ?? 0;
				step += 1;
				if (drift > 0) {
					baseClock.moveTo(baseClock.now() + drift);
				}
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let finishCommand = (): void => undefined;
	let notifyStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	let aborted = false;
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "before-deadline", args: ["{{x}}"], timeoutMs } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					notifyStarted();
					return new Promise((resolve) => {
						command.signal.addEventListener("abort", () => {
							aborted = true;
							resolve({ exitCode: null, stdout: "", stderr: "unexpected-abort" });
						});
						finishCommand = () => {
							resolve({ exitCode: 0, stdout: "finished-at-800", stderr: "" });
						};
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-drift-succeeds-before-deadline",
		nonce: "sdsbd-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "bd-1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	const draining = proc.runReady();
	await started;
	baseClock.moveTo(completeAtMs);
	finishCommand();
	await draining;
	expect(aborted).toBe(false);
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("passed")]: ["ok-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyDriftNeverOvershootsAndPreservesSyncOutput(
	lowered: LoweredNet,
	driftsMs: readonly number[],
	tag: string,
	timeoutMs: number,
	minExpectedAbortAt: number,
): Promise<void> {
	const baseClock = createClock(0);
	let step = 0;
	const scheduledDueTimes: number[] = [];
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				const drift = driftsMs[step] ?? 0;
				step += 1;
				if (drift > 0) {
					baseClock.moveTo(baseClock.now() + drift);
				}
				scheduledDueTimes.push(baseClock.now() + Math.max(0, delayMs));
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	let notifyStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	let abortedAt: number | undefined;
	let opId: string | undefined;
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: tag, args: ["{{x}}"], timeoutMs } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					opId = command.operationId;
					notifyStarted();
					return new Promise((resolve) => {
						command.signal.addEventListener("abort", () => {
							abortedAt = baseClock.now();
							resolve({ exitCode: null, stdout: "cancelled-on-time", stderr: "" });
						});
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: `shell-drift-${tag}`,
		nonce: `sd-${tag}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: `d-${tag}-1`, tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const draining = proc.runReady();
	await started;
	// Step to each timer's actual scheduled dueAt (e.g. 999ms for growing drift) rather than jumping past early timers!
	for (let idx = 0; idx < 10 && abortedAt === undefined; idx += 1) {
		const nextDue = scheduledDueTimes.at(-1);
		baseClock.moveTo(nextDue !== undefined && nextDue > baseClock.now() ? nextDue : baseClock.now() + 1);
	}
	await draining;
	expect(abortedAt).toBeDefined();
	expect(abortedAt).toBeGreaterThanOrEqual(minExpectedAbortAt);
	expect(abortedAt).toBeLessThanOrEqual(timeoutMs);
	await assertGraceArtifact(proc.harness, convId, opId, {
		content: "cancelled-on-time",
		metadata: { timedOut: true, truncated: false },
		expectAbandoned: false,
	});
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifySyncClockJumpAcrossGracePreservesCooperativeOutput(lowered: LoweredNet): Promise<void> {
	// Advancing clock to 1_000 and 1_200 in ONE synchronous turn must still preserve cooperative output resolved during abort!
	const clock = createClock(0);
	let notifyStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	let opId: string | undefined;
	const bound = bindLoweredNet(
		lowered,
		{
			run_ci: {
				driver: "shell",
				config: { command: "sync-jump", args: ["{{x}}"], timeoutMs: 1_000, killGraceMs: 200 },
			},
		},
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (command) => {
					opId = command.operationId;
					notifyStarted();
					return new Promise((resolve) => {
						command.signal.addEventListener("abort", () => {
							resolve({ exitCode: null, stdout: "preserved-across-sync-jump", stderr: "" });
						});
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-sync-jump",
		nonce: "ssj-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "sj-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const draining = proc.runReady();
	await started;
	// Fire BOTH deadline (1_000) and grace (1_200) in one synchronous turn!
	clock.moveTo(1_000);
	clock.moveTo(1_200);
	await draining;
	await assertGraceArtifact(proc.harness, convId, opId, {
		content: "preserved-across-sync-jump",
		metadata: { timedOut: true, truncated: false },
		expectAbandoned: false,
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function countShellTimerRegistrations(lowered: LoweredNet, driftsMs: readonly number[]): Promise<number> {
	const baseClock = createClock(0);
	let registrations = 0;
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				const drift = driftsMs[registrations];
				registrations += 1;
				if (drift !== undefined) {
					baseClock.moveTo(baseClock.now() + drift);
				}
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "noop", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: { run: () => Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" }) },
		},
	);
	const runtime = createRuntime({
		name: `shell-rearm-${String(driftsMs.length)}`,
		nonce: `sr-${String(driftsMs.length)}`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "tb-1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	await runReady();
	expect(disk.reports()).toStrictEqual([]);
	return registrations;
}

async function verifyRealClockBoundedTimerRegistrations(lowered: LoweredNet): Promise<void> {
	// 2a: Deterministic sub-ms fake clock advancing +0.05ms per now() call must settle in exactly 1 timer registration
	// and never spin-rearm or flake under parallel CPU load.
	const baseClock = createClock(0);
	let timerRegistrations = 0;
	let runnerCalls = 0;
	const subMsClock = {
		now: () => {
			baseClock.moveTo(baseClock.now() + 0.05);
			return baseClock.now();
		},
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				timerRegistrations += 1;
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "fast", args: ["{{x}}"], timeoutMs: 25 } } },
		createDefaultDriverRegistry(),
		{
			clock: subMsClock,
			shellRunner: {
				run: () => {
					runnerCalls += 1;
					return Promise.resolve({ exitCode: 0, stdout: "sub-ms-clock-ok", stderr: "" });
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-sub-ms-clock",
		nonce: "ssmc-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: subMsClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], subMsClock);
	const proc = await disk.open();
	onTestFinished(() => proc.harness.close(context));
	const convId = (await proc.harness.root(context)).id;
	await runtime
		.instance(proc.harness, convId)
		.enqueue({ requestId: "rc-1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	await proc.runReady();
	expect(runnerCalls).toBe(1);
	expect(timerRegistrations).toBe(1);
	expect((await runtime.instance(proc.harness, convId).state(context)).marking).toStrictEqual({
		[placeId("passed")]: ["ok-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function assertTimedOutArtifact(
	harness: Parameters<typeof getArtifact>[0],
	convId: Parameters<typeof getArtifact>[1],
	operationId: string | undefined,
	expectedContent: string,
): Promise<void> {
	expect(operationId).toBeDefined();
	const archived = await getArtifact(harness, convId, artifactId(`shell:${operationId ?? ""}:output`), context);
	expect(archived?.content).toBe(expectedContent);
	expect(archived?.metadata).toMatchObject({ timedOut: true });
}

async function verifyThrowingPredicateFailsTaskInsteadOfFailVariant(): Promise<void> {
	// 2a: Exceptions thrown by custom ColourSet.contains(...) predicates MUST propagate and fail the task
	// instead of being swallowed and routed to the configured `fail` variant!
	const buggyColour: ColourSet = {
		name: "buggy",
		contains: () => {
			throw new Error("predicate bug");
		},
	};
	const inPlace: Place = { id: placeId("pred_in"), colourSet: anyColour };
	const okPlace: Place = { id: placeId("pred_ok"), colourSet: buggyColour };
	const failPlace: Place = { id: placeId("pred_fail"), colourSet: anyColour };
	const transition: HandlerTransition = {
		id: transitionId("pred_shell"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: anyColour },
		guard: () => true,
		variants: {
			ok: { value: buggyColour, outputs: [{ place: okPlace, expression: (_b, v) => [v] }] },
			fail: { value: anyColour, outputs: [{ place: failPlace, expression: (_b, v) => [v] }] },
		},
	};
	const clock = createClock(0);
	const exec = shellDriver.bind(
		transition,
		{ command: "emit", parseJsonStdout: true },
		{
			namespace: "shell-pred-bug",
			clock,
			shellRunner: {
				run: () =>
					Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ variant: "ok", value: "boom" }), stderr: "" }),
			},
		},
	);
	const capturedTaskIds: TaskId[] = [];
	const trackedExec: Execution = {
		...exec,
		launch: async (tx, input, owner) => {
			const id = await exec.launch(tx, input, owner);
			capturedTaskIds.push(id);
			return id;
		},
	};
	const runtime = createRuntime({
		name: "shell-pred-bug-rt",
		nonce: "spb-1",
		net: { places: [inPlace, okPlace, failPlace], transitions: [] },
		executions: [trackedExec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, settle } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime.instance(harness, convId).enqueue({ requestId: "pb1", tokens: { [inPlace.id]: ["x"] } }, context);
	await settle();
	const state = await runtime.instance(harness, convId).state(context);
	expect(state.marking[failPlace.id]).toBeUndefined();
	expect(state.marking[okPlace.id]).toBeUndefined();
	expect(capturedTaskIds).toHaveLength(1);
	const taskId = capturedTaskIds[0];
	if (taskId === undefined) {
		throw new Error("expected shell task id");
	}
	const task = await harness.getTask(taskId, context);
	expect(task?.state.status).toBe("terminal");
	if (task?.state.status === "terminal") {
		expect(task.state.outcome.status).toBe("faulted");
	}
	expect(disk.reports().length).toBeGreaterThan(0);
}

async function verifyShellCapExhaustionCancelsBeforeDeadline(lowered: LoweredNet): Promise<void> {
	// 1a2: 1ms drift per timer registration exhausts 32 retries, arms 1 compensated timer, executes the runner,
	// does NOT cancel prematurely at 32ms, and cancels at <= 1_000ms cleanly!
	const baseClock = createClock(0);
	let registrations = 0;
	let runnerCalls = 0;
	let abortedAt: number | undefined;
	let notifyStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		notifyStarted = resolve;
	});
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				registrations += 1;
				baseClock.moveTo(baseClock.now() + 1);
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "cap", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (cmd) => {
					runnerCalls += 1;
					notifyStarted();
					return new Promise((resolve) => {
						cmd.signal.addEventListener("abort", () => {
							abortedAt = baseClock.now();
							resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true });
						});
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-cap-32",
		nonce: "sc32-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "c32-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const draining = runReady();
	await started;
	expect(registrations).toBe(33);
	expect(runnerCalls).toBe(1);
	baseClock.moveTo(200);
	expect(abortedAt).toBeUndefined();
	baseClock.moveTo(1_000);
	await draining;
	expect(abortedAt).toBeDefined();
	expect(abortedAt).toBeGreaterThanOrEqual(200);
	expect(abortedAt).toBeLessThanOrEqual(1_000);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
	await verifyShellCompensatedTimerRejectsSurprise100msSpike(lowered);
}

async function verifyShellCompensatedTimerRejectsSurprise100msSpike(lowered: LoweredNet): Promise<void> {
	// 1a: 32 x 1ms drifts + a surprise 100ms drift on the 33rd (compensated) registration must NOT overshoot 1_000ms!
	const baseClock = createClock(0);
	let registrations = 0;
	let runnerCalls = 0;
	const clock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				registrations += 1;
				baseClock.moveTo(baseClock.now() + (registrations === 33 ? 100 : 1));
			}
			return baseClock.setTimer(callback, delayMs, options);
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{ run_ci: { driver: "shell", config: { command: "spike33", args: ["{{x}}"], timeoutMs: 1_000 } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: () => {
					runnerCalls += 1;
					return Promise.resolve({ exitCode: 0, stdout: "unreachable", stderr: "" });
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-spike-33",
		nonce: "ss33-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "ss33-1", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	await runReady();
	expect(registrations).toBe(33);
	expect(runnerCalls).toBe(0);
	expect(baseClock.now()).toBeLessThanOrEqual(1_000);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyDeepNestedJsonStdoutAndGetterResult(): Promise<void> {
	// 2b: 10,000-level nested JSON stdout (~20 KiB, under 64 KiB) must NOT overflow the stack:
	// artifact MUST be persisted and cmd:busy MUST settle cleanly to `failed`!
	// 2c: ShellCommandResult with prototype getters must preserve exitCode/stdout/stderr!
	const parsed = readNet(shellPnet);
	if (!parsed.ok) {
		throw new Error("invalid shell pnet");
	}
	const deepStdout = `{"variant":"ok","value":${"[".repeat(10_000)}${"]".repeat(10_000)}}`;
	class GetterShellResult {
		readonly #exitCode: number | null;
		readonly #stdout: string;
		readonly #stderr: string;
		constructor(exitCode: number | null, stdout: string, stderr: string) {
			this.#exitCode = exitCode;
			this.#stdout = stdout;
			this.#stderr = stderr;
		}
		get exitCode(): number | null {
			return this.#exitCode;
		}
		get stdout(): string {
			return this.#stdout;
		}
		get stderr(): string {
			return this.#stderr;
		}
	}
	const clock = createClock(0);
	const opIds: string[] = [];
	const bound = bindLoweredNet(
		parsed.value,
		{ run_ci: { driver: "shell", config: { command: "json", args: ["{{x}}"], parseJsonStdout: true } } },
		createDefaultDriverRegistry(),
		{
			clock,
			shellRunner: {
				run: (cmd) => {
					opIds.push(cmd.operationId);
					if (cmd.args[0] === "fail-job") {
						return Promise.resolve(new GetterShellResult(0, deepStdout, ""));
					}
					return Promise.resolve(new GetterShellResult(0, JSON.stringify({ variant: "ok" }), ""));
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-deep-and-getter",
		nonce: "sdg-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "dg-1", tokens: { [placeId("queued")]: ["fail-job", "ok-job"] } }, context);
	await runReady();
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("failed")]: ["fail-job"],
		[placeId("passed")]: ["ok-job"],
	});
	const deepOpId = opIds[0];
	expect(deepOpId).toBeDefined();
	const archived = await getArtifact(harness, convId, artifactId(`shell:${deepOpId ?? ""}:output`), context);
	expect(archived?.content).toBe(deepStdout);
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyThirtyDayShellTimeoutSurvives32BitTimerClamping(): Promise<void> {
	// 1a2 / 1b2: >32 full 2_147_483_647 ms slices under 32-bit timer clamping must keep every slice <= 2_147_483_647,
	// not expire a 200ms job prematurely, survive all 35 full slices, and time out cleanly at the exact deadline!
	const parsed = readNet(shellPnet);
	if (!parsed.ok) {
		throw new Error("invalid shell pnet");
	}
	const maxSlice = 2_147_483_647;
	const multiSliceTimeoutMs = 35 * maxSlice + 500;
	const baseClock = createClock(0);
	const recordedDelays: number[] = [];
	const clampingClock = {
		now: baseClock.now,
		moveTo: baseClock.moveTo,
		setTimer: (callback: () => void, delayMs: number, options: { readonly background: boolean }) => {
			if (!options.background) {
				recordedDelays.push(delayMs);
			}
			return baseClock.setTimer(callback, delayMs > maxSlice ? 1 : delayMs, options);
		},
	};
	let finishFast = (): void => undefined;
	let notifyFastStarted = (): void => undefined;
	const fastStarted = new Promise<void>((resolve) => {
		notifyFastStarted = resolve;
	});
	let notifyHangingStarted = (): void => undefined;
	const hangingStarted = new Promise<void>((resolve) => {
		notifyHangingStarted = resolve;
	});
	let fastAborted = false;
	let hangingAborted = false;
	const bound = bindLoweredNet(
		parsed.value,
		{ run_ci: { driver: "shell", config: { command: "long", args: ["{{x}}"], timeoutMs: multiSliceTimeoutMs } } },
		createDefaultDriverRegistry(),
		{
			clock: clampingClock,
			shellRunner: {
				run: (cmd) => {
					if (cmd.args[0] === "ok-job") {
						notifyFastStarted();
						return new Promise((resolve) => {
							cmd.signal.addEventListener("abort", () => {
								fastAborted = true;
							});
							finishFast = () => {
								resolve({ exitCode: 0, stdout: "ok", stderr: "" });
							};
						});
					}
					notifyHangingStarted();
					return new Promise((resolve) => {
						cmd.signal.addEventListener("abort", () => {
							hangingAborted = true;
							resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true });
						});
					});
				},
			},
		},
	);
	const runtime = createRuntime({
		name: "shell-30d",
		nonce: "s30d-1",
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock: clampingClock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clampingClock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "s30d-1", tokens: { [placeId("queued")]: ["ok-job"] } }, context);
	const drainingFast = runReady();
	await fastStarted;
	baseClock.moveTo(200);
	expect(fastAborted).toBe(false);
	finishFast();
	await drainingFast;
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("passed")]: ["ok-job"],
	});

	// Now verify a genuinely hanging job steps through all 35 full slices without expiring early, then times out!
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "s30d-2", tokens: { [placeId("queued")]: ["timeout-job"] } }, context);
	const drainingHang = runReady();
	await hangingStarted;
	for (let slice = 1; slice <= 35; slice += 1) {
		baseClock.moveTo(200 + slice * maxSlice);
		expect(hangingAborted).toBe(false);
	}
	expect(recordedDelays.length).toBeGreaterThanOrEqual(37);
	expect(recordedDelays.every((delay) => delay <= maxSlice)).toBe(true);
	baseClock.moveTo(200 + multiSliceTimeoutMs);
	await drainingHang;
	expect(hangingAborted).toBe(true);
	expect((await runtime.instance(harness, convId).state(context)).marking).toStrictEqual({
		[placeId("passed")]: ["ok-job"],
		[placeId("timed_out")]: ["timeout-job"],
	});
	expect(disk.reports()).toStrictEqual([]);
}

function envOrEmpty(env: Readonly<Record<string, string>> | undefined, key: string): string {
	return env?.[key] ?? "";
}

function buildRedactionTestRunner(bearerToken: string, ghToken: string, capturedOps: string[]): ShellRunner {
	return {
		run: (cmd) => {
			capturedOps.push(cmd.operationId);
			const line = `${envOrEmpty(cmd.env, "TEST_TOKEN")} ${envOrEmpty(cmd.env, "NESTED_API_KEY")} Bearer ${bearerToken} ${ghToken}`;
			const escaped = envOrEmpty(cmd.env, "ESCAPED_SECRET");
			const tag = envOrEmpty(cmd.env, "PUBLIC_TAG");
			if (cmd.args[0] === "json") {
				return Promise.resolve({
					exitCode: 0,
					stdout: JSON.stringify({
						variant: "ok",
						value: {
							leaked: line,
							escaped,
							nestedArr: [escaped],
							tag,
							city: "Ann Arbor",
							dir: "/tmp",
							flag: true,
							count: 1,
						},
					}),
					stderr: `stderr leak: ${line} ${JSON.stringify(escaped).slice(1, -1)}`,
				});
			}
			return Promise.resolve({
				exitCode: 0,
				stdout: `stdout: ${line} ${escaped} ${tag} Ann Arbor /tmp true 1`,
				stderr: `stderr: Bearer ${bearerToken} ${ghToken} ${JSON.stringify(escaped).slice(1, -1)}`,
			});
		},
	};
}

function assertSecOutTokens(tokens: readonly unknown[] | undefined): void {
	expect(tokens).toHaveLength(2);
	const plainToken = tokens?.find((item) => typeof item === "object" && item !== null && "output" in item);
	const jsonToken = tokens?.find((item) => typeof item === "object" && item !== null && "leaked" in item);
	expect(plainToken).toMatchObject({
		exitCode: 0,
		output:
			"stdout: [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] visible-tag Ann Arbor /tmp true 1\nstderr: [REDACTED] [REDACTED] [REDACTED]",
		truncated: false,
	});
	expect(jsonToken).toStrictEqual({
		leaked: "[REDACTED] [REDACTED] [REDACTED] [REDACTED]",
		escaped: "[REDACTED]",
		nestedArr: ["[REDACTED]"],
		tag: "visible-tag",
		city: "Ann Arbor",
		dir: "/tmp",
		flag: true,
		count: 1,
	});
}

async function assertRedactedOutputs(
	harness: Awaited<ReturnType<ReturnType<typeof createDisk>["open"]>>["harness"],
	convId: Parameters<typeof getArtifact>[1],
	capturedOps: readonly string[],
	state: { readonly marking: Readonly<Record<string, readonly unknown[]>>; readonly log: unknown },
	secrets: readonly string[],
): Promise<void> {
	assertSecOutTokens(state.marking[placeId("sec_out")]);
	const serializedMarking = JSON.stringify(state.marking);
	const serializedLog = JSON.stringify(state.log);
	const artifacts: string[] = [];
	for (const opId of capturedOps) {
		const artifact = await getArtifact(harness, convId, artifactId(`shell:${opId}:output`), context);
		expect(artifact).toBeDefined();
		artifacts.push(artifact?.content ?? "");
	}
	const combinedPersisted = [serializedMarking, serializedLog, ...artifacts].join("\n");
	for (const secret of secrets) {
		expect(combinedPersisted).not.toContain(secret);
	}
	expect(artifacts.every((content) => content.includes("[REDACTED]") && content.includes("visible-tag"))).toBe(true);
	expect(artifacts.every((content) => content.includes("Ann Arbor") && content.includes("/tmp"))).toBe(true);
}

async function verifyShellRedactsSecretsFromOutputAndArtifacts(): Promise<void> {
	// 1a: Secret env vars and common credential/token patterns echoed on stdout/stderr MUST be redacted to "[REDACTED]"
	// before boundOutput, ArtifactStore.putInTx, and marking/log persistence (including JSON stdout values),
	// while non-secret allowlisted env vars like GIT_AUTHOR_NAME="Ann" and PWD="/tmp" do NOT corrupt output!
	const clock = createClock(0);
	const inPlace: Place = { id: placeId("sec_in"), colourSet: anyColour };
	const outPlace: Place = { id: placeId("sec_out"), colourSet: anyColour };
	const transition: HandlerTransition = {
		id: transitionId("sec_shell"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: anyColour },
		guard: () => true,
		variants: {
			ok: { value: anyColour, outputs: [{ place: outPlace, expression: (_b, value) => [value] }] },
		},
	};
	const longSecret = "EXAMPLE-SECRET-MARKER-999";
	const shortSecret = "EXAMPLE-SECRET";
	const escapedSecret = 'line1\n"quote"\\end';
	const bearerToken = "dummy_bearer_token_123456";
	const ghToken = "ghp_dummyExampleToken1234567890";
	const capturedOps: string[] = [];
	const runner = buildRedactionTestRunner(bearerToken, ghToken, capturedOps);
	const envConfig = {
		env: {
			TEST_TOKEN: longSecret,
			NESTED_API_KEY: shortSecret,
			ESCAPED_SECRET: escapedSecret,
			PUBLIC_TAG: "visible-tag",
			GIT_AUTHOR_NAME: "Ann",
			PWD: "/tmp",
			COOKIE_SECURE: "true",
			TOKEN_COUNT: "1",
		},
		envAllowlist: [
			"TEST_TOKEN",
			"NESTED_API_KEY",
			"ESCAPED_SECRET",
			"PUBLIC_TAG",
			"GIT_AUTHOR_NAME",
			"PWD",
			"COOKIE_SECURE",
			"TOKEN_COUNT",
		],
	};
	const execPlain = shellDriver.bind(
		{ ...transition, guard: (binding) => binding.x === "plain" },
		{ command: "echo", args: ["{{x}}"], ...envConfig },
		{ namespace: "sec-plain", clock, shellRunner: runner },
	);
	const execJson = shellDriver.bind(
		{ ...transition, id: transitionId("sec_shell_json"), guard: (binding) => binding.x === "json" },
		{ command: "echo", args: ["{{x}}"], parseJsonStdout: true, ...envConfig },
		{ namespace: "sec-json", clock, shellRunner: runner },
	);
	const runtime = createRuntime({
		name: "shell-redact",
		nonce: "sred-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [execPlain, execJson],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "sr-1", tokens: { [inPlace.id]: ["plain", "json"] } }, context);
	await runReady();
	expect(capturedOps).toHaveLength(2);
	const state = await runtime.instance(harness, convId).state(context);
	await assertRedactedOutputs(harness, convId, capturedOps, state, [
		longSecret,
		shortSecret,
		escapedSecret,
		JSON.stringify(escapedSecret).slice(1, -1),
		bearerToken,
		ghToken,
	]);
	expect(disk.reports()).toStrictEqual([]);
	await verifyDepth64EscapedSecretAndCollidingKeyRedaction();
}

function buildDeepEscapedPayload(depth: number, rawEscaped: string): string {
	return `{"variant":"ok","value":${"[".repeat(depth)}"${rawEscaped}"${"]".repeat(depth)}}`;
}

function unwrapNestedSingle(value: unknown, depth: number): unknown {
	let cursor: unknown = value;
	for (let i = 0; i < depth; i += 1) {
		expect(Array.isArray(cursor)).toBe(true);
		cursor = Array.isArray(cursor) ? cursor[0] : undefined;
	}
	return cursor;
}

function buildDepthAndCollisionRunner(capturedOps: string[]): ShellRunner {
	const outputs: Record<string, string> = {
		depth64: buildDeepEscapedPayload(64, "sample\\/item"),
		depth65: buildDeepEscapedPayload(65, "sample\\/item"),
		depth9000: buildDeepEscapedPayload(9000, "sample\\/item"),
		keysPlain: JSON.stringify({ variant: "ok", value: { one: true, two: false } }),
		keysReserved: JSON.stringify({
			variant: "ok",
			value: { one: true, "[REDACTED]": "keep-me", two: false, "[REDACTED]#2": "keep-2", safe: "ok" },
		}),
	};
	return {
		run: (cmd) => {
			capturedOps.push(cmd.operationId);
			const key = cmd.args[0] ?? "";
			return Promise.resolve({ exitCode: 0, stdout: outputs[key] ?? "", stderr: "" });
		},
	};
}

function assertDepth64AndCollisionTokens(
	okTokens: readonly unknown[] | undefined,
	failTokens: readonly unknown[] | undefined,
): void {
	expect(okTokens).toHaveLength(3);
	expect(failTokens).toHaveLength(2);
	const deepToken = okTokens?.find((token) => Array.isArray(token));
	expect(unwrapNestedSingle(deepToken, 64)).toBe("[REDACTED]");
	expect(okTokens).toContainEqual({ "[REDACTED]": true, "[REDACTED]#2": false });
	expect(okTokens).toContainEqual({
		"[REDACTED]#3": true,
		"[REDACTED]": "keep-me",
		"[REDACTED]#4": false,
		"[REDACTED]#2": "keep-2",
		safe: "ok",
	});
}

async function verifyDepth64EscapedSecretAndCollidingKeyRedaction(): Promise<void> {
	// Round 37 #1 & #4: depth-64/65 `\/`-escaped secrets are redacted in both ok and fail paths,
	// and colliding redacted JSON object keys disambiguate deterministically without dropping values or untouched keys.
	const clock = createClock(0);
	const inPlace: Place = { id: placeId("deep_in"), colourSet: anyColour };
	const okPlace: Place = { id: placeId("deep_ok"), colourSet: anyColour };
	const failPlace: Place = { id: placeId("deep_fail"), colourSet: anyColour };
	const transition: HandlerTransition = {
		id: transitionId("deep_shell"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: anyColour },
		guard: () => true,
		variants: {
			ok: { value: anyColour, outputs: [{ place: okPlace, expression: (_b, value) => [value] }] },
			fail: { value: anyColour, outputs: [{ place: failPlace, expression: (_b, value) => [value] }] },
		},
	};
	const capturedOps: string[] = [];
	const exec = shellDriver.bind(
		transition,
		{
			command: "emit",
			args: ["{{x}}"],
			parseJsonStdout: true,
			env: { API_SECRET: "sample/item", ONE_SECRET: "one", TWO_SECRET: "two" },
			envAllowlist: ["API_SECRET", "ONE_SECRET", "TWO_SECRET"],
		},
		{ namespace: "sec-deep", clock, shellRunner: buildDepthAndCollisionRunner(capturedOps) },
	);
	const runtime = createRuntime({
		name: "shell-deep-redact",
		nonce: "sdr-1",
		net: { places: [inPlace, okPlace, failPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime.instance(harness, convId).enqueue(
		{
			requestId: "sdr-1",
			tokens: { [inPlace.id]: ["depth64", "depth65", "depth9000", "keysPlain", "keysReserved"] },
		},
		context,
	);
	await runReady();
	expect(capturedOps).toHaveLength(5);
	const state = await runtime.instance(harness, convId).state(context);
	assertDepth64AndCollisionTokens(state.marking[okPlace.id], state.marking[failPlace.id]);
	const artifacts = await Promise.all(
		capturedOps.map(
			async (opId) =>
				(await getArtifact(harness, convId, artifactId(`shell:${opId}:output`), context))?.content ?? "",
		),
	);
	const persisted = [JSON.stringify(state.marking), JSON.stringify(state.log), ...artifacts].join("\n");
	for (const leak of ["sample/item", "sample\\/item", '"one"', '"two"']) {
		expect(persisted).not.toContain(leak);
	}
	expect(disk.reports()).toStrictEqual([]);
	await verifyOversizedDepth65AndProtocolKeyRedaction();
}

async function verifyOversizedDepth65AndProtocolKeyRedaction(): Promise<void> {
	// Round 38 #1 & #2: oversized depth-65 (maxInlineBytes: 128) still redacts `sample\/item`,
	// and allowlisted API_SECRET="val" never mutates outer JSON envelope keys `"variant"` / `"value"`.
	const clock = createClock(0);
	const inPlace: Place = { id: placeId("proto_in"), colourSet: anyColour };
	const okPlace: Place = { id: placeId("proto_ok"), colourSet: anyColour };
	const failPlace: Place = { id: placeId("proto_fail"), colourSet: anyColour };
	const transition: HandlerTransition = {
		id: transitionId("proto_shell"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: anyColour },
		guard: () => true,
		variants: {
			ok: { value: anyColour, outputs: [{ place: okPlace, expression: (_b, value) => [value] }] },
			fail: { value: anyColour, outputs: [{ place: failPlace, expression: (_b, value) => [value] }] },
		},
	};
	const capturedOps: string[] = [];
	const runner: ShellRunner = {
		run: (cmd) => {
			capturedOps.push(cmd.operationId);
			const outputs: Record<string, string> = {
				num: JSON.stringify({ variant: "ok", value: 42 }),
				secretVal: JSON.stringify({ variant: "ok", value: "val" }),
				overDepth65: buildDeepEscapedPayload(65, "sample\\/item"),
			};
			const key = cmd.args[0] ?? "";
			return Promise.resolve({ exitCode: 0, stdout: outputs[key] ?? "", stderr: "" });
		},
	};
	const exec = shellDriver.bind(
		transition,
		{
			command: "emit",
			args: ["{{x}}"],
			parseJsonStdout: true,
			maxInlineBytes: 128,
			env: { API_SECRET: "val", PATH_SECRET: "sample/item" },
			envAllowlist: ["API_SECRET", "PATH_SECRET"],
		},
		{ namespace: "sec-proto", clock, shellRunner: runner },
	);
	const runtime = createRuntime({
		name: "shell-proto-redact",
		nonce: "spr-1",
		net: { places: [inPlace, okPlace, failPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "spr-1", tokens: { [inPlace.id]: ["num", "secretVal", "overDepth65"] } }, context);
	await runReady();
	expect(capturedOps).toHaveLength(3);
	const state = await runtime.instance(harness, convId).state(context);
	expect(state.marking[okPlace.id]).toStrictEqual([42, "[REDACTED]"]);
	expect(state.marking[failPlace.id]).toHaveLength(1);
	const artifacts = await Promise.all(
		capturedOps.map(
			async (opId) =>
				(await getArtifact(harness, convId, artifactId(`shell:${opId}:output`), context))?.content ?? "",
		),
	);
	const persisted = [JSON.stringify(state.marking), JSON.stringify(state.log), ...artifacts].join("\n");
	for (const leak of ["sample/item", "sample\\/item", '"val"']) {
		expect(persisted).not.toContain(leak);
	}
	expect(disk.reports()).toStrictEqual([]);
	await verifyShellPersistedErrorsRedactSecrets();
}

async function verifyShellAbortWaitsKillGraceBeforeReleasingBusy(lowered: LoweredNet): Promise<void> {
	// Round 39 #1: explicit abort waits up to killGraceMs for cancelled runner cleanup before releasing :busy,
	// releasing early when cleanup finishes and abandoning at killGraceMs when the runner hangs.
	await runShellAbortGraceCase(lowered, "shell-abort-coop", 20, 20);
	await runShellAbortGraceCase(lowered, "shell-abort-hang", undefined, 50);
}

async function runShellAbortGraceCase(
	lowered: LoweredNet,
	name: string,
	cleanupDelayMs: number | undefined,
	expectedReleaseAtMs: number,
): Promise<void> {
	const clock = createClock(0);
	let runnerStarted = (): void => undefined;
	const started = new Promise<void>((resolve) => {
		runnerStarted = resolve;
	});
	let finishCleanup = (): void => undefined;
	const runner: ShellRunner = {
		run: (command) => {
			runnerStarted();
			return new Promise((resolve) => {
				command.signal.addEventListener("abort", () => {
					finishCleanup = (): void => {
						resolve({ exitCode: null, stdout: "", stderr: "" });
					};
				});
			});
		},
	};
	const bound = bindLoweredNet(
		lowered,
		{
			run_ci: {
				driver: "shell",
				config: { command: "work", timeoutMs: 1_000, killGraceMs: 50, abortVariant: "aborted" },
			},
		},
		createDefaultDriverRegistry(),
		{ clock, shellRunner: runner },
	);
	const runtime = createRuntime({
		name,
		nonce: `${name}-1`,
		net: bound.net,
		executions: bound.executions,
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	const instance = runtime.instance(harness, convId);
	await instance.enqueue({ requestId: `${name}-1`, tokens: { [placeId("queued")]: ["fail-job"] } }, context);
	const draining = runReady();
	await started;
	const opId = (await instance.inFlight(context))[0]?.id ?? "";
	const aborting = instance.abort(opId, context);
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	// Before cleanup / killGraceMs, :busy is still held and cancelled token has NOT been emitted yet!
	clock.moveTo(10);
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	expect((await instance.state(context)).marking[placeId("cancelled")]).toBeUndefined();
	clock.moveTo(expectedReleaseAtMs);
	if (cleanupDelayMs !== undefined) {
		finishCleanup();
	}
	await aborting;
	await draining;
	expect((await instance.state(context)).marking).toStrictEqual({ [placeId("cancelled")]: ["fail-job"] });
	expect(disk.reports()).toStrictEqual([]);
}

async function verifyShellPersistedErrorsRedactSecrets(): Promise<void> {
	// Round 39 #3: JSON parse SyntaxError messages, undeclared-variant error messages, and thrown ShellRunner errors
	// must never persist allowlisted env secrets or Bearer/token patterns in task error messages or reports.
	const clock = createClock(0);
	const inPlace: Place = { id: placeId("serr_in"), colourSet: anyColour };
	const outPlace: Place = { id: placeId("serr_out"), colourSet: anyColour };
	const transition: HandlerTransition = {
		id: transitionId("serr_shell"),
		inputs: [{ place: inPlace, variables: ["x"] }],
		variables: { x: anyColour },
		guard: () => true,
		variants: { ok: { value: anyColour, outputs: [{ place: outPlace, expression: (_b, v) => [v] }] } },
	};
	const envSecret = "RAW-JSON-SECRET-999";
	const bearer = "secret_bearer_token_9999";
	const skToken = "sk-secretPrefixToken1234567890";
	const runner: ShellRunner = {
		run: (cmd) => {
			if (cmd.args[0] === "throw") {
				return Promise.reject(new Error(`runner failed with ${envSecret} Bearer ${bearer}`));
			}
			const outputs: Record<string, string> = {
				badjson: `${envSecret} trailing`,
				badsk: `${skToken} invalid`,
				badvar: JSON.stringify({ variant: envSecret, value: 1 }),
			};
			return Promise.resolve({ exitCode: 0, stdout: outputs[cmd.args[0] ?? ""] ?? "", stderr: "" });
		},
	};
	const exec = shellDriver.bind(
		transition,
		{
			command: "emit",
			args: ["{{x}}"],
			parseJsonStdout: true,
			env: { API_SECRET: envSecret },
			envAllowlist: ["API_SECRET"],
		},
		{ namespace: "sec-err", clock, shellRunner: runner },
	);
	const runtime = createRuntime({
		name: "shell-err-redact",
		nonce: "ser-1",
		net: { places: [inPlace, outPlace], transitions: [] },
		executions: [exec],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const disk = createDisk([runtime.extension], clock);
	const { harness, runReady } = await disk.open();
	onTestFinished(() => harness.close(context));
	const convId = (await harness.root(context)).id;
	await runtime
		.instance(harness, convId)
		.enqueue({ requestId: "ser-1", tokens: { [inPlace.id]: ["badjson", "badsk", "badvar", "throw"] } }, context);
	await runReady();
	const tasks = await harness.commit((tx) => tx.scanTasks({ conversationId: convId }, 20), context);
	const serializedTasks = JSON.stringify(tasks.items);
	const serializedReports = disk
		.reports()
		.map((report) => (report instanceof Error ? `${report.message}\n${report.stack ?? ""}` : String(report)))
		.join("\n");
	const combined = `${serializedTasks}\n${serializedReports}`;
	expect(combined).toContain("[REDACTED]");
	for (const leak of [envSecret, envSecret.slice(0, 10), skToken, skToken.slice(0, 10), bearer]) {
		expect(combined).not.toContain(leak);
	}
}
