import { MemoryStorage } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { readNet } from "@petrus/net-text";
import type { LiveMessage } from "@petrus/net-view-model";
import type { ColourSet, Net, Token } from "@petrus/petri-net";
import { definitionOrder, placeId, reserveStep, transitionId } from "@petrus/petri-net";
import { createRuntime } from "@petrus/runtime";
import { followInstance } from "@petrus/runtime-replay";
import { describe, expect, test } from "vitest";
import { createDefaultIngressRegistry, defineIngress, deliverScopedInTx } from "../src/index.ts";
import { createNonceSource, createTestClock, ctx, openTestHost } from "./helpers.ts";

const tickPnet = `
net tick_net

colour Unit = ()
place (ticks): Unit

handler [in_tick]
  variant done: -()-> (ticks)
`;

const unitSet: ColourSet = { name: "Unit", contains: (t) => t === null };

function makeFlippingMessageError(): Error {
	const err = new Error("initial");
	let reads = 0;
	Object.defineProperty(err, "message", {
		get() {
			reads += 1;
			return reads === 1 ? "first-read-string" : undefined;
		},
	});
	return err;
}

describe("overlapping deliveries and errors", () => {
	test("rejects concurrent scoped deliveries on the same transaction before double-firing", async () => {
		const clock = createTestClock(10_000);
		const parsed = readNet(tickPnet);
		if (!parsed.ok) {
			throw new Error("bad net");
		}
		const rt = createRuntime({
			name: "conc-deliv",
			graphVersion: "v1",
			nonce: "n1",
			net: parsed.value.net,
			executions: [],
			policy: definitionOrder,
			clock,
			startLimit: 10,
		});
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource("r10-1"),
				extraExtensions: [rt.extension],
			},
			ctx,
		);
		try {
			const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			const inst = rt.instance(host.harness, conv.id);
			let secondRejected = false;
			await host.harness.commit(async (tx) => {
				// Pre-open docs with a prior key.
				await deliverScopedInTx(tx, conv.id, inst, {
					integration: "ext",
					deliveryKey: "prime",
					events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
				});
				const [r1, r2] = await Promise.allSettled([
					deliverScopedInTx(tx, conv.id, inst, {
						integration: "ext",
						deliveryKey: "dup-key",
						events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
						cursor: { key: "pos", value: 1 },
					}),
					deliverScopedInTx(tx, conv.id, inst, {
						integration: "ext",
						deliveryKey: "dup-key",
						events: [{ transition: transitionId("in_tick"), result: { variant: "done", value: null } }],
					}),
				]);
				expect(r1.status).toBe("fulfilled");
				secondRejected = r2.status === "rejected" && String(r2.reason).includes("concurrent scoped deliveries");
			}, ctx);
			expect(secondRejected).toBe(true);
			expect((await inst.state(ctx)).marking[placeId("ticks")]).toStrictEqual([null, null]);
		} finally {
			await host.close(ctx);
		}
	});

	test("reads Error.message once in error converters and normalizes malformed policy errors in scheduler", async () => {
		const clock = createTestClock(20_000);
		await assertFlippingMessageGetterSafe(clock);
		await assertMalformedPolicyErrorsSurfaceAsFaults(clock);
	});

	test("rejects nested sparse tokens in input expressions, protects sensor error reporters, and isolates throwing onActivated getter", async () => {
		const clock = createTestClock(30_000);
		assertNestedSparseInputTokenRejected();
		await assertProtectedSensorReporterAndThrowingOnActivatedGetter(clock);
	});
});

async function assertFlippingMessageGetterSafe(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const p = { id: placeId("q"), colourSet: unitSet };
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("good"),
				variables: {},
				inputs: [],
				guard: () => true,
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
			{
				id: transitionId("flip"),
				variables: {},
				inputs: [],
				guard: () => {
					throw makeFlippingMessageError();
				},
				variants: { done: { value: unitSet, outputs: [{ place: p, expression: () => [null] }] } },
			},
		],
	};
	const rt = createRuntime({
		name: "flip-msg",
		graphVersion: "v1",
		nonce: "n2",
		net,
		executions: [],
		policy: definitionOrder,
		clock,
		startLimit: 10,
	});
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r10-2"),
			extraExtensions: [rt.extension],
		},
		ctx,
	);
	try {
		const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		const inst = rt.instance(host.harness, conv.id);
		await inst.deliver([{ transition: transitionId("good"), result: { variant: "done", value: null } }], ctx);
		const snap = await inst.state(ctx);
		expect(snap.marking[placeId("q")]).toStrictEqual([null]);
		expect(snap.enabled).toStrictEqual({ kind: "error", message: "first-read-string" });
	} finally {
		await host.close(ctx);
	}

	// Replay follower reads flipping Error.message once and emits a string message.
	const msgs: LiveMessage[] = [];
	const follower = followInstance({
		net,
		instance: "1",
		title: "t",
		source: "",
		graphVersion: "v1",
		read: () => Promise.reject(makeFlippingMessageError()),
		subscribe: () => () => undefined,
		emit: (m) => msgs.push(m),
		report: () => undefined,
	});
	for (let i = 0; i < 12; i += 1) {
		await Promise.resolve();
	}
	expect(msgs.at(-1)).toStrictEqual({ type: "failed", message: "first-read-string" });
	follower.stop();
}

async function assertMalformedPolicyErrorsSurfaceAsFaults(clock: ReturnType<typeof createTestClock>): Promise<void> {
	const p = { id: placeId("q"), colourSet: unitSet };
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("sink"),
				variables: { x: unitSet },
				inputs: [{ place: p, variables: ["x"] }],
				guard: () => true,
				outputs: [],
			},
		],
	};
	for (const mode of ["throwing-getter", "undefined-message"] as const) {
		const rt = createRuntime({
			name: `pol-${mode}`,
			graphVersion: "v1",
			nonce: mode,
			net,
			executions: [],
			policy: () => {
				const err = new Error("x");
				if (mode === "throwing-getter") {
					Object.defineProperty(err, "message", {
						get() {
							throw new Error("getter-boom");
						},
					});
				} else {
					Object.defineProperty(err, "message", { value: undefined });
				}
				throw err;
			},
			clock,
			startLimit: 10,
		});
		const host = await openTestHost(
			{
				storage: new MemoryStorage(),
				clock,
				setTimer: clock.setTimer,
				nonce: createNonceSource(`r10-${mode}`),
				extraExtensions: [rt.extension],
			},
			ctx,
		);
		try {
			const conv = await host.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
			const inst = rt.instance(host.harness, conv.id);
			await inst.initialize({ [placeId("q")]: [null] }, ctx);
			await host.waitUntilQuiescent(ctx);
			const status = await inst.scheduling(ctx);
			expect(status.status).toBe("faulted");
			if (status.status === "faulted") {
				expect(typeof status.reason).toBe("string");
				expect(status.reason.length).toBeGreaterThan(0);
			}
		} finally {
			await host.close(ctx);
		}
	}
}

function assertNestedSparseInputTokenRejected(): void {
	const arrSet: ColourSet = {
		name: "Arr",
		contains: (t) => Array.isArray(t) && t.every((item) => item === null),
	};
	const p = { id: placeId("q"), colourSet: arrSet };
	const sparseInner: Token = new Array<Token>(1);
	const net: Net = {
		places: [p],
		transitions: [
			{
				id: transitionId("bad_in"),
				variables: {},
				inputs: [{ place: p, expression: () => [sparseInner] }],
				guard: () => true,
				outputs: [],
			},
		],
	};
	expect(() => reserveStep(net, { [placeId("q")]: [[null]] }, definitionOrder)).toThrow("sparse array");
}

async function assertProtectedSensorReporterAndThrowingOnActivatedGetter(
	clock: ReturnType<typeof createTestClock>,
): Promise<void> {
	let secondActivated = false;
	const getterSensor = defineIngress({
		kind: "test.getter-act",
		configSchema: obj({ source: str() }),
		start: () => {
			const handle = { stop: () => Promise.resolve() };
			Object.defineProperty(handle, "onActivated", {
				get() {
					throw new Error("getter-onActivated-boom");
				},
			});
			return handle;
		},
	});
	const secondSensor = defineIngress({
		kind: "test.second-act",
		configSchema: obj({ source: str() }),
		start: () => ({
			onActivated: () => {
				secondActivated = true;
			},
			stop: () => Promise.resolve(),
		}),
	});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	let errorCount = 0;
	const host = await openTestHost(
		{
			storage: new MemoryStorage(),
			clock,
			setTimer: clock.setTimer,
			nonce: createNonceSource("r10-56"),
			ingressRegistry: createDefaultIngressRegistry().register(getterSensor).register(secondSensor),
			runCommand: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "git failed" }),
			onIngressError: ((): ((err: unknown) => void) => {
				const fn = (): unknown => {
					errorCount += 1;
					if (errorCount === 1) {
						throw new Error("sync-reporter-boom");
					}
					return Promise.reject(new Error("async-reporter-boom"));
				};
				return fn;
			})(),
		},
		ctx,
	);
	try {
		await host.deploy({
			workflowId: "t",
			pnetSource: tickPnet,
			bindings: {},
			ingress: [
				{ id: "g1", kind: "test.getter-act", source: "in_tick", config: {} },
				{ id: "s2", kind: "test.second-act", source: "in_tick", config: {} },
				{ id: "git1", kind: "git.local", source: "in_tick", config: { repoPath: "/tmp/x", pollIntervalMs: 100 } },
			],
		});
		const inst = await host.start({ workflowId: "t" });
		await new Promise((r) => setTimeout(r, 20));
		expect(inst.instanceId).toBeDefined();
		expect(secondActivated).toBe(true);
		expect(host.activeIngressCount()).toBe(3);
		expect(unhandled).toStrictEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		await host.close(ctx);
	}
}
