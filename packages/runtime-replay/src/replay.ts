import type { Net } from "@petrus/petri-net";
import type {
	NetGraph,
	Recording,
	ViewArcMovement,
	ViewCompletedFiring,
	ViewFrame,
	ViewInFlight,
	ViewMarking,
	ViewTestEvidence,
} from "@petrus/net-view-model";
import { hasValidTestEvidence, projectNet } from "@petrus/net-view-model";
import type { ActiveFiring, CompletedFiring, LastChange, NetInstanceSnapshot } from "@petrus/runtime";

/**
 * Converts one persisted `NetInstanceSnapshot` directly into a self-contained `ViewFrame`.
 * Never invokes guards, arc expressions, or selection policies, and never requires an earlier revision.
 */
export function frameFromSnapshot(snapshot: NetInstanceSnapshot, seq?: number): ViewFrame {
	const frame = materialize({ snapshot, seq });
	checkEvidence([frame]);
	return frame;
}

export function framesForGraph(graph: NetGraph, revisions: readonly SnapshotRevision[]): ViewFrame[] {
	const frames = revisions.map(materialize);
	checkEvidence(frames, graph);
	return frames;
}

function checkEvidence(frames: readonly ViewFrame[], graph?: NetGraph): void {
	if (!hasValidTestEvidence(frames, graph)) {
		throw new TypeError("Invalid test evidence in a net revision. Check the input arcs, tests and read bindings.");
	}
}

function materialize({ snapshot, seq }: SnapshotRevision): ViewFrame {
	checkSnapshotGraphVersion(snapshot, undefined);
	const common = commonFields(snapshot, seq);
	const change = snapshot.lastChange;
	if (change === null || change.kind === "init") {
		return { kind: "initial", label: "Initial marking", at: change?.at ?? null, binding: {}, ...common };
	}
	return frameForChange(snapshot, change, common);
}

function frameForChange(snapshot: NetInstanceSnapshot, change: LastChange, common: CommonFrame): ViewFrame {
	if (change.kind === "external") return externalFrame(change, common);
	if (change.kind === "reserve") return reserveFrame(snapshot, change, common);
	if (change.kind === "complete") return completeFrame(change, common);
	const label = snapshot.budget.paused ? "Budget paused" : "Budget updated";
	return { kind: "budget", label, at: change.at, binding: {}, ...common };
}

type CommonFrame = Pick<
	ViewFrame,
	"marking" | "enabled" | "enabledError" | "inFlight" | "started" | "completed" | "seq" | "graphVersion"
>;

function commonFields(snapshot: NetInstanceSnapshot, seq: number | undefined): CommonFrame {
	return {
		marking: toViewMarking(snapshot.marking),
		...enabledFields(snapshot.enabled),
		inFlight: Object.values(snapshot.activeFirings).map(toViewInFlight),
		...changeEvidenceFields(snapshot.lastChange),
		...metadataFields(snapshot.graphVersion, seq),
	};
}

function enabledFields(enabled: NetInstanceSnapshot["enabled"]): Pick<ViewFrame, "enabled" | "enabledError"> {
	return enabled.kind === "ok" ? { enabled: enabled.elements } : { enabled: [], enabledError: enabled.message };
}

function checkStarts({ kind, started }: LastChange): void {
	if (started.length === 0) return;
	if (kind !== "reserve" && kind !== "external") throw new Error(`${kind} change cannot start a firing`);
	if (new Set(started).size !== started.length) throw new Error(`${kind} change repeats a firing ID`);
}

function checkCompletions({ kind, completed }: LastChange): void {
	if (completed.length > 0 && kind !== "external" && kind !== "complete") {
		throw new Error(`${kind} change cannot complete a firing`);
	}
}

function changeEvidenceFields(change: NetInstanceSnapshot["lastChange"]): Pick<ViewFrame, "started" | "completed"> {
	if (change === null) return {};
	checkStarts(change);
	checkCompletions(change);
	return {
		...(change.started.length > 0 ? { started: [...change.started] } : {}),
		...(change.completed.length > 0 ? { completed: change.completed.map(toViewCompleted) } : {}),
	};
}

function metadataFields(graphVersion: string, seq: number | undefined): Pick<ViewFrame, "seq" | "graphVersion"> {
	return {
		...(seq !== undefined ? { seq } : {}),
		...(graphVersion !== "" ? { graphVersion } : {}),
	};
}

function externalFrame(change: LastChange, common: CommonFrame): Extract<ViewFrame, { readonly kind: "external" }> {
	const [first] = change.completed;
	if (
		first === undefined ||
		change.started.length !== change.completed.length ||
		change.started.some((id, index) => change.completed[index]?.id !== id)
	) {
		throw new Error("external change requires a completed firing for each start");
	}
	const names = [...new Set(change.completed.map(({ transition }) => transition))];
	return { kind: "external", label: names.join(", "), at: change.at, binding: first.binding, ...common };
}

function reserveFrame(
	snapshot: NetInstanceSnapshot,
	change: LastChange,
	common: CommonFrame,
): Extract<ViewFrame, { readonly kind: "reserve" }> {
	const [opId] = change.started;
	const active = opId === undefined ? undefined : snapshot.activeFirings[opId];
	if (active === undefined || change.started.some((id) => snapshot.activeFirings[id]?.id !== id)) {
		throw new Error("reserve change requires an active firing for each start");
	}
	return {
		kind: "reserve",
		opId: active.id,
		label: active.transition,
		at: change.at,
		binding: active.binding,
		...common,
	};
}

function completeFrame(change: LastChange, common: CommonFrame): Extract<ViewFrame, { readonly kind: "complete" }> {
	const [first] = change.completed;
	if (first === undefined || change.completed.length !== 1) {
		throw new Error("complete change requires one completed firing");
	}
	return {
		kind: "complete",
		opId: first.id,
		label: first.transition,
		variant: first.variant,
		value: first.value,
		at: change.at,
		binding: first.binding,
		...common,
	};
}

function toViewMarking(marking: NetInstanceSnapshot["marking"]): ViewMarking {
	return Object.fromEntries(Object.entries(marking).map(([place, tokens]) => [place, [...tokens]]));
}

function toViewInFlight(firing: ActiveFiring): ViewInFlight {
	return {
		opId: firing.id,
		transition: firing.transition,
		binding: firing.binding,
		startedAt: firing.startedAt,
		inputs: firing.inputs.map(toViewMovement),
		tests: firing.tests.map(toViewTest),
	};
}

function toViewCompleted(firing: CompletedFiring): ViewCompletedFiring {
	return {
		id: firing.id,
		transition: firing.transition,
		binding: firing.binding,
		startedAt: firing.startedAt,
		completedAt: firing.completedAt,
		inputs: firing.inputs.map(toViewMovement),
		tests: firing.tests.map(toViewTest),
		variant: firing.variant,
		value: firing.value,
		outputs: firing.outputs.map(toViewMovement),
	};
}

function toViewMovement(movement: ActiveFiring["inputs"][number]): ViewArcMovement {
	return { arcId: movement.arcId, place: movement.place, tokens: [...movement.tokens] };
}

function toViewTest(test: ActiveFiring["tests"][number]): ViewTestEvidence {
	return { arcId: test.arcId, kind: test.kind, place: test.place, tokens: [...test.tokens] };
}

/** One persisted revision snapshot paired with its optional Chord sequence number. */
export type SnapshotRevision = {
	readonly snapshot: NetInstanceSnapshot;
	readonly seq?: number | undefined;
};

function makeEmptyInitial(): ViewFrame {
	return {
		kind: "initial",
		label: "Initial marking",
		at: null,
		binding: {},
		marking: {},
		enabled: [],
		inFlight: [],
	};
}

/** Checks that initialized snapshots carry a non-empty `graphVersion` and match `expected` when supplied. */
export function checkSnapshotGraphVersion(snapshot: NetInstanceSnapshot, expected: string | undefined): void {
	if (snapshot.initialized && snapshot.graphVersion === "") {
		throw new Error("initialized snapshot is missing graphVersion");
	}
	if (expected !== undefined && snapshot.graphVersion !== expected) {
		throw new Error(`snapshot graphVersion "${snapshot.graphVersion}" does not match expected "${expected}"`);
	}
}

function checkSnapshotBatchVersions(snapshots: readonly SnapshotRevision[], expected: string | undefined): void {
	let pinnedVersion = expected;
	for (const { snapshot } of snapshots) {
		checkSnapshotGraphVersion(snapshot, pinnedVersion);
		if (pinnedVersion === undefined && snapshot.graphVersion !== "") {
			pinnedVersion = snapshot.graphVersion;
		}
	}
}

/** Builds a portable `Recording` directly from persisted rewindable snapshots without re-running the engine. */
export function recordingFromSnapshots(options: {
	readonly net: Net;
	readonly title: string;
	readonly source: string;
	readonly graphVersion?: string | undefined;
	readonly snapshots: readonly SnapshotRevision[];
}): Recording {
	checkSnapshotBatchVersions(options.snapshots, options.graphVersion);
	const graph = projectNet(options.net);
	const frames = options.snapshots.length === 0 ? [makeEmptyInitial()] : framesForGraph(graph, options.snapshots);
	const last = frames.at(-1) ?? makeEmptyInitial();
	return {
		format: "petrus-recording-2",
		title: options.title,
		source: options.source,
		...(options.graphVersion !== undefined ? { graphVersion: options.graphVersion } : {}),
		...graph,
		frames,
		committedMarking: last.marking,
		committedInFlight: last.inFlight,
	};
}
