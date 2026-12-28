import type { ReactElement } from "react";
import type { Edge, EdgeProps } from "@xyflow/react";
import { BaseEdge, getBezierPath } from "@xyflow/react";
import type { Point, ViewArc } from "@petrus/net-view-model";

export type PulseKind = "external" | "reserve" | "complete";

type ArcData = {
	readonly kind: ViewArc["kind"];
	readonly highlighted: boolean;
	readonly pulse: number;
	/** The id of the transition or handler that stepped in the last forward step, or null after a jump. */
	readonly firedId: string | null;
	/** What kind of step produced the pulse. */
	readonly pulseKind?: PulseKind | undefined;
	/** Exact runtime arc IDs that actually moved tokens in this frame, when recorded. */
	readonly activeArcIds?: ReadonlySet<string> | undefined;
	/** Underlying runtime arc IDs mapped onto this visual edge (for grouped variant edges). */
	readonly arcIds?: readonly string[] | undefined;
	/** The points of the layout's route, and none for an arc that the layout does not route. */
	readonly route: readonly Point[];
	/** The layout's inscription point of the arc, or `undefined` when the layout gives none. */
	readonly inscriptionPoint: Point | undefined;
};
/** An edge with all the data the canvas supplies for replay. */
export type ReplayArc = Edge<ArcData> & { readonly data: ArcData };
type Role = "input" | "output";
type TravelSpec = { readonly role: Role; readonly startMs: number };

const heads = {
	plain: { arrow: "petrus-arrow", circle: "petrus-circle" },
	selected: { arrow: "petrus-arrow-selected", circle: "petrus-circle-selected" },
};

function markerEnd({ kind, highlighted }: ArcData): string {
	if (kind === "read") return "none";
	const { arrow, circle } = highlighted ? heads.selected : heads.plain;
	return `url(#${kind === "inhibitor" ? circle : arrow})`;
}

/** SVG markers for ordinary arcs and inhibitor arcs, in both selection states. */
export function ArcMarkers(): ReactElement {
	return (
		<svg className="arc-markers" aria-hidden="true">
			<defs>
				{Object.values(heads).flatMap(({ arrow, circle }) =>
					[arrow, circle].map((id) => (
						<marker
							key={id}
							id={id}
							viewBox="0 0 10 10"
							refX="9"
							refY="5"
							markerWidth="7"
							markerHeight="7"
							orient="auto-start-reverse"
						>
							{id === circle ? (
								<circle cx="5" cy="5" r="4" strokeWidth="1.5" />
							) : (
								<path d="M 0 0 L 10 5 L 0 10 z" />
							)}
						</marker>
					)),
				)}
			</defs>
		</svg>
	);
}

/** A lead dot and two fading dots behind it, in milliseconds after the start of their phase. */
const trailDelays = [0, 36, 54] as const;
const cornerRadius = 10;
const nodeGap = 6;

function edgeMatchesActive(edgeId: string, data: ArcData): boolean {
	const active = data.activeArcIds;
	if (active === undefined) return true;
	if (active.has(edgeId)) return true;
	return data.arcIds?.some((id) => active.has(id)) === true;
}

function travelForReserve(edgeId: string, target: string, firedId: string, data: ArcData): TravelSpec | null {
	if (data.activeArcIds !== undefined) {
		return edgeMatchesActive(edgeId, data) ? { role: "input", startMs: 0 } : null;
	}
	return target === firedId ? { role: "input", startMs: 0 } : null;
}

function travelForProduction(edgeId: string, source: string, firedId: string, data: ArcData): TravelSpec | null {
	if (data.activeArcIds !== undefined) {
		return edgeMatchesActive(edgeId, data) ? { role: "output", startMs: 0 } : null;
	}
	return source === firedId ? { role: "output", startMs: 0 } : null;
}

function hasPulseTarget(data: ArcData): boolean {
	return data.pulse > 0 && (data.firedId !== null || data.activeArcIds !== undefined);
}

function travelOf(id: string, source: string, target: string, data: ArcData): TravelSpec | null {
	if (!hasPulseTarget(data)) return null;
	const firedId = data.firedId ?? "";
	return data.pulseKind === "reserve"
		? travelForReserve(id, target, firedId, data)
		: travelForNonReserve(id, source, firedId, data);
}

function travelForNonReserve(id: string, source: string, firedId: string, data: ArcData): TravelSpec | null {
	return data.pulseKind === "complete" || data.pulseKind === "external"
		? travelForProduction(id, source, firedId, data)
		: null;
}

function Travel({
	id,
	path,
	source,
	target,
	data,
}: EdgeProps<ReplayArc> & { readonly path: string }): ReactElement | null {
	const travel = travelOf(id, source, target, data);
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

function coordinatesToward(from: Point, to: Point, distance: number): string {
	const length = Math.hypot(to.x - from.x, to.y - from.y);
	const share = length === 0 ? 0 : Math.min(distance / length, 0.5);
	const x = Math.round((from.x + (to.x - from.x) * share) * 100) / 100;
	const y = Math.round((from.y + (to.y - from.y) * share) * 100) / 100;
	return `${String(x)} ${String(y)}`;
}

type Walk = { readonly path: string; readonly before: Point; readonly at: Point };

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

function pathAndInscriptionPoint(props: EdgeProps<ReplayArc>): readonly [string, number, number] {
	const [start, second, ...rest] = props.data.route;
	if (start === undefined || second === undefined) {
		const [path, x, y] = getBezierPath(props);
		return [path, x, y];
	}
	return [roundedPath(start, second, rest), (start.x + second.x) / 2, (start.y + second.y) / 2 + 14];
}

/**
 * Draws an arc at every frame: its path, its inscription when supplied, and token travel driven directly by this
 * frame's actual arc movements (inputs on `reserve`, outputs on `complete` and `external`).
 */
export function ReplayEdge(props: EdgeProps<ReplayArc>): ReactElement {
	const [path, x, y] = pathAndInscriptionPoint(props);
	const inscriptionPoint = props.data.inscriptionPoint ?? { x, y };
	return (
		<>
			<BaseEdge
				path={path}
				markerEnd={markerEnd(props.data)}
				style={props.style}
				label={props.label}
				labelX={inscriptionPoint.x}
				labelY={inscriptionPoint.y}
			/>
			{props.data.kind === undefined && <Travel {...props} path={path} />}
		</>
	);
}
