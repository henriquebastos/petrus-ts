import type { ConversationId, Harness, TaskInspection } from "@earendil-works/pi-durable";
import type { Net } from "@petrus/petri-net";
import type { ActiveFiring, Runtime } from "../src/index.ts";
import type { NetInstanceRecord } from "../src/net-instance-record.ts";
import { netInstanceRecord } from "../src/net-instance-record.ts";
import { context, createClock, createDisk } from "./disk.ts";
import { createService, firstEvents, jobsOptions } from "./handler-properties.ts";
import type { RuntimeFactory } from "./properties.ts";
import { lastState } from "./properties.ts";

/** How a test breaks the net instance in a conversation so coordinator settlement meets the corruption. */
export type Breakage = (harness: Harness, conversationId: ConversationId, runtime: Runtime) => Promise<void>;

/** Mutates the stored net instance after `work` has been reserved and its coordinator is live. */
export function afterEnqueue(plant: ((draft: NetInstanceRecord) => void) | undefined): Breakage {
	return async (harness, conversationId) => {
		if (plant !== undefined) {
			await harness.commit(async (tx) => {
				const draft = await tx.doc(netInstanceRecord, conversationId);
				plant(draft);
				draft.stamp = "";
			}, context);
		}
	};
}

/** A stored instance whose active firings were wiped while the coordinator still runs. */
export function missingActiveFiring(draft: NetInstanceRecord): void {
	draft.activeFirings = {};
}

/** A stored instance that names another net. */
export function otherNet(draft: NetInstanceRecord): void {
	draft.net = "other";
}

/** A stored marking with a place outside the net. */
export function lostPlace(draft: NetInstanceRecord): void {
	draft.marking = { lost: ["j1"] };
}

export type BrokenRun = {
	readonly settled: string;
	readonly idle: boolean;
	readonly reports: readonly string[];
	readonly task: string | undefined;
	readonly commits: number;
	readonly inFlight: readonly ActiveFiring[];
};

/**
 * Delivers job j1, lets the scheduler reserve `work` and start the worker (paused), runs `breakage` on the stored
 * instance, releases the worker so coordinator settlement meets the corruption, and reports the coordinator outcome.
 */
export async function brokenRun(factory: RuntimeFactory, net: Net, breakage: Breakage): Promise<BrokenRun> {
	const clock = createClock();
	let releaseWorker: (() => void) | undefined;
	let workerEntered: (() => void) | undefined;
	const entered = new Promise<void>((resolve) => {
		workerEntered = resolve;
	});
	const hold = new Promise<void>((resolve) => {
		releaseWorker = resolve;
	});
	const service = createService(
		() => disk.history(),
		async () => {
			workerEntered?.();
			await hold;
		},
	);
	const runtime = factory({ ...jobsOptions(service, clock), net });
	const disk = createDisk([runtime.extension], clock);
	const { harness, settle } = await disk.open();
	try {
		const root = await harness.root(context);
		await runtime.instance(harness, root.id).deliver(firstEvents(["j1"]), context);
		harness.resume();
		await entered;
		await breakage(harness, root.id, runtime);
		const broken = disk.history().length;
		const coordinator = (await harness.inspect(context)).tasks.find((item) =>
			item.record.kind.startsWith("petrus.coordinator."),
		);
		if (coordinator === undefined) {
			throw new Error("the breakage started no coordinator task");
		}
		releaseWorker?.();
		const settled = await settle().then(
			() => "settled",
			(error: unknown) => String(error),
		);
		const idle = settled === "settled" && (await harness.waitForIdle(context).then(() => true));
		return {
			settled,
			idle,
			reports: disk.reports().map(String),
			task: await outcomeOf(harness, coordinator),
			commits: disk.history().length - broken,
			inFlight: Object.values(lastState(disk.history()).activeFirings),
		};
	} finally {
		await harness.close(context);
	}
}

async function outcomeOf(harness: Harness, task: TaskInspection): Promise<string | undefined> {
	const state = (await harness.getTask(task.record.id, context))?.state;
	return state?.status === "terminal" ? state.outcome.status : state?.status;
}
