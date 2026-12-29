import type { Context, contribute, PiRoamPrincipal, Reference } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as context, untilAborted } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { Vcs } from "@earendil-works/pi-roam/v1/vcs";
import { createModels, createRegistry, Harness, MemoryStorage, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { BoundNet } from "@petrus/drivers";
import { bindLoweredNet, createDriverRegistry } from "@petrus/drivers";
import { readNet } from "@petrus/net-text";
import type { Marking } from "@petrus/petri-net";
import { definitionOrder } from "@petrus/petri-net";
import type { NetInstance, NetInstanceSnapshot } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { expect, expectTypeOf, onTestFinished, test, vi } from "vitest";
import { repositoryDriver, repositoryReader } from "../worker/repository.ts";

type Worker = Parameters<typeof repositoryReader>[0];
type Open = Parameters<typeof repositoryReader>[2];
type Read = Parameters<typeof repositoryDriver>[0];
const session = ids.session("owner");
const folder: Location = { machine: ids.thing("device", Machine), folder: ids.folder("/project") };

function worker(
	stack: Reference<typeof Vcs>["stack"],
	principal: PiRoamPrincipal = { kind: "worker", session },
): Worker {
	return {
		registry(token) {
			expect(token).toBe(WorkerRuntime);
			return {
				value: {
					host: {
						root(call, ctx) {
							return call({
								abortSignal: ctx.abortSignal,
								telemetry: ctx.telemetry,
								value: (key) => ctx.value(key),
								principal,
								get(contract, params) {
									expect(contract).toBe(Vcs);
									expect(params).toEqual({ session });
									return Promise.resolve({ stack });
								},
							});
						},
					},
				},
			};
		},
	};
}

function harness(location: Location | undefined): ReturnType<Open> {
	return {
		location(key) {
			expect(key).toBe(ROOT_CONVERSATION);
			return Promise.resolve(location);
		},
	};
}

test("reads the current root location as the owner session worker on every call", async () => {
	expectTypeOf<Parameters<Parameters<typeof contribute>[2]>[0]>().toExtend<Worker>();
	expectTypeOf<OpenHarness>().toExtend<ReturnType<Open>>();
	let current = folder;
	const stack = vi
		.fn<Reference<typeof Vcs>["stack"]>()
		.mockResolvedValueOnce({
			kind: "repository",
			stack: { root: folder.folder, backend: "git", base: null, branch: "main", revisions: [], cut: false },
		})
		.mockResolvedValueOnce({ kind: "none" })
		.mockRejectedValueOnce(new Error("Work denied"));
	const read = repositoryReader(worker(stack), session, () => harness(current));
	await expect(read(context)).resolves.toBe(true);
	current = { ...folder, folder: ids.folder("/elsewhere") };
	await expect(read(context)).resolves.toBe(false);
	await expect(read(context)).rejects.toThrow("Work denied");
	expect(stack.mock.calls.map(([args]) => args.at)).toEqual([folder, current, current]);
});

test("refuses a foreign worker, the server and a missing root folder before reading the stack", async () => {
	const stack = vi.fn<Reference<typeof Vcs>["stack"]>();
	const other = worker(stack, { kind: "worker", session: ids.session("other") });
	const server = worker(stack, { kind: "server" });
	await expect(repositoryReader(other, session, () => harness(folder))(context)).rejects.toThrow(/worker/);
	await expect(repositoryReader(server, session, () => harness(folder))(context)).rejects.toThrow(/worker/);
	await expect(repositoryReader(worker(stack), session, () => harness(undefined))(context)).rejects.toThrow(/folder/);
	expect(stack).not.toHaveBeenCalled();
});

const source = `net review
(ready) -> [probe]
handler [probe]
  variant found: -> (present)
  variant undetected: -> (unknown)
marking initial (ready) <- ()`;
const clock = { now: () => 100 };

function bind(read: Read, text = source, config: unknown = {}): BoundNet & { readonly initial: Marking } {
	const parsed = readNet(text);
	if (!parsed.ok) throw new Error(parsed.error.map((error) => error.message).join("; "));
	const drivers = createDriverRegistry([repositoryDriver(read)]);
	const bound = bindLoweredNet(parsed.value, { probe: { driver: "repository", config } }, drivers, { clock });
	return { ...bound, initial: parsed.value.initial };
}

test("rejects location overrides and incompatible result variants without a repository read", () => {
	const read = vi.fn<Read>();
	expect(() => bind(read, source, { folder: "/other" })).toThrow(/config/);
	expect(() => bind(read, source.replace("undetected", "absent"))).toThrow(/undetected/);
	expect(() =>
		bind(
			read,
			source
				.replace("[probe]\nhandler", "[probe]\ncolour Answer = true\nhandler")
				.replace("found:", "found(x: Answer):"),
		),
	).toThrow(/UNIT/);
	expect(() => bind(read, source.replace("marking", "  variant extra: -> (other)\nmarking"))).toThrow(/found/);
	expect(read).not.toHaveBeenCalled();
});

type Run = { readonly instance: NetInstance; readonly durable: Harness };

async function start(read: Read): Promise<Run> {
	const { net, executions, initial } = bind(read);
	const runtime = createRuntime({
		name: "review",
		nonce: "probe",
		net,
		executions,
		policy: definitionOrder,
		clock,
		startLimit: 1,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	const durable = await Harness.open(
		new MemoryStorage(),
		{ registry, models: createModels(), now: clock.now },
		context,
	);
	onTestFinished(() => durable.close(context));
	const ownerless = await durable.createConversation({ ownership: { kind: "ownerless" } }, context);
	const instance = runtime.instance(durable, ownerless.id);
	await instance.initialize(initial, context);
	durable.resume();
	return { durable, instance };
}

async function run(read: Read): Promise<NetInstanceSnapshot> {
	const { durable, instance } = await start(read);
	await durable.waitForIdle(context);
	return instance.state(context);
}

test("publishes one UNIT token on the found or undetected branch without a model turn", async () => {
	const read = vi.fn<Read>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	expect((await run(read)).marking).toEqual({ present: [null] });
	expect((await run(read)).marking).toEqual({ unknown: [null] });
	expect(read).toHaveBeenCalledTimes(2);
});

test("routes no detection to undetected but leaves a rejected stack call unresolved", async () => {
	const stack = vi
		.fn<Reference<typeof Vcs>["stack"]>()
		.mockResolvedValueOnce({ kind: "none" })
		.mockRejectedValueOnce(new Error("Work denied"));
	const read = repositoryReader(worker(stack), session, () => harness(folder));
	const undetected = await run(read);
	expect(undetected.marking).toEqual({ unknown: [null] });
	expect(undetected.lastChange?.completed[0]).toMatchObject({ variant: "undetected", value: null });
	const denied = await run(read);
	expect(denied.marking).toEqual({});
	expect(Object.values(denied.activeFirings)).toHaveLength(1);
	expect(stack).toHaveBeenCalledTimes(2);
});

test("aborts a pending repository read without choosing a branch", async () => {
	const started = Promise.withResolvers<Context>();
	const { durable, instance } = await start(async (ctx) => {
		started.resolve(ctx);
		await untilAborted(ctx);
		return false;
	});
	const ctx = await started.promise;
	const [firing] = await instance.inFlight(context);
	if (!firing) throw new Error("The probe did not start.");
	expect(await instance.abort(firing.id, context)).toBe("marked");
	await durable.waitForIdle(context);
	expect(ctx.abortSignal?.aborted).toBe(true);
	expect((await instance.state(context)).marking).toEqual({});
});

test("leaves the firing unresolved when the repository read fails", async () => {
	const read = vi.fn<Read>().mockRejectedValue(new Error("Access revoked"));
	const state = await run(read);
	expect(read).toHaveBeenCalledOnce();
	expect(state.marking).toEqual({});
	expect(Object.values(state.activeFirings)).toHaveLength(1);
});
