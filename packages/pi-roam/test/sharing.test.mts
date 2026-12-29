import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SessionId, Static, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as ctx, sessionOf, sleep, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { PagePerson, TestServer, TestThings } from "@earendil-works/pi-roam/v1/testing";
import {
	callAnswer,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { viewTokens } from "@petrus/net-view-model";
import { Console } from "../plugin.ts";
import { readSnapshot } from "../web/snapshot.ts";
import type { Link } from "../sharing.ts";
import { RunOwner, SharedRun } from "../sharing.ts";

const plugin = process.env.PETRUS_PLUGIN;
assert.ok(plugin);
type Client = TestServer["host"];
type Lab = {
	readonly server: TestServer;
	readonly store: TestThings;
	readonly operator: PagePerson;
	readonly project: WorkspaceId;
};
const runs = compile(arr(obj({ run: str() }, { open: true })));

function file(name: string): string {
	return readFileSync(new URL(`../../../examples/roam-workflows/homelab/${name}`, import.meta.url), "utf8");
}
const maintenance = {
	source: file("workflow.pnet"),
	modules: { "window.pnet": file("window.pnet"), "inspection.pnet": file("inspection.pnet") },
	scenario: file("scenario.pnet"),
	plays: [file("maintenance.play")],
};
const inspection = { source: file("check.pnet") };

async function lab(server: TestServer): Promise<Lab> {
	const operator = await owner(server, ctx);
	const store = await thingsStore(server.host, ctx);
	const project = await store.makeWorkspace(
		{
			workspace: store.pi,
			kind: Project.name,
			name: "Homelab",
			input: { folder: server.home },
			by: { kind: operator.kind, person: operator.person },
		},
		ctx,
	);
	return { server, operator, store, project };
}

async function open({ server, store, operator, project }: Lab, name: string, bundle: object): Promise<SessionId> {
	const code = `const d=await tools.petrus__define({bundle:${JSON.stringify(bundle)}});return await tools.petrus__start({request:'homelab',definition:d.definition})`;
	const provider = await testModelProvider(
		server,
		{ workspace: project, by: operator, name, script: [callAnswer("codemode", { code }), "Done"] },
		ctx,
	);
	const input = { location: null, shared: true, model: { provider, model: "faux-1", thinking: "off" } };
	const session = sessionOf(
		await store.makeWorkspace(
			{
				workspace: project,
				kind: SessionWorkspace.name,
				name,
				by: { kind: operator.kind, person: operator.person },
				input,
			},
			ctx,
		),
	);
	await server.host.root(async (root) => {
		const control = await root.get(SessionControl, { session });
		await control.send({ text: "Start the workflow", requestId: "launch", author: operator }, root);
		while ((await control.answer({}, root)).state === "working") await sleep(10, root);
	}, ctx);
	return session;
}

async function started(client: Client, session: SessionId): Promise<string> {
	const local = withTicks(await client.get(Console, { session }, ctx), "read");
	assert.ok(local);
	const list: unknown = JSON.parse(await local.list({}, ctx));
	assert.ok(runs.check(list));
	const row = list.at(0);
	assert.ok(row);
	local.release();
	return row.run;
}

async function checkRoles(
	{ store, operator, project, server }: Lab,
	thing: ThingId,
	input: Static<typeof Link>,
): Promise<void> {
	const { owner: target, origin, arrival } = input;
	assert.ok(arrival);
	const options = { kind: SharedRun.name, name: "Denied", input };
	const colleague = await person(server, { name: "Operator", in: [project] }, ctx);
	const other = await server.client(colleague, ctx);
	const held = withTicks(await other.get(SharedRun.contract, { workspace: origin, thing }, ctx), "send");
	assert.ok(held);
	assert.equal((await held.inspect({}, ctx))?.used, 1);
	const party = { kind: colleague.kind, person: colleague.person };
	const by = { kind: operator.kind, person: operator.person };
	await store.setRole({ workspace: origin, party, role: "viewer", source: { kind: "manual" }, by }, ctx);
	assert.equal((await held.inspect({}, ctx))?.arrival, null);
	assert.equal(await held.signal(arrival, ctx), "unavailable");
	await store.unsetRole({ workspace: origin, party }, ctx);
	await store.setRole(
		{
			workspace: target,
			party,
			role: "none",
			source: { kind: "manual" },
			by,
		},
		ctx,
	);
	assert.equal(await held.inspect({}, ctx), null);
	assert.equal(await held.signal(arrival, ctx), "unavailable");
	const denied = withTicks(await other.get(Workspace, { workspace: project }, ctx), "make");
	assert.ok(denied);
	await assert.rejects(denied.makeThing(options, ctx));
}

async function scheduled(client: Client, session: SessionId, run: string): Promise<void> {
	const local = withTicks(await client.get(Console, { session }, ctx), "read");
	assert.ok(local);
	try {
		const read = async (): Promise<ReturnType<typeof readSnapshot>> =>
			readSnapshot(await local.inspect({ run }, ctx));
		let result = await read();
		while (viewTokens(result.recording.committedMarking, "window.scheduled").length === 0) {
			await sleep(10, ctx);
			result = await read();
		}
		assert.deepEqual(result.recording.committedMarking, { "window.scheduled": [null] });
	} finally {
		local.release();
	}
}

void test("two homelab sessions inspect one owner and concurrently report one inspection", async () => {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], idleMs: 60000 }, ctx);
	try {
		const setup = await lab(server);
		const { project, store, operator } = setup;
		const client = await server.client(operator, ctx);
		const target = await open(setup, "Maintenance", maintenance);
		const run = await started(client, target);
		const origin = await open(setup, "Inspection", inspection);
		const sourceRun = await started(client, origin);
		const arrival = { sourceRun, transition: "inspection.report" };
		const input = { owner: target, origin, run, arrival };
		const make = withTicks(await client.get(Workspace, { workspace: project }, ctx), "make");
		assert.ok(make);
		const options = { kind: SharedRun.name, name: "Window", input };
		await assert.rejects(store.make({ ...options, workspace: project, by: { kind: "agent", session: origin } }, ctx));
		const { thing } = await make.makeThing(options, ctx);
		const outside = withTicks(await client.get(SharedRun.contract, { workspace: project, thing }, ctx), "read");
		assert.ok(outside);
		assert.equal(await outside.inspect({}, ctx), null);
		const shared = withTicks(await client.get(SharedRun.contract, { workspace: origin, thing }, ctx), "send");
		assert.ok(shared);
		await assert.rejects(
			make.makeThing({ ...options, input: { ...input, arrival: { ...arrival, sourceRun: "999" } } }, ctx),
		);
		await assert.rejects(
			make.makeThing({ ...options, input: { ...input, arrival: { ...arrival, transition: "window.record" } } }, ctx),
		);
		const before = await shared.inspect({}, ctx);
		assert.ok(before);
		assert.equal(before.used, 0);
		assert.deepEqual(before.arrival, arrival);
		const outcomes = await Promise.all([shared.signal(arrival, ctx), shared.signal(arrival, ctx)]);
		assert.deepEqual(outcomes.sort(), ["applied", "repeated"]);
		assert.equal(await shared.signal({ ...arrival, sourceRun: "999" }, ctx), "unavailable");
		assert.equal(await shared.signal({ ...arrival, transition: "window.record" }, ctx), "unavailable");
		const view = await make.makeThing({ ...options, input: { ...input, arrival: null } }, ctx);
		const readOnly = withTicks(
			await client.get(SharedRun.contract, { workspace: origin, thing: view.thing }, ctx),
			"send",
		);
		assert.ok(readOnly);
		assert.equal(await readOnly.signal(arrival, ctx), "unavailable");
		await scheduled(client, target, run);
		assert.equal((await readOnly.inspect({}, ctx))?.used, 1);
		await checkRoles(setup, thing, input);
		const by = { kind: operator.kind, person: operator.person };
		const nested = await store.makeWorkspace(
			{ workspace: project, kind: Project.name, name: "Server room", input: { folder: server.home }, by },
			ctx,
		);
		await store.moveWorkspace({ parent: project, workspace: target, to: nested }, ctx);
		assert.equal(await shared.inspect({}, ctx), null);
		await assert.rejects(make.makeThing(options, ctx));
		await store.moveWorkspace({ parent: nested, workspace: target, to: project }, ctx);
		assert.equal((await shared.inspect({}, ctx))?.used, 1);
		const runtime = (await server.host.registry(ServerRuntime, ctx)).value;
		const incarnation = runtime.currentWorker(target);
		assert.ok(incarnation);
		await assert.rejects(client.get(RunOwner, { session: target, incarnation }, ctx));
		const runner = await runtime.runner(ctx);
		assert.ok(runner);
		await runner.stop(target);
		assert.equal(runtime.currentWorker(target), undefined);
		assert.equal(await shared.inspect({}, ctx), null);
		assert.equal(await shared.signal(arrival, ctx), "unavailable");
		assert.equal(runtime.currentWorker(target), undefined);
		assert.equal(await started(client, target), run);
		assert.notEqual(runtime.currentWorker(target), incarnation);
		// A reconnected route may resolve to the new process with the original request's parameters.
		await server.host.root(async (root) => {
			const stale = await root.get(RunOwner, { session: target, incarnation });
			await assert.rejects(stale.inspect({ run }, root), { code: "forbidden" });
			await assert.rejects(stale.deliver({ run, request: "shared:stale", transition: arrival.transition }, root), {
				code: "forbidden",
			});
		}, ctx);
		assert.equal(await shared.signal(arrival, ctx), "repeated");
		assert.equal((await shared.inspect({}, ctx))?.used, 1);
		await runner.stop(target);
		await store.setArchived({ parent: project, workspace: target, archived: true }, ctx);
		assert.equal(await shared.inspect({}, ctx), null);
		assert.equal(await shared.signal(arrival, ctx), "unavailable");
		assert.deepEqual(server.errors, []);
	} finally {
		await server.close(ctx);
	}
});
