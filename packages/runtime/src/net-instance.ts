import type { TaskId } from "@earendil-works/pi-durable";
import type {
	ArcMovement,
	Binding,
	BindingElement,
	HandlerResult,
	Marking,
	Token,
	TransitionId,
} from "@petrus/petri-net";

/** Non-consuming read or inhibitor arc evidence recorded when a firing starts. */
export type TestEvidence = {
	readonly arcId: string;
	readonly kind: "read" | "inhibitor";
	readonly place: string;
	readonly tokens: readonly Token[];
};

/** One reserved internal firing currently in flight. */
export type ActiveFiring = {
	readonly id: string;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly startedAt: number;
	readonly inputs: readonly ArcMovement[];
	readonly tests: readonly TestEvidence[];
	readonly coordinatorTaskId: number;
};

/**
 * One completed firing (either an internal firing that finished or an external source firing that began and completed
 * in the same commit). Carries full reservation evidence so a completion revision is self-contained on cold seek.
 */
export type CompletedFiring = {
	readonly id: string;
	readonly transition: TransitionId;
	readonly binding: Binding;
	readonly startedAt: number;
	readonly completedAt: number;
	readonly inputs: readonly ArcMovement[];
	readonly tests: readonly TestEvidence[];
	readonly variant: string;
	readonly value: Token;
	readonly outputs: readonly ArcMovement[];
};

/** Enabled binding elements captured at write time, distinguishing inspection failures from empty enabled sets. */
export type EnabledSnapshot =
	| { readonly kind: "ok"; readonly elements: readonly BindingElement[] }
	| { readonly kind: "error"; readonly message: string };

/** What kind of commit produced a net instance revision. */
export type ChangeKind = "init" | "external" | "reserve" | "complete" | "budget";

/** Self-contained animation change recorded for one net instance revision. */
export type LastChange = {
	readonly kind: ChangeKind;
	readonly at: number;
	readonly started: readonly string[];
	readonly completed: readonly CompletedFiring[];
};

/** Durable start-credit ceiling, cumulative internal starts, and pause state. */
export type StartBudget = { readonly ceiling: number; readonly used: number; readonly paused: boolean };

/** Complete self-contained snapshot of one net instance revision. */
export type NetInstanceSnapshot = {
	readonly net: string;
	readonly graphVersion: string;
	readonly initialized: boolean;
	readonly marking: Marking;
	readonly enabled: EnabledSnapshot;
	readonly activeFirings: Readonly<Record<string, ActiveFiring>>;
	readonly budget: StartBudget;
	readonly lastChange: LastChange | null;
};

/** One host-supplied source event in an ordered atomic delivery batch. */
export type SourceEvent = {
	readonly transition: TransitionId;
	readonly binding?: Binding | undefined;
	readonly result?: HandlerResult | undefined;
};

/** Result of an atomic host delivery of one or more ordered source events. */
export type Delivered = {
	readonly at: number;
	readonly firings: readonly CompletedFiring[];
};

/** Result of one-time initial marking setup. */
export type Initialized =
	| { readonly kind: "initialized"; readonly at: number; readonly marking: Marking }
	| { readonly kind: "already-initialized"; readonly marking: Marking };

/** Observable state of the durable scheduling task for one net instance. */
export type SchedulingStatus =
	| { readonly status: "idle" }
	| { readonly status: "paused" }
	| { readonly status: "scheduled"; readonly taskId: TaskId }
	| { readonly status: "blocked"; readonly taskId: TaskId; readonly blocked: string }
	| { readonly status: "faulted"; readonly taskId: TaskId; readonly reason: string };

/**
 * A bug that the runtime finds in a net instance or its net, such as a stored marking that does not fit the net or an
 * invalid completion. A commit with the same input throws it again, so a task that meets it ends faulted.
 */
export class BrokenNetInstance extends Error {
	/** Stable error name used in task fault reports. */
	override readonly name = "BrokenNetInstance";
}
