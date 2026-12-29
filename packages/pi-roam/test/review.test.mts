import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { EXECUTION_VERSION } from "../worker/execution-version.ts";
import { join } from "node:path";
import type { TaskInspection } from "@earendil-works/pi-roam/v1/worker";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { SessionId, WithTicks } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as ctx, sessionOf, sleep, withTicks } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { PagePerson, TestServer } from "@earendil-works/pi-roam/v1/testing";
import {
	testHarness,
	callAnswer,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { call } from "./session.mts";
import { Console } from "../plugin.ts";
import type { Snapshot } from "../web/snapshot.ts";
import { readRuns, readSnapshot } from "../web/snapshot.ts";

type Panel = WithTicks<typeof Console, ["read", "send"]>;
type Review = {
	readonly server: TestServer;
	readonly by: PagePerson;
	readonly session: SessionId;
	readonly head: string;
};

function author(head: string): string {
	const file = (name: string): string =>
		readFileSync(new URL(`../../../examples/roam-workflows/review/${name}`, import.meta.url), "utf8").replaceAll(
			"c49de04e4583aabb814e92210ae3a8a28417a293",
			head,
		);
	const bindings: unknown = JSON.parse(file("bindings.json"));
	const bundle = {
		source: file("workflow.pnet"),
		modules: Object.fromEntries(["target.pnet", "lens.pnet", "ci.pnet"].map((name) => [name, file(name)])),
		plays: [file("investigation.play"), file("stale.play"), file("undetected.play")],
		bindings,
		startLimit: 10,
	};
	return callAnswer("codemode", {
		code: `const bundle=${JSON.stringify(bundle)};
 for (const binding of Object.values(bundle.bindings)) if (binding.driver === 'agent') binding.config.conversationId='1';
 const {definition} = await tools.petrus__define({bundle});
 return await tools.petrus__start({definition,request:'review'})`,
	});
}

// Root prompts can arrive together or in separate turns. Only a placed prompt accepts a report.
const report = callAnswer("codemode", {
	code: `const [{run}]=await tools.petrus__list({});
const {pending,marking}=await tools.petrus__inspect({run});
const reports={
 'code.review':{variant:'finding',artifact:'report:map',summary:'No diagram for the new route.'},
 'qa.review':{variant:'clean',artifact:'report:qa'},
 'ci.check':marking['code.clear'] && {variant:'fail'},
 'ci.investigate':{variant:'finding',artifact:'report:ci',summary:'Layout test timed out.'}
};
for (const {transition,operationId} of pending) {
 const result=reports[transition];
 if(result) await tools.petrus__report({run,operation:operationId,value:null,...result});
}`,
});

async function setup(server: TestServer, turns?: string[]): Promise<Review> {
	const folder = mkdtempSync(join(server.home, "review-"));
	const git = (...args: string[]): string => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Review");
	const head = git("rev-parse", "HEAD");
	const by = await owner(server, ctx);
	const store = await thingsStore(server.host, ctx);
	const machine = await server.host.root(
		async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value,
		ctx,
	);
	const script = turns ?? [author(head), "Started", ...Array.from({ length: 6 }, () => [report, "Reported"]).flat()];
	const provider = await testModelProvider(server, { workspace: store.pi, by, script }, ctx);
	const input = {
		location: { kind: "folder", location: { machine, folder } },
		model: { provider, model: "faux-1", thinking: "off" },
	};
	const session = sessionOf(
		await store.makeWorkspace(
			{
				workspace: store.pi,
				kind: SessionWorkspace.name,
				name: "Pull request",
				input,
				by: { kind: by.kind, person: by.person },
			},
			ctx,
		),
	);
	return { server, by, session, head };
}

async function prompt({ server, session, by }: Review, text: string): Promise<void> {
	await server.host.root(async (root) => {
		const control = await root.get(SessionControl, { session });
		await control.send({ text, requestId: text, author: by }, root);
		while ((await control.answer({}, root)).state === "working") await sleep(10, root);
	}, ctx);
}

async function panel({ server, session, by }: Review): Promise<Panel> {
	const client = await server.client(by, ctx);
	const result = withTicks(await client.get(Console, { session }, ctx), "read", "send");
	assert.ok(result);
	return result;
}

async function view(local: Panel, run: string, ready: (state: Snapshot) => boolean): Promise<Snapshot> {
	for (;;) {
		const state = readSnapshot(await local.inspect({ run }, ctx));
		if (ready(state)) return state;
		await sleep(20, ctx);
	}
}

function operation(state: Snapshot, node: string): string {
	const op = state.pending.find((item) => item.node === node);
	assert.ok(op);
	return op.id;
}

async function dismiss(local: Panel, run: string, head: string): Promise<string> {
	const before = await view(
		local,
		run,
		({ pending, recording: { committedMarking } }) =>
			pending.some((op) => op.node === "code.triage") &&
			committedMarking.repository !== undefined &&
			committedMarking["qa.clear"] !== undefined,
	);
	const ci = operation(before, "ci.check");
	assert.deepEqual(before.recording.committedMarking.repository, [true]);
	assert.ok(
		before.artifacts.some(
			(item) => item.reference === "report:map" && item.summary === "No diagram for the new route.",
		),
	);
	assert.equal(
		await local.act({ run, operation: operation(before, "code.triage"), action: "decide", variant: "dismiss" }, ctx),
		"accepted",
	);
	const partial = await view(local, run, (s) => s.recording.committedInFlight.length === 1);
	assert.equal(partial.used, 5);
	assert.deepEqual(partial.recording.committedMarking, {
		"code.target.revision": [head],
		"code.clear": [true],
		"qa.clear": [true],
		repository: [true],
	});
	assert.equal(operation(partial, "ci.check"), ci);
	return ci;
}

async function restart(review: Review): Promise<Panel> {
	const runtime = (await review.server.host.registry(ServerRuntime, ctx)).value;
	const runner = await runtime.runner(ctx);
	assert.ok(runner);
	const before = runtime.currentWorker(review.session);
	assert.ok(before);
	await runner.stop(review.session);
	const local = await panel(review);
	assert.ok(runtime.currentWorker(review.session));
	assert.notEqual(runtime.currentWorker(review.session), before);
	return local;
}

async function respond(review: Review, local: Panel, run: string): Promise<void> {
	const state = await view(local, run, (s) => s.pending.some((op) => op.node === "respond"));
	assert.equal(state.used, 8);
	assert.ok(
		state.artifacts.some((item) => item.reference === "report:ci" && item.summary === "Layout test timed out."),
	);
	assert.deepEqual(state.artifacts.map((item) => item.reference).sort(), ["report:ci", "report:map", "report:qa"]);
	const by = await person(review.server, { name: "Colleague", in: [review.session] }, ctx);
	const colleague = await panel({ ...review, by });
	const choice = { run, operation: operation(state, "respond"), action: "decide" };
	const votes = await Promise.all([
		local.act({ ...choice, variant: "comment" }, ctx),
		colleague.act({ ...choice, variant: "request_changes" }, ctx),
	]).finally(() => {
		colleague.release();
	});
	assert.equal(votes.filter((status) => status === "accepted").length, 1);
	assert.ok(votes.includes("duplicate") || votes.includes("closed"));
	const compare = await view(local, run, (s) => s.pending.some((op) => op.node === "compare"));
	assert.equal(
		await local.act({ run, operation: operation(compare, "compare"), action: "decide", variant: "same" }, ctx),
		"accepted",
	);
	const done = await view(local, run, (s) => s.recording.committedInFlight.length === 0);
	assert.deepEqual(done.recording.committedMarking, {
		manual: [votes[0] === "accepted" ? "comment" : "request_changes"],
	});
	assert.equal(done.used, 9);
}

void test("reviewers dismiss a finding before CI, investigate after restart and accept one of two conflicting decisions", async () => {
	const plugin = process.env.PETRUS_PLUGIN;
	assert.ok(plugin);
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], idleMs: 60000 }, ctx);
	try {
		const review = await setup(server);
		await prompt(review, "Start the review");
		const first = await panel(review);
		const [row] = readRuns(await first.list({}, ctx));
		assert.ok(row);
		const ci = await dismiss(first, row.run, review.head);
		first.release();
		const second = await restart(review);
		const recovered = readSnapshot(await second.inspect({ run: row.run }, ctx));
		assert.equal(operation(recovered, "ci.check"), ci);
		assert.equal(recovered.used, 5);
		await prompt(review, "Report the CI failure");
		await respond(review, second, row.run);
		second.release();
		assert.deepEqual(server.errors, []);
	} finally {
		await server.close(ctx);
	}
});

async function replaceWorker(server: TestServer, file: string, code: string): Promise<void> {
	writeFileSync(file, code);
	const applied = await server.apply(ctx);
	assert.equal(applied.record.stopped, null);
	const failures = applied.record.steps.flatMap((step) =>
		step.hosts.filter((host) => host.kind !== "reloaded" || host.failed.length !== 0),
	);
	assert.deepEqual(failures, []);
}

async function applyWorker(review: Review, file: string, code: string): Promise<Panel> {
	await replaceWorker(review.server, file, code);
	return panel(review);
}

async function upgrade(review: Review, file: string, next: string): Promise<void> {
	const original = readFileSync(file, "utf8");
	await prompt(review, "Start the first draft");
	const first = await panel(review);
	const [draft] = readRuns(await first.list({}, ctx));
	assert.ok(draft);
	const { run } = draft;
	const pending = await view(first, run, (s) => s.pending.length === 1);
	const choice = { run, operation: operation(pending, "review"), action: "decide", variant: "approve" };
	first.release();
	const compatible = await applyWorker(review, file, `${original}\nvoid 'compatible build';`);
	assert.equal(operation(readSnapshot(await compatible.inspect({ run }, ctx)), "review"), choice.operation);
	compatible.release();
	const changed = await applyWorker(review, file, next);
	const before = readRuns(await changed.list({}, ctx));
	assert.equal(before[0]?.incompatibleVersion, EXECUTION_VERSION);
	await assert.rejects(changed.act(choice, ctx), /Incompatible workflow execution version/u);
	changed.release();
	const cold = await restart(review);
	assert.deepEqual(readRuns(await cold.list({}, ctx)), before);
	await prompt(review, "Start a new draft");
	const fresh = readRuns(await cold.list({}, ctx)).find((row) => row.run !== run);
	assert.ok(fresh);
	assert.equal(fresh.incompatibleVersion, undefined);
	await view(cold, fresh.run, (s) => s.pending.length === 1);
	cold.release();
	const restored = await applyWorker(review, file, original);
	assert.equal(
		readRuns(await restored.list({}, ctx)).find((row) => row.run === fresh.run)?.incompatibleVersion,
		EXECUTION_VERSION + 1,
	);
	assert.equal(await restored.act(choice, ctx), "accepted");
	const done = await view(restored, run, (s) => s.recording.committedInFlight.length === 0);
	assert.deepEqual(done.recording.committedMarking, { approved: [null] });
	restored.release();
}

async function upgradeServer(
	t: TestContext,
): Promise<{ readonly server: TestServer; readonly file: string; readonly next: string; readonly plugin: string }> {
	const source = process.env.PETRUS_PLUGIN;
	const next = process.env.PETRUS_UPGRADE;
	assert.ok(source && next);
	const dir = mkdtempSync(join(tmpdir(), "upgrade-"));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const plugin = join(dir, "petrus");
	cpSync(source, plugin, { recursive: true });
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], idleMs: 60000 }, ctx);
	t.after(() => server.close(ctx));
	return { server, plugin, file: join(plugin, "worker.ts"), next: readFileSync(next, "utf8") };
}

void test("an execution version change blocks a pending decision across Apply and restart until rollback", async (t) => {
	const { server, plugin, file, next } = await upgradeServer(t);
	const guide = readFileSync(join(plugin, "README.md"), "utf8").split("```js\n")[1]?.split("```")[0];
	assert.ok(guide);
	const script = ["first", "second"].flatMap((request) => [
		callAnswer("codemode", { code: guide.replace("draft-review", request) }),
		"Started",
	]);
	await upgrade(await setup(server, script), file, next);
	assert.deepEqual(server.errors, []);
});

void test("a sleeping task stays blocked after its deadline until a matching worker returns", async (t) => {
	const { server, plugin, file, next } = await upgradeServer(t);
	const original = readFileSync(file, "utf8");
	const h = await testHarness(server, { plugins: [plugin] }, ctx);
	try {
		const bundle = {
			source: `net waiting
(ready) -> [pause]
handler [pause]
  variant elapsed: -> (done)
marking initial (ready) <- ()
final (done)`,
			bindings: { pause: { driver: "delay", config: { delayMs: 3500 } } },
		};
		const started = await call(
			h,
			`const d=await tools.petrus__define({bundle:${JSON.stringify(bundle)}});return await tools.petrus__start({definition:d.definition,request:'wait'})`,
		);
		assert.match(started, /"repeated":false/u);
		const live = (await h.harness(ctx)).durable;
		const delay = async (): Promise<TaskInspection | undefined> =>
			(await live.inspect(ctx)).tasks.find(
				(t) => t.record.kind.includes("petrus.driver") && t.record.kind.includes("delay"),
			);
		let initial = await delay();
		while (initial?.state.kind !== "sleeping") {
			await sleep(15, ctx);
			initial = await delay();
		}
		assert.ok(initial.state.until !== undefined);
		await replaceWorker(server, file, next);
		await h.reload(ctx);
		await sleep(Math.max(initial.state.until - Date.now(), 0) + 50, ctx);
		const blocked = await delay();
		assert.deepEqual(blocked?.state, { kind: "blocked", reason: "missing_task" });
		await h.restart(ctx);
		const cold = (await h.harness(ctx)).durable;
		const task = (await cold.inspect(ctx)).tasks.find((t) => t.record.id === initial.record.id);
		assert.deepEqual(task?.state, blocked.state);
		await replaceWorker(server, file, original);
		await h.reload(ctx);
		await cold.waitForIdle(ctx);
		const done = await call(
			h,
			`const [{run}]=await tools.petrus__list({}); const {marking,used}=await tools.petrus__inspect({run});return [marking,used]`,
		);
		assert.match(done, /\[\{"done":\[null\]\},1\]/u);
		assert.deepEqual(h.errors, []);
	} finally {
		await h.close(ctx);
	}
});
