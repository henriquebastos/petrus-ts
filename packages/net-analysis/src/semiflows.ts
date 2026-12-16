import type { PlaceId } from "@petrus/petri-net";
import type { Unknown } from "./proof.ts";
import type { Incidence } from "./structural.ts";

/**
 * A minimal P-semiflow: a weight for each place, at least 0 and not all 0, that each transition keeps (w·C = 0),
 * such that no other semiflow has its weights on a part of these places only (Murata 1989, section VI). It lists
 * the places of weight above 0, in the order of `Incidence.places`, and the weights have no common divisor.
 */
export type Semiflow = ReadonlyMap<PlaceId, bigint>;

/** Every minimal P-semiflow of the net, each once. Every nonzero nonnegative structural place invariant is a nonnegative rational combination of them. */
export type Semiflows = { readonly status: "proved"; readonly semiflows: readonly Semiflow[] };

/** How many candidate rows Farkas' algorithm may keep at one transition: a positive integer. */
export type SemiflowLimits = { readonly maxRows: number };

/** A row of Farkas' algorithm: weights for the places, and the change of the sum that each transition makes. */
type Row = { readonly weights: readonly bigint[]; readonly changes: readonly bigint[] };

/**
 * The minimal P-semiflows of a net, by Farkas' algorithm (Martínez and Silva 1982). It starts from one row for each
 * place and, for each transition, keeps the rows that the transition does not change and adds each sum of a row
 * that it increases with a row that it decreases, scaled so that the change cancels. Rows on a larger set of places
 * than another row are dropped, so each row left is minimal. The number of rows can grow exponentially, so the
 * algorithm stops, unknown, when one transition would need more than `limits.maxRows` rows.
 */
export function minimalSemiflows(incidence: Incidence, limits: SemiflowLimits): Semiflows | Unknown {
	const columns = [...incidence.changes];
	let rows: readonly Row[] = incidence.places.map((place, index) => ({
		weights: incidence.places.map((_, other) => (other === index ? 1n : 0n)),
		changes: columns.map(([, change]) => BigInt(change.get(place) ?? 0)),
	}));
	for (const [column, [transition]] of columns.entries()) {
		const next = eliminate(rows, column, limits.maxRows);
		if (next === undefined) {
			const reason = `Farkas' algorithm needs more than ${String(limits.maxRows)} rows at transition ${transition}`;
			return { status: "unknown", reason };
		}
		rows = next;
	}
	return { status: "proved", semiflows: rows.map(({ weights }) => semiflow(incidence.places, weights)) };
}

function eliminate(rows: readonly Row[], column: number, maxRows: number): readonly Row[] | undefined {
	const kept = rows.filter((row) => at(row, column) === 0n);
	const increasing = rows.filter((row) => at(row, column) > 0n);
	const decreasing = rows.filter((row) => at(row, column) < 0n);
	if (kept.length + increasing.length * decreasing.length > maxRows) {
		return undefined;
	}
	const sums = increasing.flatMap((up) => decreasing.map((down) => cancel(up, down, column)));
	return minimal(distinct([...kept, ...sums]));
}

function at(row: Row, column: number): bigint {
	return row.changes[column] ?? 0n;
}

/** The sum of `up` and `down`, scaled by positive factors so that transition `column` keeps it. */
function cancel(up: Row, down: Row, column: number): Row {
	const factor = gcd(at(up, column), -at(down, column));
	const upFactor = -at(down, column) / factor;
	const downFactor = at(up, column) / factor;
	const add = (one: readonly bigint[], other: readonly bigint[]): readonly bigint[] =>
		one.map((value, index) => value * upFactor + (other[index] ?? 0n) * downFactor);
	return reduced({ weights: add(up.weights, down.weights), changes: add(up.changes, down.changes) });
}

/** The row divided by the greatest common divisor of its weights; the changes are sums of weights, so they divide too. */
function reduced(row: Row): Row {
	const divisor = row.weights.reduce(gcd, 0n);
	const divide = (values: readonly bigint[]): readonly bigint[] => values.map((value) => value / divisor);
	return { weights: divide(row.weights), changes: divide(row.changes) };
}

/** The greatest common divisor of two numbers of 0 or more: the weights of a row and the factors are never below 0. */
function gcd(one: bigint, other: bigint): bigint {
	let [a, b] = [one, other];
	while (b !== 0n) {
		[a, b] = [b, a % b];
	}
	return a;
}

function distinct(rows: readonly Row[]): readonly Row[] {
	return [...new Map(rows.map((row) => [JSON.stringify(row.weights.map(String)), row])).values()];
}

/** The rows whose places include the places of no other row: a larger one is a sum of smaller ones. */
function minimal(rows: readonly Row[]): readonly Row[] {
	return rows.filter((row) => !rows.some((other) => other !== row && within(other.weights, row.weights)));
}

/**
 * Whether each place of `inner` is a place of `outer`. Two distinct rows on the same places are both dropped, which
 * is safe: neither is minimal, as a difference of them is a semiflow on fewer places, and the rows hold that one.
 */
function within(inner: readonly bigint[], outer: readonly bigint[]): boolean {
	return inner.every((weight, index) => weight === 0n || (outer[index] ?? 0n) !== 0n);
}

function semiflow(places: readonly PlaceId[], weights: readonly bigint[]): Semiflow {
	return new Map(
		places.flatMap((place, index) => {
			const weight = weights[index] ?? 0n;
			return weight > 0n ? [[place, weight] as const] : [];
		}),
	);
}
