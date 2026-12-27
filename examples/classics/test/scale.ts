import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { CommitPublication, CommitResult, Seq, StorageWrite, TaskId } from "@earendil-works/pi-durable";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { Marking, Net, Token, Transition } from "@petrus/petri-net";
import { definitionOrder } from "@petrus/petri-net";
import type { Execution, NetInstanceSnapshot } from "@petrus/runtime";
import { createRuntime, parseNetInstanceRecord } from "@petrus/runtime";
import { diningPhilosophers, initialMarking as table } from "../src/dining-philosophers.ts";
import { initialMarking as orders, orderProcess, orderProcessHandlers } from "../src/order-process.ts";
import { clock, context } from "./disk.ts";

/** The nets that `pnpm scale` (scripts/scale.ts) and the count budgets in `test/scale.test.ts` run. */
export type ScaleNet = "philosophers" | "orders";

/**
 * What one run of a net cost, in counts. A run at size N has N philosophers, each eating once, or N orders. N is 2 or
 * more: with one philosopher, fork 0 is both forks, so nothing can eat.
 */
export type ScaleRun = {
	/** The size of the JSON of each storage commit, in commit order. The tokens are ASCII, so these are bytes. */
	readonly writes: readonly number[];
	readonly starts: number;
	readonly schedulerCount: number;
	/** The size of the JSON of the final net-instance state, in bytes. */
	readonly stateBytes: number;
	readonly stateHashes: readonly string[];
	readonly taskCount: number;
	readonly net: Net;
	readonly state: NetInstanceSnapshot;
	readonly states: readonly NetInstanceSnapshot[];
	readonly otherWork: readonly { readonly guards: number; readonly tokenKeys: number }[];
	readonly work: readonly { readonly guards: number; readonly tokenKeys: number }[];
};

type ScaleProbe = { readonly takeTokenKeys: () => number; readonly recordStates: boolean };

/** Runs `net` at `size` on Durable's memory storage until no task is left. Each handler's work ends at once. */
export function runAtScale(
	net: ScaleNet,
	size: number,
	probe: ScaleProbe = { takeTokenKeys: () => 0, recordStates: false },
): Promise<ScaleRun> {
	const names = (prefix: string): readonly string[] =>
		Array.from({ length: size }, (_, index) => `${prefix}${String(index)}`);
	if (net === "philosophers") {
		const { net, executions } = diningPhilosophers(size, { eat: () => Promise.resolve() });
		return runToQuiet(net, executions, table(size, names("p")), probe);
	}
	const declined = new Set<Token>(names("o").filter((_, index) => index % 3 === 0));
	const shop = {
		reserve: () => Promise.resolve(true),
		charge: (order: Token) => Promise.resolve(!declined.has(order)),
		undo: () => Promise.resolve(),
	};
	return runToQuiet(orderProcess, orderProcessHandlers(shop), orders(names("o")), probe);
}

/** Memory storage that records the size of each commit. */
class CountingStorage extends MemoryStorage {
	readonly writes: number[] = [];
	readonly taskIds = new Set<TaskId>();
	readonly schedulers = new Set<TaskId>();

	override commit(
		batches: readonly (readonly StorageWrite[])[],
		receive: (index: number, seq: Seq) => void,
		commitContext: Context,
	): Promise<CommitResult> {
		for (const writes of batches) {
			this.writes.push(JSON.stringify(writes).length);
			for (const write of writes) {
				if (write.type !== "task") continue;
				this.taskIds.add(write.value.id);
				if (write.value.kind.startsWith("petrus.scheduler.")) this.schedulers.add(write.value.id);
			}
		}
		return super.commit(batches, receive, commitContext);
	}
}

async function runToQuiet(
	net: Net,
	executions: readonly Execution[],
	tokens: Marking,
	probe: ScaleProbe,
): Promise<ScaleRun> {
	let guards = 0;
	const countGuard = <T extends Pick<Transition, "guard">>(transition: T): T => ({
		...transition,
		guard: (binding) => {
			guards += 1;
			return transition.guard(binding);
		},
	});
	const transitions = net.transitions.map(countGuard);
	const options = {
		name: "scale",
		net: { ...net, transitions },
		policy: definitionOrder,
		clock,
		executions: executions.map((registered) => {
			const transition = transitions.find((t) => t.id === registered.transition.id);
			if (transition === undefined) throw new Error("Missing measured transition");
			return { ...registered, transition };
		}),
		startLimit: Object.values(tokens).reduce((total, values) => total + values.length, 0) * 4,
		nonce: randomUUID(),
	};
	const runtime = createRuntime(options);
	const registry = createRegistry();
	registry.install(runtime.extension);
	const storage = new CountingStorage();
	const harness = await Harness.open(storage, { models: createModels(), registry, now: clock.now }, context);
	try {
		const root = await harness.root(context);
		const instance = runtime.instance(harness, root.id);
		const stateHashes: Promise<string>[] = [];
		const states: Promise<NetInstanceSnapshot>[] = [];
		const otherWork: { guards: number; tokenKeys: number }[] = [];
		const work: { readonly guards: number; readonly tokenKeys: number }[] = [];
		probe.takeTokenKeys();
		const record = (publication: CommitPublication): void => {
			const change = publication.changes.find(
				(change) => change.type === "document" && change.record.kind === "petrus.net-instance",
			);
			const counts = { guards, tokenKeys: probe.takeTokenKeys() };
			guards = 0;
			if (change?.type !== "document" || change.kind !== "change") {
				otherWork.push(counts);
				return;
			}
			work.push(counts);
			if (probe.recordStates) {
				const committed = JSON.stringify(
					parseNetInstanceRecord(change.value, { ceiling: options.startLimit, used: 0, paused: false }),
				);
				const state = instance.state(context);
				states.push(state);
				stateHashes.push(state.then((state) => hashState(state, committed)));
			}
		};
		harness.observeCommits({ advance: record, end: () => undefined });
		await instance.initialize(tokens, context);
		harness.resume();
		await harness.waitForIdle(context);
		const state = await instance.state(context);
		return {
			writes: storage.writes,
			taskCount: storage.taskIds.size,
			net: runtime.net,
			state,
			states: await Promise.all(states),
			starts: state.budget.used,
			schedulerCount: storage.schedulers.size,
			stateBytes: JSON.stringify(state).length,
			stateHashes: await Promise.all(stateHashes),
			work,
			otherWork,
		};
	} finally {
		await harness.close(context);
	}
}

/** Check the publication too, so an asynchronous state read cannot silently observe a later commit. */
function hashState(state: NetInstanceSnapshot, committed: string): string {
	const json = JSON.stringify(state);
	if (json !== committed) throw new Error("state() did not read the published net commit");
	return createHash("sha256").update(json).digest("hex");
}
