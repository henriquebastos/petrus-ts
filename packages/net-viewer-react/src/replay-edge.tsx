import type { ReactElement } from "react";
import type { Edge, EdgeProps } from "@xyflow/react";
import { BaseEdge, getBezierPath } from "@xyflow/react";
import type { Point } from "@petrus/net-view-model";

type ArcData = {
	readonly pulse: number;
	readonly transition: string | null;
	readonly route: readonly Point[];
	readonly labelPosition?: Point | undefined;
};
type ReplayArc = Edge<ArcData> & { readonly data: ArcData };
type Role = "input" | "output";

/** A lead dot and two fading dots behind it, in milliseconds after the start of their phase. */
const trailDelays = [0, 36, 54] as const;
/** Input arcs carry their dots first. Output arcs start when those arrive. */
const phaseStart: Readonly<Record<Role, number>> = { input: 0, output: 300 };
const cornerRadius = 10;
/** The arrowhead stops short of the node, so it does not touch the shape. */
const nodeGap = 6;

function roleOf(source: string, target: string, transition: string | null): Role | null {
	if (target === transition) return "input";
	return source === transition ? "output" : null;
}

function Travel({ path, source, target, data }: EdgeProps<ReplayArc> & { readonly path: string }): ReactElement | null {
	const role = roleOf(source, target, data.transition);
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

/** The point at `distance` from `from` on the way to `to`, and at most half of the way. */
function toward(from: Point, to: Point, distance: number): string {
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
			path: `${path} L ${toward(at, before, cornerRadius)} Q ${String(at.x)} ${String(at.y)} ${toward(at, after, cornerRadius)}`,
			before: at,
			at: after,
		}),
		{ path: `M ${toward(start, second, nodeGap)}`, before: start, at: second },
	);
	return `${walk.path} L ${toward(walk.at, walk.before, nodeGap)}`;
}

function routePath(props: EdgeProps<ReplayArc>): readonly [string, number, number] {
	const [start, second, ...rest] = props.data.route;
	if (start === undefined || second === undefined) {
		const [path, x, y] = getBezierPath(props);
		return [path, x, y];
	}
	return [roundedPath(start, second, rest), (start.x + second.x) / 2, (start.y + second.y) / 2 + 14];
}

/** Token travel illustrates adjacent forward replay, never reverse execution. */
export function ReplayEdge(props: EdgeProps<ReplayArc>): ReactElement {
	const [path, labelX, labelY] = routePath(props);
	const label = props.data.labelPosition ?? { x: labelX, y: labelY };
	return (
		<>
			<BaseEdge
				path={path}
				markerEnd={props.markerEnd ?? ""}
				style={props.style}
				label={props.label}
				labelX={label.x}
				labelY={label.y}
			/>
			<Travel {...props} path={path} />
		</>
	);
}
