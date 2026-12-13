import type { ReactElement } from "react";
import type { Edge, EdgeProps } from "@xyflow/react";
import { BaseEdge, getBezierPath } from "@xyflow/react";
import type { Point, ViewArc } from "@petrus/net-view-model";

type ArcData = {
	readonly kind: ViewArc["kind"];
	readonly highlighted: boolean;
	readonly pulse: number;
	/** The id of the transition that fired in the last forward step, or null after a jump. */
	readonly firedId: string | null;
	/** The points of the layout's route, and none for an arc that the layout does not route. */
	readonly route: readonly Point[];
	/** The layout's inscription point of the arc, or `undefined` when the layout gives none. */
	readonly inscriptionPoint: Point | undefined;
};
/** An edge with all the data the canvas supplies for replay. */
export type ReplayArc = Edge<ArcData> & { readonly data: ArcData };
type Role = "input" | "output";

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
/**
 * Input arcs carry their dots first. Output arcs start when those arrive: a dot travels for 300 ms, as `style.css`
 * says.
 */
const phaseStart: Readonly<Record<Role, number>> = { input: 0, output: 300 };
const cornerRadius = 10;
/** The arrowhead stops short of the node, so it does not touch the shape. */
const nodeGap = 6;

/** What an arc is to the transition that fired, or null for an arc of another transition. */
function roleOf(source: string, target: string, firedId: string | null): Role | null {
	if (target === firedId) return "input";
	return source === firedId ? "output" : null;
}

function Travel({ path, source, target, data }: EdgeProps<ReplayArc> & { readonly path: string }): ReactElement | null {
	const role = roleOf(source, target, data.firedId);
	if (data.pulse === 0 || role === null) return null;
	return (
		<>
			{trailDelays.map((delay, index) => (
				<circle
					key={`${String(data.pulse)}-${String(index)}`}
					className="travel-token"
					data-role={role}
					data-trail={index > 0 ? "true" : undefined}
					r={index === 0 ? 5 : 3}
					style={{ offsetPath: `path("${path}")`, animationDelay: `${String(phaseStart[role] + delay)}ms` }}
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
