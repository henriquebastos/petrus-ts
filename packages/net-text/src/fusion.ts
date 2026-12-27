import type {
	ColourSet,
	HandlerTransition,
	InputArc,
	Marking,
	Place,
	PlaceId,
	PlainTransition,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import { isHandlerTransition, placeId } from "@petrus/petri-net";
import { unit, unknownColour } from "./colours.ts";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type { Name, Statement } from "./document.ts";
import type { HandlerIncidence } from "./handlers.ts";

/** Internal place table entry used by lowering, fusion and module composition. */
export type PlaceEntry = { readonly place: Place; readonly span: Span };

/** A place invariant of a net: the sum of weighted place tokens and weighted in-flight handlers `[h]` is `constant`. */
export type DeclaredInvariant = {
	readonly name: string;
	readonly weights: Readonly<Record<PlaceId, number>>;
	readonly handlerWeights: Readonly<Record<TransitionId, number>>;
	readonly constant: number;
	readonly span: Span;
};

/** Result of applying `fuse` statements via place and colour-set union-find. */
export type Fusion = {
	readonly placeParent: Map<string, string>;
	readonly colourParent: Map<ColourSet, ColourSet>;
	readonly canonicalPlaces: Map<string, PlaceEntry>;
	readonly fuses: Map<PlaceId, Span>;
	readonly placeAliases: Map<PlaceId, PlaceId>;
};

type FuseStatement = Extract<Statement, { kind: "fuse" }>;

/** Context needed to apply `fuse` statements and build canonical places and aliases. */
export type FusionContext = {
	readonly places: ReadonlyMap<string, PlaceEntry>;
	readonly importedAliases: ReadonlyMap<string, string>;
	readonly importedColours: ReadonlyMap<ColourSet, ColourSet>;
	readonly importedFuses: ReadonlyMap<PlaceId, Span>;
	readonly colourValues: ReadonlyMap<ColourSet, readonly Token[]>;
	readonly problems: Diagnostic[];
};

/** Creates an identity fusion state before `fuse` statements run. */
export function emptyFusion(places: Map<string, PlaceEntry>): Fusion {
	return {
		placeParent: new Map(),
		colourParent: new Map(),
		canonicalPlaces: places,
		fuses: new Map(),
		placeAliases: new Map(),
	};
}

/** Resolves a place name through the union-find parent map. */
export function findName(parent: ReadonlyMap<string, string>, name: string): string {
	let current = name;
	for (let next = parent.get(current); next !== undefined; next = parent.get(current)) {
		current = next;
	}
	return current;
}

/** Resolves a colour set through the union-find parent map. */
export function findColour(parent: ReadonlyMap<ColourSet, ColourSet>, colourSet: ColourSet): ColourSet {
	let current = colourSet;
	for (let next = parent.get(current); next !== undefined; next = parent.get(current)) {
		current = next;
	}
	return current;
}

/** Unifies two colour sets in the union-find parent map, keeping `left`'s root as canonical. */
export function unionColour(colourParent: Map<ColourSet, ColourSet>, left: ColourSet, right: ColourSet): void {
	const leftRoot = findColour(colourParent, left);
	const rightRoot = findColour(colourParent, right);
	if (leftRoot !== rightRoot) {
		colourParent.set(rightRoot, leftRoot);
	}
}

/** Applies all `fuse` statements, verifying token-set equivalence and unifying places and colour sets. */
export function applyFuses(context: FusionContext, statements: readonly FuseStatement[]): Fusion {
	const placeParent = new Map<string, string>(context.importedAliases);
	const colourParent = new Map<ColourSet, ColourSet>(context.importedColours);
	const records: { readonly left: string; readonly span: Span }[] = [];
	for (const statement of statements) {
		applyOneFuse(context, statement, { placeParent, colourParent, records });
	}
	const canonicalPlaces = buildCanonicalPlaces(context.places, placeParent, colourParent);
	const fuses = buildFuseSpans(context.importedFuses, records, placeParent);
	const placeAliases = new Map<PlaceId, PlaceId>(
		[...placeParent.keys()].map((alias) => [placeId(alias), placeId(findName(placeParent, alias))]),
	);
	return { placeParent, colourParent, canonicalPlaces, fuses, placeAliases };
}

function buildFuseSpans(
	importedFuses: ReadonlyMap<PlaceId, Span>,
	records: readonly { readonly left: string; readonly span: Span }[],
	placeParent: ReadonlyMap<string, string>,
): Map<PlaceId, Span> {
	const fuses = new Map<PlaceId, Span>();
	for (const [id, span] of importedFuses) {
		fuses.set(placeId(findName(placeParent, id)), span);
	}
	for (const { left, span } of records) {
		fuses.set(placeId(findName(placeParent, left)), span);
	}
	return fuses;
}

type FuseState = {
	readonly placeParent: Map<string, string>;
	readonly colourParent: Map<ColourSet, ColourSet>;
	readonly records: { readonly left: string; readonly span: Span }[];
};

function applyOneFuse(context: FusionContext, statement: FuseStatement, state: FuseState): void {
	fusePlace(context, statement.left, state.placeParent);
	fusePlace(context, statement.right, state.placeParent);
	fuseRoots(context, statement, state);
}

function fusePlace(context: FusionContext, name: Name, placeParent: ReadonlyMap<string, string>): void {
	if (!context.places.has(findName(placeParent, name.text))) {
		context.problems.push(error("PT208", `place ${name.text} is not in the net`, name.span));
	}
}

function fuseRoots(context: FusionContext, { left, right, span }: FuseStatement, state: FuseState): void {
	const leftRoot = findName(state.placeParent, left.text);
	const rightRoot = findName(state.placeParent, right.text);
	if (leftRoot === rightRoot) {
		return;
	}
	const leftCs = findColour(state.colourParent, colourOf(context.places, leftRoot));
	const rightCs = findColour(state.colourParent, colourOf(context.places, rightRoot));
	if (leftCs === unknownColour || rightCs === unknownColour) {
		return;
	}
	checkAndUnion(context, state, { left, right, leftRoot, rightRoot, leftCs, rightCs, span });
}

type CheckedFuse = {
	readonly left: Name;
	readonly right: Name;
	readonly leftRoot: string;
	readonly rightRoot: string;
	readonly leftCs: ColourSet;
	readonly rightCs: ColourSet;
	readonly span: Span;
};

function checkAndUnion(context: FusionContext, state: FuseState, fuse: CheckedFuse): void {
	if (!sameColourSet(context.colourValues, fuse.leftCs, fuse.rightCs)) {
		const message = `cannot fuse ${fuse.left.text} (${fuse.leftCs.name}) with ${fuse.right.text} (${fuse.rightCs.name}): their colour sets do not hold the same tokens`;
		context.problems.push(error("PT218", message, fuse.span));
		return;
	}
	state.placeParent.set(fuse.rightRoot, fuse.leftRoot);
	unionColour(state.colourParent, fuse.leftCs, fuse.rightCs);
	state.records.push({ left: fuse.leftRoot, span: fuse.span });
}

function colourOf(places: ReadonlyMap<string, PlaceEntry>, name: string): ColourSet {
	return places.get(name)?.place.colourSet ?? unknownColour;
}

type TokenInterner = {
	readonly ids: Map<string, number>;
	readonly memo: Map<object, number>;
};

function sameColourSet(
	colourValues: ReadonlyMap<ColourSet, readonly Token[]>,
	one: ColourSet,
	other: ColourSet,
): boolean {
	// Stryker disable next-line ConditionalExpression,BlockStatement: identity fast-path; equivalent to comparing identical token sets
	if (one === other) {
		return true;
	}
	const oneValues = colourValues.get(one);
	const otherValues = colourValues.get(other);
	return oneValues !== undefined && otherValues !== undefined && sameTokenSet(oneValues, otherValues);
}

function sameTokenSet(one: readonly Token[], other: readonly Token[]): boolean {
	const interner: TokenInterner = { ids: new Map(), memo: new Map() };
	const oneIds = new Set(one.map((token) => internToken(interner, token)));
	const otherIds = new Set(other.map((token) => internToken(interner, token)));
	return oneIds.size === otherIds.size && [...oneIds].every((id) => otherIds.has(id));
}

function internToken(interner: TokenInterner, token: Token): number {
	if (typeof token !== "object" || token === null) {
		return internKey(interner, JSON.stringify(token));
	}
	const cached = interner.memo.get(token);
	if (cached !== undefined) {
		return cached;
	}
	const id = internKey(interner, compositeKey(interner, token));
	interner.memo.set(token, id);
	return id;
}

type CompositeToken = readonly Token[] | Readonly<Record<string, Token>>;

function compositeKey(interner: TokenInterner, token: CompositeToken): string {
	return isTokenArray(token) ? arrayKey(interner, token) : objectKey(interner, token);
}

function isTokenArray(token: CompositeToken): token is readonly Token[] {
	return Array.isArray(token);
}

function arrayKey(interner: TokenInterner, items: readonly Token[]): string {
	return JSON.stringify(items.map((item) => internToken(interner, item)));
}

function objectKey(interner: TokenInterner, record: Readonly<Record<string, Token>>): string {
	const pairs = Object.entries(record)
		.map(([key, value]) => `${JSON.stringify(key)}:${String(internToken(interner, value))}`)
		.sort();
	return `{${pairs.join()}}`;
}

function internKey(interner: TokenInterner, key: string): number {
	const existing = interner.ids.get(key);
	if (existing !== undefined) {
		return existing;
	}
	const next = interner.ids.size;
	interner.ids.set(key, next);
	return next;
}

function buildCanonicalPlaces(
	places: ReadonlyMap<string, PlaceEntry>,
	placeParent: ReadonlyMap<string, string>,
	colourParent: ReadonlyMap<ColourSet, ColourSet>,
): Map<string, PlaceEntry> {
	const canonical = new Map<string, PlaceEntry>();
	for (const [name, entry] of places) {
		if (findName(placeParent, name) === name) {
			const colourSet = findColour(colourParent, entry.place.colourSet);
			canonical.set(name, { place: { id: entry.place.id, colourSet }, span: entry.span });
		}
	}
	return canonical;
}

/** Propagates record `whyNotIn` reasons to canonical colour sets after fusion. */
export function propagateColourReasons<R>(
	colourReasons: Map<ColourSet, R>,
	colourParent: ReadonlyMap<ColourSet, ColourSet>,
): void {
	for (const [colourSet, reason] of [...colourReasons]) {
		const canonical = findColour(colourParent, colourSet);
		if (!colourReasons.has(canonical)) {
			colourReasons.set(canonical, reason);
		}
	}
}

/** Rewrites any transition (plain or handler) preserving its form. */
export function rewriteAnyTransition(
	transition: Transition,
	id: TransitionId,
	mapPlace: (place: Place) => Place,
	mapColour: (colourSet: ColourSet) => ColourSet,
): Transition {
	return isHandlerTransition(transition)
		? rewriteHandler(transition, id, mapPlace, mapColour)
		: rewriteTransition(transition, id, mapPlace, mapColour);
}

/** Rewrites a plain transition's id, places and variable colour sets using the provided mappers. */
function rewriteTransition(
	transition: PlainTransition,
	id: TransitionId,
	mapPlace: (place: Place) => Place,
	mapColour: (colourSet: ColourSet) => ColourSet,
): PlainTransition {
	return {
		id,
		variables: rewriteVariables(transition.variables, mapColour),
		guard: transition.guard,
		inputs: transition.inputs.map((arc) => rewriteInputArc(arc, mapPlace)),
		outputs: transition.outputs.map((arc) => ({ place: mapPlace(arc.place), expression: arc.expression })),
	};
}

/** Rewrites a handler transition's id, places and colour sets using the provided mappers. */
function rewriteHandler(
	handler: HandlerTransition,
	id: TransitionId,
	mapPlace: (place: Place) => Place,
	mapColour: (colourSet: ColourSet) => ColourSet,
): HandlerTransition {
	return {
		id,
		variables: rewriteVariables(handler.variables, mapColour),
		guard: handler.guard,
		inputs: handler.inputs.map((arc) => rewriteInputArc(arc, mapPlace)),
		variants: Object.fromEntries(
			Object.entries(handler.variants).map(([name, variant]) => [
				name,
				{
					...variant,
					value: variant.value === unit ? unit : mapColour(variant.value),
					outputs: variant.outputs.map((arc) => ({ place: mapPlace(arc.place), expression: arc.expression })),
				},
			]),
		),
	};
}

function rewriteVariables(
	variables: Readonly<Record<string, ColourSet>>,
	mapColour: (colourSet: ColourSet) => ColourSet,
): Readonly<Record<string, ColourSet>> {
	return Object.fromEntries(Object.entries(variables).map(([name, colourSet]) => [name, mapColour(colourSet)]));
}

function rewriteInputArc(arc: InputArc, mapPlace: (place: Place) => Place): InputArc {
	const place = mapPlace(arc.place);
	return arc.variables !== undefined ? { place, variables: arc.variables } : { place, expression: arc.expression };
}

/** Remaps a marking's place ids through fusion, merging token multisets on fused places. */
export function rewriteMarking(marking: Marking, placeParent: ReadonlyMap<string, string>): Marking {
	const merged = new Map<PlaceId, Token[]>();
	for (const [id, tokens] of Object.entries(marking)) {
		const target = placeId(findName(placeParent, id));
		merged.set(target, [...(merged.get(target) ?? []), ...tokens]);
	}
	return Object.fromEntries(merged);
}

/** Remaps an incidence matrix through fusion, summing token deltas on fused places. */
export function rewriteIncidence(
	incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>,
	placeParent: ReadonlyMap<string, string>,
): ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>> {
	return new Map([...incidence].map(([tid, column]) => [tid, remapColumn(column, placeParent)]));
}

/** Remaps handler incidence matrices through fusion, summing token deltas on fused places. */
export function rewriteHandlerIncidence(
	incidence: ReadonlyMap<TransitionId, HandlerIncidence>,
	placeParent: ReadonlyMap<string, string>,
): ReadonlyMap<TransitionId, HandlerIncidence> {
	return new Map(
		[...incidence].map(([tid, spec]) => [
			tid,
			{
				inputs: remapColumn(spec.inputs, placeParent),
				variants: new Map(
					[...spec.variants].map(([variant, column]) => [variant, remapColumn(column, placeParent)]),
				),
			},
		]),
	);
}

function remapColumn(
	column: ReadonlyMap<PlaceId, number>,
	placeParent: ReadonlyMap<string, string>,
): ReadonlyMap<PlaceId, number> {
	const remapped = new Map<PlaceId, number>();
	for (const [pid, delta] of column) {
		const target = placeId(findName(placeParent, pid));
		remapped.set(target, (remapped.get(target) ?? 0) + delta);
	}
	return remapped;
}

const maxSafeWeight = BigInt(Number.MAX_SAFE_INTEGER);

/** Whether an exact bigint invariant weight fits in a JavaScript safe integer. */
export function isSafeWeight(weight: bigint): boolean {
	return weight <= maxSafeWeight && weight >= -maxSafeWeight;
}

/** Remaps an imported invariant's weights through fusion using exact bigint summation. */
export function rewriteInvariant(
	invariant: DeclaredInvariant,
	placeParent: ReadonlyMap<string, string>,
	problems: Diagnostic[],
): DeclaredInvariant {
	const totals = new Map<PlaceId, bigint>();
	for (const [id, weight] of Object.entries(invariant.weights)) {
		const target = placeId(findName(placeParent, id));
		totals.set(target, (totals.get(target) ?? 0n) + BigInt(weight));
	}
	const weights = new Map<PlaceId, number>();
	for (const [id, total] of totals) {
		if (!isSafeWeight(total)) {
			const message = `the weights of place ${id} add up to a number beyond ±${String(Number.MAX_SAFE_INTEGER)}; write smaller weights`;
			problems.push(error("PT214", message, invariant.span));
		}
		weights.set(id, Number(total));
	}
	return { ...invariant, weights: Object.fromEntries(weights) };
}
