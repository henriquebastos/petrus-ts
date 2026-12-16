import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { describe, expect, test } from "vitest";
import type { StopHookAlert } from "../src/index.ts";
import { handleStopHook, openAlertLog, STOP_HOOK_IPC_TIMEOUT_MS } from "../src/index.ts";
import { createTestClock, idleTimer, makeTempDir } from "./helpers.ts";

function fakeClient(answer: () => Promise<JsonValue>): { readonly call: () => Promise<JsonValue> } {
	return { call: answer };
}

describe("handleStopHook", () => {
	test("fails open on malformed input, IPC errors, unexpected inbox shapes and timeouts", async () => {
		const clock = createTestClock(100);
		const input = { conversationId: "c-1", terminationReason: "NO_TOOL_CALL", continuationActive: false };

		expect(
			await handleStopHook(
				"not an object",
				fakeClient(() => Promise.resolve({})),
				{ clock, setTimer: idleTimer },
			),
		).toStrictEqual({});
		expect(
			await handleStopHook(
				{},
				fakeClient(() => Promise.resolve({})),
				{ clock, setTimer: idleTimer },
			),
		).toStrictEqual({});
		expect(
			await handleStopHook(
				input,
				fakeClient(() => Promise.reject(new Error("ECONNREFUSED"))),
				{ clock, setTimer: idleTimer },
			),
		).toStrictEqual({});
		expect(
			await handleStopHook(
				input,
				fakeClient(() => Promise.resolve({ wrong: 1 })),
				{ clock, setTimer: idleTimer },
			),
		).toStrictEqual({});

		const hanging = handleStopHook(
			input,
			fakeClient(() => new Promise(() => undefined)),
			{
				clock,
				setTimer: clock.setTimer,
			},
		);
		clock.advance(STOP_HOOK_IPC_TIMEOUT_MS);
		expect(await hanging).toStrictEqual({});
		expect(clock.armed()).toBe(0);
	});

	test("continues once on NO_TOOL_CALL for unsettled agent operations of this conversation, ignores others", async () => {
		const clock = createTestClock(500);
		const client = fakeClient(() =>
			Promise.resolve({
				pendingOps: [
					{
						operationId: "op-human",
						instanceId: 1,
						kind: "human",
						allowedVariants: ["ok"],
						conversationId: "c-1",
					},
					{
						operationId: "op-other",
						instanceId: 1,
						kind: "agent",
						allowedVariants: ["ok"],
						conversationId: "c-2",
					},
					{
						operationId: "op-done",
						instanceId: 1,
						kind: "agent",
						allowedVariants: ["ok"],
						conversationId: "c-1",
						delivered: true,
					},
					{
						operationId: "op-1",
						instanceId: 1,
						kind: "agent",
						allowedVariants: ["ok", "err"],
						conversationId: "c-1",
					},
					{ operationId: "op-2", instanceId: 2, kind: "agent", allowedVariants: ["fixed"], conversationId: "c-1" },
				],
			}),
		);

		const output = await handleStopHook(
			{ conversationId: "c-1", terminationReason: "NO_TOOL_CALL", continuationActive: false },
			client,
			{ clock, setTimer: idleTimer },
		);

		expect(output).toStrictEqual({
			decision: "continue",
			reason: [
				"Petrus operations are still pending:",
				'- operationId "op-1", instanceId "1", variants: ok, err',
				'- operationId "op-2", instanceId "2", variants: fixed',
				"Call petrus_settle with a valid variant for each before you stop.",
			].join("\n"),
		});
	});

	test("allows stop on non-NO_TOOL_CALL termination reasons and records an alert on a second stop", async () => {
		const clock = createTestClock(777);
		const client = fakeClient(() =>
			Promise.resolve({
				pendingOps: [
					{ operationId: "op-1", instanceId: 4, kind: "agent", allowedVariants: ["ok"], conversationId: "c-9" },
				],
			}),
		);
		const alerts: StopHookAlert[] = [];

		expect(
			await handleStopHook(
				{ conversationId: "c-9", terminationReason: "USER_CANCELED", continuationActive: false },
				client,
				{
					clock,
					setTimer: idleTimer,
				},
			),
		).toStrictEqual({});

		const second = await handleStopHook(
			{ conversationId: "c-9", terminationReason: "NO_TOOL_CALL", continuationActive: true },
			client,
			{
				clock,
				setTimer: idleTimer,
				recordAlert: (alert) => {
					alerts.push(alert);
					return Promise.resolve();
				},
			},
		);
		expect(second).toStrictEqual({});
		expect(alerts).toStrictEqual([
			{
				at: 777,
				conversationId: "c-9",
				operationIds: ["op-1"],
				reason: "The agent stopped twice without calling petrus_settle.",
			},
		]);

		// A failing alert store never prevents the hook from allowing stop.
		expect(
			await handleStopHook(
				{ conversationId: "c-9", terminationReason: "NO_TOOL_CALL", continuationActive: true },
				client,
				{
					clock,
					setTimer: idleTimer,
					recordAlert: () => Promise.reject(new Error("disk full")),
				},
			),
		).toStrictEqual({});
	});
});

describe("openAlertLog", () => {
	test("appends alerts, skips torn lines, reads missing files as empty and keeps the newest 50", async () => {
		const dir = makeTempDir();
		const path = join(dir, "nested", "alerts.jsonl");
		const log = openAlertLog(path);

		expect(await log.read()).toStrictEqual([]);

		for (let index = 1; index <= 55; index += 1) {
			await log.append({
				at: index,
				conversationId: `c-${String(index)}`,
				operationIds: [`op-${String(index)}`],
				reason: "stopped twice",
			});
		}
		appendFileSync(path, '{torn json\n{"wrong":true}\n', "utf8");

		const alerts = await log.read();
		expect(alerts).toHaveLength(50);
		expect(alerts[0]?.at).toBe(6);
		expect(alerts.at(-1)?.at).toBe(55);

		const emptyPath = join(dir, "empty.jsonl");
		writeFileSync(emptyPath, "\n", "utf8");
		expect(await openAlertLog(emptyPath).read()).toStrictEqual([]);
	});
});
