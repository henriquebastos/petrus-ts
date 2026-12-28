import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { int, obj, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
// The demo exports Chord’s BACKGROUND_CONTEXT. Only the workspaces, not the root, depend on Chord.
import { context } from "../examples/pr-review/src/run.ts";
import { asConversationId, openHostStorage, openPetrusHost } from "../packages/host/src/index.ts";
import type {
	MaterializedRevision,
	OpenedHostStorage,
	PetrusHost,
	StartInstanceResult,
} from "../packages/host/src/index.ts";
import { readNet } from "../packages/net-text/src/index.ts";
import { readRecording } from "../packages/net-view-model/src/index.ts";
import type { Recording } from "../packages/net-view-model/src/index.ts";
import { transitionId } from "../packages/petri-net/src/index.ts";
import type { InputArc, Net, Transition } from "../packages/petri-net/src/index.ts";
import { recordingFromSnapshots } from "../packages/runtime-replay/src/index.ts";
import { runExec } from "./e2e-helpers.ts";
import { parseJson } from "./json.ts";

// Dispatch waits for a human. A later hold enables revoke, invalidating both tests before the decision.
const pnetSource = `net warehouse
colour Order = "contract" | "invoice"
place (paid): Order
place (packed): Order
place (approved): Order
place (hold): Order
place (shipment): Order
place (audit): Order
marking initial (packed) <- "contract"
marking initial (approved) <- "contract"
[pay] -"contract"-> (paid)
[flag] -"contract"-> (hold)
(paid) -order-> [dispatch]
(packed) -"contract"-> [dispatch]
(approved) -order->? [dispatch]
(hold) -order->0 [dispatch]
handler [dispatch]
  variant ok: -order-> (shipment), -order-> (audit), -order-> (audit)
(approved) -order-> [revoke]
(hold) -order->? [revoke]
(shipment) -order-> [publish]
`;

const bookmark = obj({ instanceId: int(), versionId: str(), before: int(), seq: int(), sink: int() });
type Bookmark = Static<typeof bookmark>;
const binding = { order: "contract" };
const inputs = [
	{ arcId: "input:dispatch:0", place: "paid", tokens: ["contract"] },
	{ arcId: "input:dispatch:1", place: "packed", tokens: ["contract"] },
];
const tests = [
	{ arcId: "read:dispatch:0", kind: "read", place: "approved", tokens: ["contract"] },
	{ arcId: "inhibitor:dispatch:0", kind: "inhibitor", place: "hold", tokens: ["contract"] },
];
const outputs = [
	{ arcId: "output:dispatch:ok:0", place: "shipment", tokens: ["contract"] },
	{ arcId: "output:dispatch:ok:1", place: "audit", tokens: ["contract"] },
	{ arcId: "output:dispatch:ok:2", place: "audit", tokens: ["contract"] },
];
const finalMarking = { hold: ["contract"], audit: ["contract", "contract"] };

async function deliver(host: PetrusHost, instanceId: StartInstanceResult["instanceId"], name: string): Promise<void> {
	const events = [{ transition: transitionId(name) }];
	assert.equal((await host.deliver({ instanceId, deliveryKey: name, events })).kind, "applied");
	await host.waitUntilQuiescent();
}

async function verifySink(host: PetrusHost, { instanceId, versionId }: StartInstanceResult): Promise<Bookmark> {
	await host.waitUntilQuiescent();
	const end = await host.snapshot(instanceId);
	assert.ok(end);
	assert.deepEqual(end.budget, { ceiling: 3, used: 3, paused: false });
	assert.deepEqual(end.state.marking, finalMarking);
	assert.deepEqual(end.inFlight, []);
	assert.equal(end.scheduling.status, "idle");
	const { entries } = await host.listRevisions(instanceId);
	// Locate the target by the commit boundaries, without materializing it even in the writer.
	assert.equal(entries.length, 9);
	const [before, dispatch, reserve, sink] = entries.slice(-4);
	assert.ok(before);
	assert.ok(dispatch);
	assert.ok(reserve);
	assert.ok(sink);
	assert.ok(dispatch.seq > before.seq + 1, "expected a sparse revision before dispatch");
	const { snapshot } = await host.readRevision(instanceId, reserve.seq);
	assert.deepEqual(snapshot.lastChange?.started, ["publish/5"]);
	assert.deepEqual(snapshot.marking, finalMarking);
	assert.deepEqual(end.state.lastChange?.completed, [
		{
			id: "publish/5",
			transition: "publish",
			binding,
			variant: "done",
			value: null,
			startedAt: 30,
			completedAt: 30,
			inputs: [{ arcId: "input:publish:0", place: "shipment", tokens: ["contract"] }],
			tests: [],
			outputs: [],
		},
	]);
	return { instanceId, versionId, before: before.seq, seq: dispatch.seq, sink: sink.seq };
}

async function writeHistory(sqlitePath: string): Promise<Bookmark> {
	assert.equal(existsSync(sqlitePath), false, "expected a fresh SQLite path");
	let now = 10;
	const host = await openPetrusHost({
		sqlitePath,
		clock: { now: () => now },
		nonce: randomUUID,
		setTimer: (callback, delay) => {
			const timer = setTimeout(callback, delay);
			return () => {
				clearTimeout(timer);
			};
		},
	});
	try {
		const { workflowId } = await host.deploy({
			workflowId: "warehouse",
			pnetSource,
			startLimit: 3,
			bindings: { dispatch: { driver: "human", config: { prompt: "Send?" } } },
		});
		const instance = await host.start({ workflowId });
		const { instanceId } = instance;
		await host.waitUntilQuiescent();
		await deliver(host, instanceId, "pay");
		const start = await host.snapshot(instanceId);
		assert.ok(start);
		assert.deepEqual(start.state.marking, { approved: ["contract"] });
		assert.deepEqual(start.inFlight[0]?.inputs, inputs);
		assert.deepEqual(start.inFlight[0].tests, tests);
		assert.equal(start.pendingOps[0]?.operationId, "dispatch/2");
		now = 20;
		await deliver(host, instanceId, "flag");
		const changed = await host.snapshot(instanceId);
		assert.ok(changed);
		assert.deepEqual(changed.state.marking, { hold: ["contract"] });
		assert.deepEqual(changed.inFlight, start.inFlight);
		assert.equal(changed.state.lastChange?.completed[0]?.transition, "revoke");
		now = 30;
		const signal = await host.decide({ instanceId, operationId: "dispatch/2", decision: { variant: "ok" } });
		assert.equal(signal.accepted, true);
		return await verifySink(host, instance);
	} finally {
		await host.close();
	}
}

if (import.meta.main) {
	const sqlitePath = process.argv[2];
	assert.ok(sqlitePath);
	process.stdout.write(JSON.stringify(await writeHistory(sqlitePath)));
}

// Keep the authored topology but trap evaluation, even when a caller swallows the error.
function playbackNet(calls: string[]): Net {
	const parsed = readNet(pnetSource);
	assert.ok(parsed.ok);
	const net = parsed.value.net;
	const trap = (label: string) => (): never => {
		calls.push(label);
		throw new Error(`playback ran ${label}`);
	};
	const input = (arc: InputArc): InputArc =>
		arc.expression === undefined ? arc : { ...arc, expression: trap("input or read") };
	const transitions = net.transitions.map(({ inputs, reads, inhibitors, outputs, variants, ...rest }): Transition => {
		const base = {
			...rest,
			guard: trap("guard"),
			inputs: inputs.map(input),
			reads: (reads ?? []).map(input),
			inhibitors: (inhibitors ?? []).map((arc) => ({ ...arc, expression: trap("inhibitor") })),
		};
		if (outputs !== undefined)
			return { ...base, outputs: outputs.map((arc) => ({ ...arc, expression: trap("output") })) };
		const blocked = Object.entries(variants).map(
			([name, variant]) =>
				[
					name,
					{
						...variant,
						outputs: variant.outputs.map((arc) => ({ ...arc, expression: trap("output") })),
					},
				] as const,
		);
		return { ...base, variants: Object.fromEntries(blocked) };
	});
	return { ...net, transitions };
}

function traceReads({ storage }: OpenedHostStorage, target: number): number[] {
	const reads: number[] = [];
	const find = storage.findDocument.bind(storage);
	const read = storage.document.bind(storage);
	storage.findDocument = (address, at, ctx) => {
		assert.equal(at, "current", "only live document identity lookup is allowed");
		return find(address, at, ctx);
	};
	storage.document = (id, at, ctx) => {
		reads.push(Number(at));
		assert.equal(at, target, "non-target revision read");
		return read(id, at, ctx);
	};
	return reads;
}

function checkRecording(recording: Recording, { seq, versionId }: Bookmark): void {
	assert.equal(recording.frames.length, 1);
	const [frame] = recording.frames;
	assert.equal(frame?.kind, "complete");
	assert.equal(frame.seq, seq);
	assert.equal(frame.graphVersion, versionId);
	assert.equal(frame.started, undefined);
	assert.equal(frame.enabledError, undefined);
	assert.deepEqual(frame.inFlight, []);
	assert.deepEqual(frame.marking, { ...finalMarking, shipment: ["contract"] });
	assert.deepEqual(frame.enabled, [
		{ transition: "pay", binding: {} },
		{ transition: "flag", binding: {} },
		{ transition: "publish", binding },
	]);
	assert.deepEqual(frame.completed, [
		{
			id: "dispatch/2",
			transition: "dispatch",
			binding,
			startedAt: 10,
			completedAt: 30,
			inputs,
			tests,
			variant: "ok",
			value: null,
			outputs,
		},
	]);
	assert.deepEqual(recording.arcs.find((arc) => arc.id === "read:dispatch:0")?.readVariables, ["order"]);
	assert.deepEqual(readRecording(recording), recording);
	const [dispatch] = frame.completed;
	assert.ok(dispatch);
	const wrongOrder = dispatch.tests.map((test) => (test.kind === "read" ? { ...test, tokens: ["invoice"] } : test));
	for (const evidence of [[], wrongOrder]) {
		const invalid = { ...frame, completed: [{ ...dispatch, tests: evidence }] };
		assert.throws(
			() => readRecording({ ...recording, frames: [invalid] }),
			/invalid format/,
			evidence.length === 0 ? "accepted missing tests" : "accepted read tokens inconsistent with the order binding",
		);
	}
}

/** The writer and its policy have exited. Reopen just the production history reader, with no scheduler or registry. */
export async function coldRecording(tmpRoot: string, env: NodeJS.ProcessEnv): Promise<Recording> {
	const sqlitePath = join(tmpRoot, "warehouse.sqlite");
	const writer = runExec(process.execPath, [import.meta.filename, sqlitePath], { env });
	assert.equal(writer.exitCode, 0, writer.stderr);
	const target = parseJson(writer.stdout, bookmark);
	const { instanceId, seq, versionId } = target;
	const calls: string[] = [];
	const net = playbackNet(calls);
	const opened = await openHostStorage({ sqlitePath }, context);
	try {
		const reads = traceReads(opened, seq);
		const seek = (at: number): Promise<MaterializedRevision> =>
			opened.revisionStore.readRevision(
				asConversationId(instanceId),
				at,
				{ ceiling: 3, used: 0, paused: false },
				context,
			);
		const start = performance.now();
		const revision = await seek(seq);
		const seekMs = performance.now() - start;
		assert.deepEqual(revision.snapshot.lastChange?.started, []);
		assert.deepEqual(revision.snapshot.budget, { ceiling: 3, used: 2, paused: false });
		const recording = recordingFromSnapshots({
			net,
			graphVersion: versionId,
			title: "Warehouse",
			source: "SQLite",
			snapshots: [revision],
		});
		checkRecording(recording, target);
		assert.deepEqual(calls, []);
		assert.deepEqual(reads, [seq]);
		const evidence = {
			...target,
			seekMs,
			bytes: statSync(sqlitePath).size,
			reads: [...reads],
			engineCalls: calls.length,
		};
		// Negative controls after the cold seek. A gap must not reach Storage.document; a real earlier revision must trip the fence.
		await assert.rejects(seek(seq - 1), /does not exist/);
		await assert.rejects(seek(target.before), /non-target revision read/);
		assert.deepEqual(reads, [seq, target.before]);
		process.stdout.write(`[Cold frame] ${JSON.stringify(evidence)}\n`);
		return recording;
	} finally {
		await opened.close(context);
	}
}
