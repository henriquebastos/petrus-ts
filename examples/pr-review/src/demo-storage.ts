import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { HarnessOptions } from "@earendil-works/pi-durable";
import { equal } from "@earendil-works/pi-schema";
import type { MaterializedRevision, OpenedHostStorage, RevisionStore } from "@petrus/host";
import { openHostStorage } from "@petrus/host";
import type { Recording } from "@petrus/net-view-model";
import type { NetInstance, Runtime, StartBudget } from "@petrus/runtime";
import { recordingFromSnapshots } from "@petrus/runtime-replay";

type Session = {
	readonly harness: Harness;
	readonly readSince: (afterSeq: number | undefined) => Promise<readonly MaterializedRevision[]>;
	readonly instance: NetInstance;
	readonly recording: (title: string, source: string) => Promise<Recording>;
	readonly close: () => Promise<void>;
};

/** Both demos export revisions from the same SQLite storage that the host uses. */
export async function openDemoStorage(
	runtime: Runtime,
	options: Pick<HarnessOptions, "now" | "onWake">,
): Promise<Session> {
	const dir = await mkdtemp(join(tmpdir(), "petrus-demo-"));
	let opened: OpenedHostStorage | undefined;
	let harness: Harness | undefined;
	async function close(): Promise<void> {
		try {
			await harness?.close(context);
		} finally {
			try {
				await opened?.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	}
	try {
		const registry = createRegistry();
		registry.install(runtime.extension);
		opened = await openHostStorage({ sqlitePath: join(dir, "demo.db") }, context);
		const revisions = opened.revisionStore;
		harness = await Harness.open(opened.storage, { ...options, registry, models: createModels() }, context);
		const instance = runtime.instance(harness, (await harness.root(context)).id);
		return {
			harness,
			instance,
			close,
			readSince: async (afterSeq) =>
				revisions.readRevisionsSince(
					instance.conversationId,
					afterSeq,
					100,
					await instance.budget(context),
					context,
				),
			recording: (title, source) => exportRecording(revisions, runtime, instance, title, source),
		};
	} catch (error) {
		await close();
		throw error;
	}
}

async function exportRecording(
	revisions: RevisionStore,
	runtime: Runtime,
	instance: NetInstance,
	title: string,
	source: string,
): Promise<Recording> {
	const state = await instance.state(context);
	if (Object.keys(state.activeFirings).length > 0) throw new Error("The recording has unfinished operations");
	const snapshots = await readAll(revisions, instance, state.budget);
	const recording = recordingFromSnapshots({
		net: runtime.net,
		graphVersion: state.graphVersion,
		title,
		source,
		snapshots,
	});
	if (!equal(recording.committedMarking, state.marking))
		throw new Error("Playback differs from the committed marking");
	return recording;
}

async function readAll(
	revisions: RevisionStore,
	instance: NetInstance,
	budget: StartBudget,
): Promise<readonly MaterializedRevision[]> {
	const snapshots: MaterializedRevision[] = [];
	for (;;) {
		const page = await revisions.readRevisionsSince(
			instance.conversationId,
			snapshots.at(-1)?.seq,
			100,
			budget,
			context,
		);
		if (page.length === 0) return snapshots;
		snapshots.push(...page);
	}
}
