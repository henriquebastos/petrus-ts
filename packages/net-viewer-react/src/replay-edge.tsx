import type { ReactElement } from "react";
import type { Edge, EdgeProps } from "@xyflow/react";
import { BaseEdge, getBezierPath } from "@xyflow/react";
import type { Point } from "@petrus/net-view-model";

export type PulseKind = "occurrence" | "reserve" | "complete";

type ArcData = {
	readonly pulse: number;
	/** The id of the transition or handler that stepped in the last forward step, or null after a jump. */
	readonly firedId: string | null;
	/** What kind of step produced the pulse. Defaults to `"occurrence"`. */
	readonly pulseKind?: PulseKind | undefined;
	/** Target place node ids that received tokens during a `"complete"` pulse. */
	readonly producedTargets?: ReadonlySet<string> | undefined;
	/** The points of the layout's route, and none for an arc that the layout does not route. */
	readonly route: readonly Point[];
	/** The layout's inscription point of the arc, or `undefined` when the layout gives none. */
	readonly inscriptionPoint: Point | undefined;
};
type ReplayArc = Edge<ArcData> & { readonly data: ArcData };
type Role = "input" | "output";
type TravelSpec = { readonly role: Role; readonly startMs: number };

/** A lead dot and two fading dots behind it, in milliseconds after the start of their phase. */
const trailDelays = [0, 36, 54] as const;
const cornerRadius = 10;
/** The arrowhead stops short of the node, so it does not touch the shape. */
const nodeGap = 6;

function travelForOccurrence(source: string, target: string, firedId: string): TravelSpec | null {
	if (target === firedId) return { role: "input", startMs: 0 };
	return source === firedId ? { role: "output", startMs: 300 } : null;
}

function travelForComplete(
	source: string,
	target: string,
	firedId: string,
	producedTargets: ReadonlySet<string> | undefined,
): TravelSpec | null {
	if (source !== firedId) return null;
	if (producedTargets !== undefined && !producedTargets.has(target)) return null;
	return { role: "output", startMs: 0 };
}

function travelForReserve(target: string, firedId: string): TravelSpec | null {
	return target === firedId ? { role: "input", startMs: 0 } : null;
}

function travelByKind(source: string, target: string, firedId: string, data: ArcData): TravelSpec | null {
	const kind = data.pulseKind ?? "occurrence";
	if (kind === "reserve") return travelForReserve(target, firedId);
	if (kind === "complete") return travelForComplete(source, target, firedId, data.producedTargets);
	return travelForOccurrence(source, target, firedId);
}

/** What an arc carries for the active pulse, or null when the arc is idle. */
function travelOf(source: string, target: string, data: ArcData): TravelSpec | null {
	if (data.pulse === 0 || data.firedId === null) return null;
	return travelByKind(source, target, data.firedId, data);
}

function Travel({ path, source, target, data }: EdgeProps<ReplayArc> & { readonly path: string }): ReactElement | null {
	const travel = travelOf(source, target, data);
	if (travel === null) return null;
	return (
		<>
			{trailDelays.map((delay, index) => (
				<circle
					key={`${String(data.pulse)}-${String(index)}`}
					className="travel-token"
					data-role={travel.role}
					data-trail={index > 0 ? "true" : undefined}
					r={index === 0 ? 5 : 3}
					style={{ offsetPath: `path("${path}")`, animationDelay: `${String(travel.startMs + delay)}ms` }}
				/>
			))}
		</>
	);
}

/** As SVG path coordinates, the point at `distance` from `from` on the way to `to`, and at most half of the way. */
function coordinatesToward(from: Point, to: Point, distance: number): string {
	const length = Math.hypot(to.x - from.x, to.y - from.y);
	const share = length === 0 ? 0 : Math.min(distance / length, 0.5);
	const x = Math.round((from.x + (to.x - from.x) * share) * 100) / 100;
	const y = Math.round((from.y + (to.y - from.y) * share) * 100) / 100;
	return `${String(x)} ${String(y)}`;
}

type Walk = { readonly path: string; readonly before: Point; readonly at: Point };

/** The layout's polyline with rounded corners and a gap at both nodes. */
function roundedPath(start: Point, second: Point, rest: readonly Point[]): string {
	const walk = rest.reduce<Walk>(
		({ path, before, at }, after) => ({
			path: `${path} L ${coordinatesToward(at, before, cornerRadius)} Q ${String(at.x)} ${String(at.y)} ${coordinatesToward(at, after, cornerRadius)}`,
			before: at,
			at: after,
		}),
		{ path: `M ${coordinatesToward(start, second, nodeGap)}`, before: start, at: second },
	);
	return `${walk.path} L ${coordinatesToward(walk.at, walk.before, nodeGap)}`;
}

/**
 * The path of an arc, and the point of its inscription for a layout that gives none: 14 units under the middle
 * of the first segment. An arc without a route is a Bezier curve between its handles.
 */
function pathAndInscriptionPoint(props: EdgeProps<ReplayArc>): readonly [string, number, number] {
	const [start, second, ...rest] = props.data.route;
	if (start === undefined || second === undefined) {
		const [path, x, y] = getBezierPath(props);
		return [path, x, y];
	}
	return [roundedPath(start, second, rest), (start.x + second.x) / 2, (start.y + second.y) / 2 + 14];
}

/**
 * Draws an arc at every frame: its path, its inscription when the canvas passes one, and the token travel of a
 * forward step, never of a step back. React Flow calls an arc an edge and an inscription a label, and so do the
 * names that it reads.
 */
export function ReplayEdge(props: EdgeProps<ReplayArc>): ReactElement {
	const [path, x, y] = pathAndInscriptionPoint(props);
	const inscriptionPoint = props.data.inscriptionPoint ?? { x, y };
	return (
		<>
			<BaseEdge
				path={path}
				markerEnd={props.markerEnd ?? ""}
				style={props.style}
				label={props.label}
				labelX={inscriptionPoint.x}
				labelY={inscriptionPoint.y}
			/>
			<Travel {...props} path={path} />
		</>
	);
}
