import { hash } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createRegistry, defineDoc, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { createModels } from "@earendil-works/pi-roam/v1/worker";
import { expect, onTestFinished, test } from "vitest";
import { openDefinitions } from "../worker/definitions.ts";
import type { Definitions } from "../worker/definitions.ts";
import { EXECUTION_VERSION } from "../worker/execution-version.ts";
import type { Run, Instances } from "../worker/instances.ts";
import { start, instances, deliver } from "../worker/instances.ts";
import { abort, act, inspect, presentation, report, agentOutcome } from "../worker/operations.ts";
import { acceptsArrival, consoleWindow } from "../worker/console.ts";
import { readSnapshot } from "../web/snapshot.ts";

const clock = { now: () => 100 };
const sessionNet = {
	source: `[arrive] -> (queue) -> [publish] -> (done)`,
	scenario: "marking initial (queue) <- ()\nfinal (done)",
	plays: ["fire [arrive]"],
};
const decision = {
	source: `(ready) -> [gate]
handler [gate]
  variant approve: -> (done)
  variant reject: -> (closed)
marking initial (ready) <- ()
final (done), (closed)`,
	bindings: { gate: { driver: "human", config: { prompt: "Ready?" } } },
};

type Fixture = {
	readonly defs: Definitions;
	readonly runs: Instances;
	readonly launch: (definition: string, request?: string) => Promise<Run>;
	readonly h: Harness;
};
async function fixture(storage = new MemoryStorage()): Promise<Fixture> {
	const registry = createRegistry();
	const h = await Harness.open(storage, { registry, models: createModels(), ...clock }, ctx);
	onTestFinished(() => h.close(ctx));
	const defs = await openDefinitions(
		{
			harness: h,
			env: { clock },
			native: [],
			publish: (extensions) => {
				for (const ext of extensions) registry.install(ext);
			},
		},
		ctx,
	);
	const runs = instances(h, defs.get);
	async function launch(definition: string, request = "test:1"): Promise<Run> {
		const result = await start(
			h,
			{
				request,
				version: defs.get(definition),
				registry: registry.snapshot(),
				validate: () => Promise.resolve(),
			},
			ctx,
		);
		return runs.lookup(result.run, ctx);
	}
	return { defs, runs, launch, h };
}
async function save(defs: Definitions, bundle: unknown): Promise<string> {
	const result = await defs.check(bundle, true, false, ctx);
	if (!result.definition) throw Error(JSON.stringify(result));
	return result.definition;
}

test("a held console preserves earlier frames and never replays a source to rebuild the view", async () => {
	const { defs, launch, runs, h } = await fixture();
	const definition = await save(defs, sessionNet);
	const run = await launch(definition);
	await h.waitForIdle(ctx);
	expect(acceptsArrival(run, "arrive")).toBe(true);
	expect(acceptsArrival(run, "publish")).toBe(false);
	expect(acceptsArrival(run, "missing")).toBe(false);
	const live = consoleWindow();
	onTestFinished(() => {
		live.stop();
	});
	const snapshot = async (): Promise<ReturnType<typeof readSnapshot>> => readSnapshot(await live.inspect(run, ctx));
	await expect.poll(async () => (await snapshot()).recording.frames[0]?.livePosition).toBe(1);
	expect(await deliver(run, "request", "arrive", "done", null, ctx)).toEqual({ status: "applied" });
	await h.waitForIdle(ctx);
	await expect.poll(async () => (await snapshot()).recording.frames.length).toBeGreaterThan(1);
	expect((await snapshot()).recording.committedMarking).toEqual({ done: [null] });
	expect((await launch(definition)).id).toBe(run.id);
	expect(await deliver(run, "request", "arrive", "done", null, ctx)).toEqual({ status: "repeated" });
	await expect(deliver(run, "request", "different", "done", null, ctx)).rejects.toThrow(/Conflicting/);
	await expect(launch(await save(defs, decision))).rejects.toThrow(/Conflicting/);
	expect(await runs.list(ctx)).toHaveLength(1);
	await expect(runs.lookup("1", ctx)).rejects.toThrow(/Unknown/);
	expect(() => defs.get("unknown")).toThrow(/Unknown/);
});

test("a person can decide once and a human approval cannot be configured as a timeout or abort", async () => {
	const { defs, launch, h } = await fixture();
	const invalid = {
		...decision,
		bindings: { gate: { driver: "human", config: { prompt: "Ready?", abortVariant: "approve" } } },
	};
	const refused = await defs.check(invalid, true, false, ctx);
	expect(refused.passed).toBe(false);
	expect(refused.bindingError).toMatch(/human/);
	const run = await launch(await save(defs, decision));
	await expect.poll(async () => (await presentation(run, ctx)).pending.length).toBe(1);
	const operation = "gate/1";
	expect(await abort(run, operation, ctx)).toBe("denied");
	expect(await abort(run, "unknown", ctx)).toBe("terminal");
	expect(
		await report(
			run,
			operation,
			{ variant: "approve", value: null },
			{ conversationId: run.id, now: clock.now },
			ctx,
		),
	).toEqual({ accepted: false, status: "invalid" });
	const approve = { operation, action: "decide", variant: "approve", note: "Checked" };
	expect(await act(run, { action: "grant", operation }, "reader", ctx)).toBe("invalid");
	const statuses = await Promise.all([
		act(run, approve, "one", ctx),
		act(run, { ...approve, variant: "reject" }, "two", ctx),
	]);
	expect(statuses.filter((s) => s === "accepted")).toHaveLength(1);
	expect((await presentation(run, ctx)).pending).toEqual([]);
	await h.waitForIdle(ctx);
	expect((await inspect(run, ctx)).used).toBe(1);
});

test("failed graphs, missing bindings, failed plays and unacknowledged warnings never register workers", async () => {
	const { defs } = await fixture();
	const invalid = await defs.check({ source: "not a graph" }, true, false, ctx);
	expect(invalid.passed).toBe(false);
	expect((await defs.check({ source: decision.source }, true, false, ctx)).bindingError).toMatch(/unbound/);
	const bad = await defs.check({ ...decision, plays: ["expect (ready) empty"] }, true, false, ctx);
	expect(bad.definition).toBeUndefined();
	const source =
		Array.from({ length: 35 }, (_, i) => `(s${String(i)}) -> [go${String(i)}] -> (s${String(i + 1)})`).join("\n") +
		"\nmarking initial (s0) <- ()\n(s35) -> [split] -901 * ()-> (done)\nfinal (done)";
	const result = await defs.check({ source }, true, false, ctx);
	expect(result.requiresAcknowledgment).toBe(true);
	expect(result.definition).toBeUndefined();
	expect((await defs.check({ source }, true, true, ctx)).definition).toBeDefined();
});

test("a grant selects the displayed script operation and input, not another pending firing", async () => {
	const { defs, launch } = await fixture();
	const config = { target: "1", allowedTools: [], timeoutMs: 1000, code: 'return {variant:"approve",value:null}' };
	const script = { ...decision, bindings: { gate: { driver: "script", config } } };
	const definition = await save(defs, script);
	const run = await launch(definition);
	await expect
		.poll(async () => (await presentation(run, ctx)).pending)
		.toMatchObject([{ id: "gate/1", script: { input: "{}", state: "waiting" } }]);
	const operation = "gate/1";
	expect(await act(run, { operation, action: "grant" }, "reader", ctx)).toBe("accepted");
	expect((await presentation(run, ctx)).pending).toMatchObject([{ id: operation, script: { state: "granted" } }]);
	expect(await act(run, { operation, action: "decide", variant: "approve" }, "reader", ctx)).not.toBe("accepted");
	expect(await act(run, { operation, action: "unknown" }, "reader", ctx)).toBe("invalid");
	expect(await act(run, { operation, action: "abort" }, "reader", ctx)).toBe("accepted");
	await expect.poll(async () => (await presentation(run, ctx)).pending.length).toBe(0);
	expect((await inspect(run, ctx)).marking).toEqual({});
});

test("cold compilation restores captured workers and rejects a registry without those exact tasks", async () => {
	const { defs, h } = await fixture();
	const definition = await save(defs, decision);
	const reopened = await openDefinitions({ harness: h, env: { clock }, native: [], publish: () => undefined }, ctx);
	expect(reopened.get(definition).lowered.name).toBe(defs.get(definition).lowered.name);
	await expect(
		start(
			h,
			{
				version: reopened.get(definition),
				request: "test:cold",
				registry: createRegistry().snapshot(),
				validate: () => Promise.resolve(),
			},
			ctx,
		),
	).rejects.toThrow(/unavailable/);
	expect(await instances(h, reopened.get).list(ctx)).toEqual([]);
});

const storedDefinitions = defineDoc<{ versions: Record<string, string> }>({
	kind: "petrus.roam.definitions",
	version: 1,
	scope: "session",
	initial: () => ({ versions: {} }),
	checkpointWhen: () => true,
});
type SavedRun = { id: ConversationId; definition: string };
const storedRuns = defineDoc<{ runs: Record<string, SavedRun>; requests: Record<string, SavedRun> }>({
	kind: "petrus.roam.catalog",
	version: 1,
	scope: "session",
	initial: () => ({ runs: {}, requests: {} }),
	checkpointWhen: () => true,
});

test("incompatible runs stay listed but cannot run or release their start requests", async () => {
	const storage = new MemoryStorage();
	storage.close = () => Promise.resolve();
	const { defs, launch, h } = await fixture(storage);
	const current = await save(defs, sessionNet);
	const digest = hash("sha256", JSON.stringify(sessionNet));
	expect(current).toBe(`v${String(EXECUTION_VERSION)}-${digest}`);
	const active = await launch(current);
	await h.waitForIdle(ctx);
	const other = EXECUTION_VERSION * 10;
	const incompatible = `v${String(other)}-${digest}`;
	const run = await h.commit(async (tx) => {
		const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
		(await tx.doc(storedDefinitions)).versions[incompatible] = "not JSON";
		const catalog = await tx.doc(storedRuns);
		catalog.runs[`run:${String(id)}`] = { id, definition: incompatible };
		catalog.requests["test:other"] = { id, definition: incompatible };
		return String(id);
	}, ctx);
	await h.close(ctx);
	const reopened = await fixture(storage);
	expect(await reopened.runs.list(ctx)).toMatchObject([
		{ run: String(active.id), definition: current, status: "compatible", executionVersion: EXECUTION_VERSION },
		{
			run,
			definition: incompatible,
			status: "incompatible",
			executionVersion: other,
			title: "Incompatible workflow",
		},
	]);
	const reason = `Incompatible workflow execution version ${String(other)}.`;
	expect(() => reopened.defs.get(incompatible)).toThrow(reason);
	await expect(reopened.runs.lookup(run, ctx)).rejects.toThrow(reason);
	await expect(reopened.launch(current, "test:other")).rejects.toThrow(/Conflicting start request/);
	expect((await reopened.launch(current)).id).toBe(active.id);
	const fresh = await reopened.launch(await save(reopened.defs, decision), "test:new");
	await expect.poll(async () => (await presentation(fresh, ctx)).pending).toHaveLength(1);
	expect((await reopened.h.snapshot(storedDefinitions, ctx))?.versions[incompatible]).toBe("not JSON");
	expect(await reopened.runs.list(ctx)).toHaveLength(3);
});

test("a malformed definition key or a damaged current bundle still blocks restoration", async () => {
	const digest = "0".repeat(64);
	for (const key of [
		"v2-invalid",
		`v01-${digest}`,
		`v9007199254740992-${digest}`,
		`v${String(EXECUTION_VERSION)}-${digest}`,
	]) {
		const { h } = await fixture();
		await h.commit(async (tx) => {
			(await tx.doc(storedDefinitions)).versions[key] = JSON.stringify(sessionNet);
		}, ctx);
		await expect(
			openDefinitions({ harness: h, env: { clock }, native: [], publish: () => undefined }, ctx),
		).rejects.toThrow("Damaged workflow definition");
	}
});

test("a retried object arrival ignores key order but not a changed nested value", async () => {
	const { defs, launch } = await fixture();
	const source = `colour Row = {"id":1,"data":{"a":1,"b":2}} | {"id":2,"data":{"a":2,"b":2}}
place (done): Row
handler [arrive]
  variant ok(r: Row): -r-> (done)`;
	const scenario = 'marking initial (done) <- {"id":1,"data":{"a":1,"b":2}}\nfinal (done)';
	const plays = ['complete [arrive] ok <- {"id":1,"data":{"a":1,"b":2}}'];
	const run = await launch(await save(defs, { source, scenario, plays }));
	await deliver(run, "event", "arrive", "ok", { id: 1, data: { a: 1, b: 2 } }, ctx);
	expect(await deliver(run, "event", "arrive", "ok", { data: { b: 2, a: 1 }, id: 1 }, ctx)).toEqual({
		status: "repeated",
	});
	await expect(deliver(run, "event", "arrive", "ok", { data: { b: 2, a: 2 }, id: 2 }, ctx)).rejects.toThrow(
		/Conflicting/,
	);
});

test("a report keeps the artifact reference and summary separate from the typed outcome", () => {
	expect(agentOutcome("clean", null)).toEqual({ variant: "clean", value: null });
	expect(agentOutcome("found", true, "review.md", "one finding")).toEqual({
		variant: "found",
		value: true,
		artifactId: "review.md",
		summary: "one finding",
	});
});

test("a label cannot hide the approval variant and a person cannot cancel the only decision", async () => {
	const { defs, launch } = await fixture();
	const config = {
		prompt: "Ready?",
		options: [
			{ label: "Reject", variant: "approve" },
			{ label: "reject", variant: "reject" },
		],
	};
	const run = await launch(await save(defs, { ...decision, bindings: { gate: { driver: "human", config } } }));
	await expect.poll(async () => (await presentation(run, ctx)).pending.length).toBe(1);
	const operation = "gate/1";
	expect.soft(await act(run, { operation, action: "abort" }, "person", ctx)).toBe("denied");
	expect((await presentation(run, ctx)).pending).toMatchObject([
		{
			id: operation,
			abortable: false,
			options: [
				{ variant: "approve", label: "approve: Reject" },
				{ variant: "reject", label: "reject" },
			],
		},
	]);
	expect(await act(run, { operation, action: "decide", variant: "reject" }, "person", ctx)).toBe("accepted");
	await expect.poll(async () => (await inspect(run, ctx)).marking).toEqual({ closed: [null] });
});
