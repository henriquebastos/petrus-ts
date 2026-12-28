import type {
	Binding,
	ColourSet,
	HandlerTransition,
	InputArc,
	Marking,
	Net,
	OutputArc,
	Place,
	PlaceId,
	Result,
	Token,
	Transition,
	TransitionId,
} from "@petrus/petri-net";
import {
	DEFAULT_VARIANT,
	err,
	isHandlerTransition,
	isSourceTransition,
	ok,
	placeId,
	transitionId,
} from "@petrus/petri-net";
import type { ColourSets } from "./colours.ts";
import { declareColourSets, unit, unknownColour, withReason } from "./colours.ts";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error } from "./diagnostic.ts";
import type {
	ChainArc,
	ChainNode,
	Expression,
	Name,
	NetDocument,
	Statement,
	Term,
	VariantArc,
	VariantParam,
	WeightedTerm,
} from "./document.ts";
import type { Condition, Lowered, LoweredExpression, ResultCheck, VariableValues } from "./expressions.ts";
import { always, lowerExpression } from "./expressions.ts";
import type { DeclaredInvariant, Fusion, PlaceEntry } from "./fusion.ts";
import {
	applyFuses,
	emptyFusion,
	findColour,
	findName,
	isSafeWeight,
	propagateColourReasons,
	rewriteAnyTransition,
	rewriteHandlerIncidence,
	rewriteIncidence,
	rewriteInvariant,
	rewriteMarking,
} from "./fusion.ts";
import type { ArcDraft, HandlerIncidence, PreparedInputs, ResolvedVariantParam, TransitionInputs } from "./handlers.ts";
import { changes, lowerHandlerTransition } from "./handlers.ts";
import { tokenText } from "./token-text.ts";

/** Where each part of the net is in the source, so a finding about the net can point at the text. */
export type NetSources = {
	/** The `net` line, or the start of the file when it has none. */
	readonly net: Span;
	/** The declaration of each place (including fused places), or its first use. */
	readonly places: ReadonlyMap<PlaceId, Span>;
	/** The span of each plain transition (first use) or handler (`handler [t]`). */
	readonly transitions: ReadonlyMap<TransitionId, Span>;
	/** The span of each `variant` line, keyed by handler id then variant name. */
	readonly variants: ReadonlyMap<TransitionId, ReadonlyMap<string, Span>>;
	/** The `final` line, when the file has one. */
	readonly final: Span | undefined;
	/** The `use` statement span for each imported module alias. */
	readonly uses: ReadonlyMap<string, Span>;
	/** The `fuse` statement span for each canonical fused place id. */
	readonly fuses: ReadonlyMap<PlaceId, Span>;
};

/** A net file as a `Net` of `petri-net` (with first-class handlers), marking, facts, incidence and source spans. */
export type LoweredNet = {
	readonly name: string;
	/** Authored net: places, plain transitions, and optional first-class `handlers`. */
	readonly net: Net;
	/** First-class handler transitions lowered from `handler [t]` statements (also in `net.transitions`). */
	readonly handlers: readonly HandlerTransition[];
	readonly initial: Marking;
	/**
	 * The final markings: a marking meets an alternative when each of its places holds a token and every other place
	 * is empty (and no handler is in flight). `undefined` when the file has none.
	 */
	readonly finals: readonly (readonly PlaceId[])[] | undefined;
	readonly invariants: readonly DeclaredInvariant[];
	/**
	 * The incidence matrix of plain transitions, with each token counted as 1: for each transition, how many tokens
	 * one occurrence adds to each place it has an arc with, negative for the tokens it takes.
	 */
	readonly incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
	/** Structural token deltas for each handler's reserve inputs and per-variant outputs. */
	readonly handlerIncidence: ReadonlyMap<TransitionId, HandlerIncidence>;
	readonly sources: NetSources;
	/** Maps each fused place alias to its canonical `PlaceId` in `net.places` (empty when no places are fused). */
	readonly placeAliases: ReadonlyMap<PlaceId, PlaceId>;
	/**
	 * Why a token is not in a colour set of the net, beyond "it is not in C": for a record colour set, the field that
	 * is wrong. `undefined` when there is no more to say.
	 */
	readonly whyNotIn: (colourSet: ColourSet, token: Token) => string | undefined;
};

type Reason = (token: Token) => string | undefined;

/** Pre-lowered modules from `use` statements, already prefixed by `alias.` with file-tagged spans. */
export type ImportedModules = {
	readonly places: ReadonlyMap<string, PlaceEntry>;
	readonly placeAliases: ReadonlyMap<string, string>;
	readonly transitions: readonly Transition[];
	readonly initial: Marking;
	readonly invariants: readonly DeclaredInvariant[];
	readonly incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly handlerIncidence: ReadonlyMap<TransitionId, HandlerIncidence>;
	readonly transitionSpans: ReadonlyMap<TransitionId, Span>;
	readonly variantSpans: ReadonlyMap<TransitionId, ReadonlyMap<string, Span>>;
	readonly uses: ReadonlyMap<string, Span>;
	readonly fuses: ReadonlyMap<PlaceId, Span>;
	readonly colourValues: ReadonlyMap<ColourSet, readonly Token[]>;
	readonly colourReasons: ReadonlyMap<ColourSet, Reason>;
	readonly colourParent: ReadonlyMap<ColourSet, ColourSet>;
};

/** Internal lowered result carrying colour-set metadata needed by `read.ts` for port-fusion checks. */
export type LoweredModule = {
	readonly lowered: LoweredNet;
	readonly colourValues: ReadonlyMap<ColourSet, readonly Token[]>;
	readonly colourReasons: ReadonlyMap<ColourSet, Reason>;
	readonly colourParent: ReadonlyMap<ColourSet, ColourSet>;
};

/** Whether a variable or token of colour set `one` fits a place of colour set `other`. */
function agrees(one: ColourSet, other: ColourSet): boolean {
	return one === other || one === unknownColour || other === unknownColour;
}

const startOfFile: Span = { start: 0, end: 0, line: 1, column: 1 };

type GuardStatement = Extract<Statement, { kind: "guard" }>;
type UseStatement = Extract<Statement, { kind: "use" }>;

type VariantDraft = {
	readonly name: Name;
	readonly param: VariantParam | undefined;
	readonly span: Span;
	readonly rawOutputs: readonly VariantArc[];
	readonly outputs: ArcDraft[];
};

type HandlerDraft = {
	readonly name: Name;
	readonly span: Span;
	readonly variants: VariantDraft[];
	readonly variantNames: Set<string>;
};

type TransitionDraft = {
	readonly name: Name;
	readonly incoming: ArcDraft[];
	readonly outputs: ArcDraft[];
	guard: GuardStatement | undefined;
	missingArc: "consuming" | "other" | undefined;
};

type Lowering = {
	readonly problems: Diagnostic[];
	readonly colours: ColourSets;
	readonly colourValues: Map<ColourSet, readonly Token[]>;
	readonly colourReasons: Map<ColourSet, Reason>;
	readonly places: Map<string, PlaceEntry>;
	readonly importedAliases: ReadonlyMap<string, string>;
	readonly importedColours: ReadonlyMap<ColourSet, ColourSet>;
	readonly importedFuses: ReadonlyMap<PlaceId, Span>;
	readonly transitions: Map<string, TransitionDraft>;
	readonly handlers: Map<string, HandlerDraft>;
	fusion: Fusion;
};

/**
 * Builds the net of a parsed file, or lists every error in it. One colour set object stands for each declaration,
 * because `netProblems` compares colour sets by identity. Each variable gets the colour set of the places that bind it.
 * Lowering checks guards, output expressions and inhibitor expressions for each binding.
 */
export function lowerNet(document: NetDocument): Result<LoweredNet, readonly Diagnostic[]> {
	const result = lowerModule(document);
	return result.ok ? ok(result.value.lowered) : result;
}

/** Lowers a parsed document, optionally composing it with pre-lowered `use`d modules. */
export function lowerModule(
	document: NetDocument,
	imported?: ImportedModules,
): Result<LoweredModule, readonly Diagnostic[]> {
	const lowering = createLowering(document, imported);
	const header = statementsOf(document, "net");
	prepareStructure(lowering, document);
	const lowered = assembleNet(lowering, document, header, imported);
	duplicates(
		lowering,
		"net line",
		header.slice(1).map(({ name }) => name.span),
	);
	return lowering.problems.length === 0
		? ok({
				lowered,
				colourValues: lowering.colourValues,
				colourReasons: lowering.colourReasons,
				colourParent: lowering.fusion.colourParent,
			})
		: err(sortDiagnostics(lowering.problems));
}

/** Groups diagnostics by first-seen file origin, then sorts by source offset within each file. */
export function sortDiagnostics(problems: readonly Diagnostic[]): readonly Diagnostic[] {
	const fileRank = new Map<string | undefined, number>();
	for (const { span } of problems) {
		if (!fileRank.has(span.file)) {
			fileRank.set(span.file, fileRank.size);
		}
	}
	return problems.toSorted((one, other) => compareDiagnostics(fileRank, one, other));
}

function compareDiagnostics(
	fileRank: ReadonlyMap<string | undefined, number>,
	one: Diagnostic,
	other: Diagnostic,
): number {
	const byFile = rankOf(fileRank, one.span) - rankOf(fileRank, other.span);
	return byFile !== 0 ? byFile : one.span.start - other.span.start;
}

function rankOf(fileRank: ReadonlyMap<string | undefined, number>, span: Span): number {
	return fileRank.get(span.file) ?? 0;
}

function createLowering(document: NetDocument, imported: ImportedModules | undefined): Lowering {
	const problems: Diagnostic[] = [];
	if (imported === undefined) {
		refuseUses(statementsOf(document, "use"), problems);
	}
	const colours = declareColourSets(colourStatementsOf(document), problems);
	const seed = imported ?? emptyImported;
	const places = new Map<string, PlaceEntry>(seed.places);
	return {
		problems,
		colours,
		colourValues: new Map<ColourSet, readonly Token[]>([...colours.values, ...seed.colourValues]),
		colourReasons: new Map<ColourSet, Reason>([...colours.reasons, ...seed.colourReasons]),
		places,
		importedAliases: seed.placeAliases,
		importedColours: seed.colourParent,
		importedFuses: seed.fuses,
		transitions: new Map(),
		handlers: new Map(),
		fusion: emptyFusion(places),
	};
}

const emptyImported = {
	places: new Map<string, PlaceEntry>(),
	placeAliases: new Map<string, string>(),
	fuses: new Map<PlaceId, Span>(),
	colourValues: new Map<ColourSet, readonly Token[]>(),
	colourReasons: new Map<ColourSet, Reason>(),
	colourParent: new Map<ColourSet, ColourSet>(),
};

function colourStatementsOf(document: NetDocument): Extract<Statement, { kind: "colour" | "record" }>[] {
	return document.statements.filter(
		(statement): statement is Extract<Statement, { kind: "colour" | "record" }> =>
			statement.kind === "colour" || statement.kind === "record",
	);
}

function refuseUses(uses: readonly UseStatement[], problems: Diagnostic[]): void {
	for (const { alias, file, span } of uses) {
		const message = `use ${alias.text} requires reading ${JSON.stringify(file)}; pass file and readFile to readNet`;
		problems.push(error("PT217", message, span));
	}
}

function prepareStructure(lowering: Lowering, document: NetDocument): void {
	declarePlaces(lowering, statementsOf(document, "place"));
	declareBodyNodes(lowering, document.statements);
	lowering.fusion = applyFuses(lowering, statementsOf(document, "fuse"));
	propagateColourReasons(lowering.colourReasons, lowering.fusion.colourParent);
	for (const { nodes, arcs } of statementsOf(document, "chain")) {
		connectChain(lowering, nodes, arcs);
	}
	connectHandlers(lowering);
	declareGuards(lowering, statementsOf(document, "guard"));
}

type LoweredTransitions = {
	readonly transitions: readonly Transition[];
	readonly incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly handlerIncidence: ReadonlyMap<TransitionId, HandlerIncidence>;
	readonly spans: ReadonlyMap<TransitionId, Span>;
	readonly variantSpans: ReadonlyMap<TransitionId, ReadonlyMap<string, Span>>;
};

function assembleNet(
	lowering: Lowering,
	document: NetDocument,
	header: readonly Extract<Statement, { kind: "net" }>[],
	imported: ImportedModules | undefined,
): LoweredNet {
	const root = lowerAllTransitions(lowering);
	const merged = mergeImported(lowering, imported, root);
	const places = [...lowering.fusion.canonicalPlaces.values()].map(({ place }) => place);
	const net: Net = { places, transitions: merged.transitions };
	const handlers = merged.transitions.filter(isHandlerTransition);
	const knownTransitions = new Set(net.transitions.map(({ id }) => id));
	const knownSources = new Set(net.transitions.filter(isSourceTransition).map(({ id }) => id));
	const finals = statementsOf(document, "final");
	return {
		name: nameOf(header),
		net,
		handlers,
		initial: lowerMarking(lowering, statementsOf(document, "marking"), merged.initial),
		finals: lowerFinals(lowering, finals),
		invariants: lowerInvariants(
			lowering,
			statementsOf(document, "invariant"),
			merged.invariants,
			knownTransitions,
			knownSources,
		),
		incidence: merged.incidence,
		handlerIncidence: merged.handlerIncidence,
		sources: sourcesOf(lowering, header, finals, merged.spans, merged.variantSpans, imported?.uses),
		placeAliases: lowering.fusion.placeAliases,
		whyNotIn: (colourSet, token) => lowering.colourReasons.get(colourSet)?.(token),
	};
}

type MergedParts = {
	readonly transitions: readonly Transition[];
	readonly initial: Marking;
	readonly invariants: readonly DeclaredInvariant[];
	readonly incidence: ReadonlyMap<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly handlerIncidence: ReadonlyMap<TransitionId, HandlerIncidence>;
	readonly spans: ReadonlyMap<TransitionId, Span>;
	readonly variantSpans: ReadonlyMap<TransitionId, ReadonlyMap<string, Span>>;
};

function mergeImported(
	lowering: Lowering,
	imported: ImportedModules | undefined,
	root: LoweredTransitions,
): MergedParts {
	if (imported === undefined) {
		return {
			transitions: root.transitions,
			initial: {},
			invariants: [],
			incidence: root.incidence,
			handlerIncidence: root.handlerIncidence,
			spans: root.spans,
			variantSpans: root.variantSpans,
		};
	}
	const mapPlace = (place: Place): Place =>
		lowering.fusion.canonicalPlaces.get(findName(lowering.fusion.placeParent, place.id))?.place ?? place;
	const mapColour = (colourSet: ColourSet): ColourSet => findColour(lowering.fusion.colourParent, colourSet);
	return {
		transitions: [
			...imported.transitions.map((t) => rewriteAnyTransition(t, t.id, mapPlace, mapColour)),
			...root.transitions,
		],
		initial: rewriteMarking(imported.initial, lowering.fusion.placeParent),
		invariants: imported.invariants.map((inv) =>
			rewriteInvariant(inv, lowering.fusion.placeParent, lowering.problems),
		),
		incidence: new Map([...rewriteIncidence(imported.incidence, lowering.fusion.placeParent), ...root.incidence]),
		handlerIncidence: new Map([
			...rewriteHandlerIncidence(imported.handlerIncidence, lowering.fusion.placeParent),
			...root.handlerIncidence,
		]),
		spans: new Map([...imported.transitionSpans, ...root.spans]),
		variantSpans: new Map([...imported.variantSpans, ...root.variantSpans]),
	};
}

function statementsOf<K extends Statement["kind"]>(document: NetDocument, kind: K): Extract<Statement, { kind: K }>[] {
	return document.statements.filter(
		(statement): statement is Extract<Statement, { kind: K }> => statement.kind === kind,
	);
}

function nameOf(header: readonly Extract<Statement, { kind: "net" }>[]): string {
	return header[0]?.name.text ?? "net";
}

function sourcesOf(
	lowering: Lowering,
	header: readonly Extract<Statement, { kind: "net" }>[],
	finals: readonly Extract<Statement, { kind: "final" }>[],
	transitions: ReadonlyMap<TransitionId, Span>,
	variants: ReadonlyMap<TransitionId, ReadonlyMap<string, Span>>,
	uses: ReadonlyMap<string, Span> | undefined,
): NetSources {
	return {
		net: header[0]?.span ?? startOfFile,
		places: placeSpans(lowering),
		transitions,
		variants,
		final: finals[0]?.span,
		uses: uses ?? new Map(),
		fuses: lowering.fusion.fuses,
	};
}

function placeSpans(lowering: Lowering): ReadonlyMap<PlaceId, Span> {
	const places = new Map<PlaceId, Span>();
	for (const { place, span } of lowering.fusion.canonicalPlaces.values()) {
		places.set(place.id, lowering.fusion.fuses.get(place.id) ?? span);
	}
	return places;
}

function isQualified(name: string): boolean {
	return name.includes(".") || name.includes(":");
}

function declarePlaces(lowering: Lowering, statements: readonly Extract<Statement, { kind: "place" }>[]): void {
	for (const { place, colour, span } of statements) {
		const colourSet = lowering.colours.byName.get(colour.text);
		if (colourSet === undefined) {
			lowering.problems.push(error("PT202", `colour set ${colour.text} is not declared`, colour.span));
		}
		if (lowering.places.has(place.text)) {
			lowering.problems.push(error("PT201", `place ${place.text} is declared twice`, place.span));
		}
		lowering.places.set(place.text, {
			place: { id: placeId(place.text), colourSet: colourSet ?? unknownColour },
			span,
		});
	}
}

function declareBodyNodes(lowering: Lowering, statements: readonly Statement[]): void {
	let current: HandlerDraft | undefined;
	for (const statement of statements) {
		current = declareBodyStatement(lowering, current, statement);
	}
	checkEmptyHandlers(lowering);
}

function declareBodyStatement(
	lowering: Lowering,
	current: HandlerDraft | undefined,
	statement: Statement,
): HandlerDraft | undefined {
	if (statement.kind === "handler") {
		return declareHandler(lowering, statement);
	}
	if (statement.kind === "variant") {
		declareVariant(lowering, current, statement);
		return current;
	}
	if (statement.kind === "chain") {
		declareNodes(lowering, statement.nodes);
	}
	return undefined;
}

function checkEmptyHandlers(lowering: Lowering): void {
	for (const handler of lowering.handlers.values()) {
		if (handler.variants.length === 0) {
			const message = `handler ${handler.name.text} has no variants; declare at least one variant line`;
			lowering.problems.push(error("PT216", message, handler.span));
		}
	}
}

function declareHandler(
	lowering: Lowering,
	{ transition, span }: Extract<Statement, { kind: "handler" }>,
): HandlerDraft {
	const existing = lowering.handlers.get(transition.text);
	if (existing !== undefined) {
		lowering.problems.push(error("PT201", `handler ${transition.text} is declared twice`, transition.span));
		return existing;
	}
	declareTransition(lowering, transition);
	const draft: HandlerDraft = { name: transition, span, variants: [], variantNames: new Set() };
	lowering.handlers.set(transition.text, draft);
	return draft;
}

function declareVariant(
	lowering: Lowering,
	current: HandlerDraft | undefined,
	{ name, param, outputs, span }: Extract<Statement, { kind: "variant" }>,
): void {
	if (current === undefined) {
		lowering.problems.push(error("PT216", `variant ${name.text} has no handler above it`, span));
		return;
	}
	if (current.variantNames.has(name.text)) {
		const message = `variant ${name.text} of handler ${current.name.text} is declared twice`;
		lowering.problems.push(error("PT201", message, name.span));
		return;
	}
	current.variantNames.add(name.text);
	for (const output of outputs) {
		declareUnitPlace(lowering, output.place);
	}
	current.variants.push({ name, param, span, rawOutputs: outputs, outputs: [] });
}

/** Adds the places that no `place` line declares, with colour set UNIT, and the transitions, in order of first use. */
function declareNodes(lowering: Lowering, nodes: readonly ChainNode[]): void {
	for (const { kind, name } of nodes) {
		if (kind === "place") {
			declareUnitPlace(lowering, name);
		} else {
			declareChainTransition(lowering, name);
		}
	}
}

function declareUnitPlace(lowering: Lowering, name: Name): void {
	if (lowering.places.has(name.text) || lowering.importedAliases.has(name.text)) {
		return;
	}
	if (isQualified(name.text)) {
		lowering.problems.push(error("PT208", `place ${name.text} is not in the net`, name.span));
		return;
	}
	lowering.places.set(name.text, { place: { id: placeId(name.text), colourSet: unit }, span: name.span });
}

function declareChainTransition(lowering: Lowering, name: Name): void {
	if (isQualified(name.text)) {
		lowering.problems.push(error("PT208", `transition ${name.text} is not in the net`, name.span));
		return;
	}
	declareTransition(lowering, name);
}

function declareTransition(lowering: Lowering, name: Name): void {
	if (!lowering.transitions.has(name.text)) {
		lowering.transitions.set(name.text, { name, incoming: [], outputs: [], guard: undefined, missingArc: undefined });
	}
}

function canonicalPlaceOf(lowering: Lowering, name: string): PlaceEntry | undefined {
	return lowering.fusion.canonicalPlaces.get(findName(lowering.fusion.placeParent, name));
}

function connectChain(lowering: Lowering, nodes: readonly ChainNode[], arcs: readonly ChainArc[]): void {
	arcs.forEach((arc, index) => {
		const from = nodes[index];
		const to = nodes[index + 1];
		if (from !== undefined && to !== undefined) {
			connect(lowering, from, to, arc);
		}
	});
}

function connect(lowering: Lowering, from: ChainNode, to: ChainNode, arc: ChainArc): void {
	const problem = directionProblem(from, to, arc);
	if (problem !== undefined) {
		lowering.problems.push(problem);
		return;
	}
	if (arc.mode === "inhibit") {
		refuseCounts(lowering, arc.inscription);
	}
	connectEndpoints(lowering, from, to, arc);
}

function connectEndpoints(lowering: Lowering, from: ChainNode, to: ChainNode, arc: ChainArc): void {
	const transition = from.kind === "place" ? to : from;
	const draft = lowering.transitions.get(transition.name.text);
	if (draft === undefined) {
		return;
	}
	if (from.kind === "place") {
		addIncomingArc(canonicalPlaceOf(lowering, from.name.text), draft, arc);
	} else {
		addArc(canonicalPlaceOf(lowering, to.name.text), draft.outputs, arc, draft);
	}
}

function addIncomingArc(entry: PlaceEntry | undefined, target: TransitionDraft, arc: ChainArc): void {
	if (entry === undefined && arc.mode === "ordinary") {
		target.missingArc = "consuming";
		return;
	}
	addArc(entry, target.incoming, arc, target);
}

function directionProblem(from: ChainNode, to: ChainNode, arc: ChainArc): Diagnostic | undefined {
	if (arc.mode !== "ordinary" && (from.kind !== "place" || to.kind !== "transition")) {
		return error("PT219", "a read or inhibitor arc goes from a place to a transition", arc.span);
	}
	if (from.kind === to.kind) {
		return error("PT203", `an arc must join a place and a transition, not two ${from.kind}s`, arc.span);
	}
	return undefined;
}

function hasCount(term: Term): boolean {
	return term.countSpan !== undefined || term.count !== 1;
}

function refuseCounts(lowering: Lowering, terms: readonly Term[]): void {
	for (const term of terms) {
		if (hasCount(term)) {
			lowering.problems.push(
				error(
					"PT220",
					"an inhibitor arc tests whether a token is there, so a count has no meaning",
					term.countSpan ?? term.span,
				),
			);
		}
	}
}

function connectHandlers(lowering: Lowering): void {
	for (const handler of lowering.handlers.values()) {
		connectOneHandler(lowering, handler);
	}
}

function connectOneHandler(lowering: Lowering, handler: HandlerDraft): void {
	const draft = lowering.transitions.get(handler.name.text);
	const outputs = draft?.outputs ?? [];
	for (const arc of outputs) {
		const message = `handler ${handler.name.text} cannot have direct output arcs; put outputs in variant lines`;
		lowering.problems.push(error("PT216", message, arc.span));
	}
	for (const variant of handler.variants) {
		connectVariantOutputs(lowering, variant, draft);
	}
}

function connectVariantOutputs(lowering: Lowering, variant: VariantDraft, draft: TransitionDraft | undefined): void {
	for (const output of variant.rawOutputs) {
		if (output.arc.mode !== "ordinary") {
			lowering.problems.push(
				error("PT221", "a variant output must use `->`, not a read or inhibitor arc", output.arc.span),
			);
			continue;
		}
		addArc(canonicalPlaceOf(lowering, output.place.text), variant.outputs, output.arc, draft);
	}
}

/** Adds an arc of the place to a transition's inputs or outputs. Each node of a chain is declared before this runs. */
function addArc(
	entry: PlaceEntry | undefined,
	arcs: ArcDraft[],
	arc: ChainArc,
	draft: TransitionDraft | undefined,
): void {
	const inscription = arc.inscription.length === 0 ? [unitTerm(arc.span)] : arc.inscription;
	if (entry !== undefined) {
		arcs.push({ ...arc, place: entry.place, inscription });
	} else if (draft !== undefined) {
		draft.missingArc ??= "other";
	}
}

function unitTerm(span: Span): Term {
	return { count: 1, value: { kind: "token", token: null }, span };
}

function declareGuards(lowering: Lowering, statements: readonly GuardStatement[]): void {
	for (const statement of statements) {
		const { text, span } = statement.transition;
		const draft = lowering.transitions.get(text);
		if (draft === undefined) {
			lowering.problems.push(error("PT208", `transition ${text} is not in the net`, span));
		} else if (draft.guard === undefined) {
			draft.guard = statement;
		} else {
			lowering.problems.push(error("PT201", `transition ${text} has a second guard`, statement.span));
		}
	}
}

function lowerAllTransitions(lowering: Lowering): LoweredTransitions {
	const transitions: Transition[] = [];
	const incidence = new Map<TransitionId, ReadonlyMap<PlaceId, number>>();
	const handlerIncidence = new Map<TransitionId, HandlerIncidence>();
	const spans = new Map<TransitionId, Span>();
	const variantSpans = new Map<TransitionId, ReadonlyMap<string, Span>>();
	for (const draft of lowering.transitions.values()) {
		const handlerDraft = lowering.handlers.get(draft.name.text);
		if (handlerDraft === undefined) {
			appendPlainLowering(lowering, draft, { transitions, incidence, handlerIncidence, spans });
		} else {
			appendHandlerLowering(lowering, draft, handlerDraft, { transitions, handlerIncidence, spans, variantSpans });
		}
	}
	return { transitions, incidence, handlerIncidence, spans, variantSpans };
}

type PlainTargets = {
	readonly transitions: Transition[];
	readonly incidence: Map<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly handlerIncidence: Map<TransitionId, HandlerIncidence>;
	readonly spans: Map<TransitionId, Span>;
};

function appendPlainLowering(lowering: Lowering, draft: TransitionDraft, targets: PlainTargets): void {
	const { start, prepared, consuming } = prepareTransitionInputs(lowering, draft);
	if (consuming.length === 0) {
		checkSource(lowering, draft, draft.name.span, draft.outputs.length > 0);
	}
	const lowered = { ...start, outputs: lowerExpressionArcs(lowering, draft.name.text, draft.outputs, prepared) };
	targets.transitions.push(lowered);
	targets.incidence.set(lowered.id, changes(consuming, draft.outputs));
	if (consuming.length > 0) {
		targets.handlerIncidence.set(lowered.id, {
			inputs: changes(consuming, []),
			variants: new Map([[DEFAULT_VARIANT, changes([], draft.outputs)]]),
		});
	}
	targets.spans.set(lowered.id, draft.name.span);
}

type HandlerTargets = {
	readonly transitions: Transition[];
	readonly handlerIncidence: Map<TransitionId, HandlerIncidence>;
	readonly spans: Map<TransitionId, Span>;
	readonly variantSpans: Map<TransitionId, ReadonlyMap<string, Span>>;
};

function appendHandlerLowering(
	lowering: Lowering,
	draft: TransitionDraft,
	handlerDraft: HandlerDraft,
	targets: HandlerTargets,
): void {
	const inputs = prepareTransitionInputs(lowering, draft);
	if (inputs.consuming.length === 0 && handlerDraft.variants.length > 0) {
		checkHandlerSource(lowering, draft, handlerDraft);
	}
	const lowered = lowerHandlerTransition({
		...inputs,
		span: handlerDraft.span,
		variants: handlerDraft.variants,
		resolveParam: (param) => resolveVariantParam(lowering, draft.name.text, inputs.prepared, param),
		lowerOutputs: (arcs, scope) => lowerExpressionArcs(lowering, draft.name.text, arcs, scope),
	});
	targets.transitions.push(lowered.handler);
	if (inputs.consuming.length > 0) {
		targets.handlerIncidence.set(lowered.handler.id, lowered.incidence);
	}
	targets.spans.set(lowered.handler.id, lowered.span);
	targets.variantSpans.set(lowered.handler.id, lowered.variantSpans);
}

function checkHandlerSource(lowering: Lowering, draft: TransitionDraft, handler: HandlerDraft): void {
	const hasOutputs = handler.variants.some((variant) => variant.outputs.length > 0);
	if (!hasOutputs && handler.variants.some((variant) => variant.rawOutputs.length > 0)) {
		return;
	}
	checkSource(lowering, draft, handler.span, hasOutputs);
}

function checkSource(lowering: Lowering, draft: TransitionDraft, span: Span, hasOutputs: boolean): void {
	if (!hasOutputs) {
		if (draft.missingArc === undefined) {
			lowering.problems.push(
				error("PT216", `transition ${draft.name.text} has neither consuming inputs nor outputs`, span),
			);
		}
		return;
	}
	if (draft.missingArc === "consuming") {
		return;
	}
	const test = draft.incoming.find((arc) => arc.mode === "read" || !arc.inscription.some(hasCount));
	if (test !== undefined) {
		const message = `add a consuming input arc to [${draft.name.text}] to use read or inhibitor arcs`;
		lowering.problems.push(error("PT222", message, test.span));
	}
}

function resolveVariantParam(
	lowering: Lowering,
	transitionName: string,
	prepared: PreparedInputs,
	param: VariantParam,
): ResolvedVariantParam {
	const rawColour = lowering.colours.byName.get(param.colour.text);
	if (rawColour === undefined) {
		lowering.problems.push(error("PT202", `colour set ${param.colour.text} is not declared`, param.colour.span));
	}
	const shadowed = prepared.variables.has(param.name.text);
	if (shadowed) {
		lowering.problems.push(
			error(
				"PT201",
				`variant parameter ${param.name.text} shadows a variable bound by an input or read arc of ${transitionName}`,
				param.name.span,
			),
		);
	}
	const colourSet = rawColour === undefined ? unknownColour : findColour(lowering.fusion.colourParent, rawColour);
	return { name: param.name.text, colourSet, domain: lowering.colourValues.get(colourSet), shadowed };
}

function prepareTransitionInputs(lowering: Lowering, draft: TransitionDraft): TransitionInputs {
	const bindingArcs = draft.incoming.filter(({ mode }) => mode !== "inhibit");
	const variables = inputVariables(lowering, bindingArcs);
	for (const arc of bindingArcs) {
		checkTokens(lowering, arc.place, arc.inscription);
		const where =
			arc.mode === "read"
				? "a read arc tests tokens or binds variables"
				: "an input arc takes tokens or binds variables";
		refuseExpressions(lowering, arc.inscription, where);
	}
	const values: VariableValues = new Map(
		[...variables].map(([name, colourSet]) => [name, lowering.colourValues.get(colourSet) ?? []]),
	);
	const condition = lowerGuard(lowering, draft.guard, values);
	const prepared = { variables, values, condition };
	const consuming = bindingArcs.filter(({ mode }) => mode === "ordinary");
	const reads = bindingArcs.filter(({ mode }) => mode === "read");
	const inhibitors = draft.incoming.filter(({ mode }) => mode === "inhibit");
	return {
		prepared,
		consuming,
		start: {
			id: transitionId(draft.name.text),
			variables: Object.fromEntries(variables),
			guard: condition.holds,
			inputs: consuming.flatMap(inputArcs),
			reads: reads.flatMap(inputArcs),
			inhibitors: lowerExpressionArcs(lowering, draft.name.text, inhibitors, prepared),
		},
	};
}

function lowerExpressionArcs(
	lowering: Lowering,
	transitionName: string,
	arcs: readonly ArcDraft[],
	prepared: PreparedInputs,
): readonly OutputArc[] {
	for (const arc of arcs) {
		checkTokens(lowering, arc.place, arc.inscription);
		checkExpressionArc(lowering, transitionName, prepared.variables, arc);
	}
	return arcs.map((arc) => outputArc(lowering, arc, { values: prepared.values, condition: prepared.condition }));
}

/**
 * A guard is true or false for each binding; a transition without one has `() => true`. Output and inhibitor expressions
 * run only for the bindings of a true guard, and not at all when the guard has an error.
 */
function lowerGuard(lowering: Lowering, statement: GuardStatement | undefined, values: VariableValues): Condition {
	if (statement === undefined) {
		return always;
	}
	const guard = lowered(lowering, statement.expression, {
		values,
		condition: always,
		check: (token) => (typeof token === "boolean" ? undefined : "a guard gives true or false"),
	});
	return { variables: guard.variables, holds: (binding) => guard.evaluate(binding) === true };
}

type ExpressionContext = {
	readonly values: VariableValues;
	readonly condition: Condition;
	readonly check: ResultCheck;
};

/** Records the problem of an expression and returns a stand-in that holds for no binding: the net has an error. */
function lowered(lowering: Lowering, expression: Expression, context: ExpressionContext): Lowered {
	const result = lowerExpression(expression, context.values, context.check, context.condition);
	if (result.ok) {
		return result.value;
	}
	lowering.problems.push(result.error);
	// Stryker disable next-line ArrayDeclaration: a stand-in guard holds for no binding, so its variables do not matter
	return { variables: [], evaluate: () => null };
}

function refuseExpressions(lowering: Lowering, terms: readonly Term[], where: string): void {
	for (const { value, span } of terms) {
		if (value.kind === "expression") {
			lowering.problems.push(
				error("PT213", `${where}; use CEL only in a guard or on an output or inhibitor arc`, span),
			);
		}
	}
}

/** Input and read arcs bind variables in source order. */
function inputVariables(lowering: Lowering, inputs: readonly ArcDraft[]): ReadonlyMap<string, ColourSet> {
	const variables = new Map<string, ColourSet>();
	for (const { place, inscription } of inputs) {
		for (const { name, span } of variableTerms(inscription)) {
			const known = variables.get(name) ?? place.colourSet;
			variables.set(name, known);
			if (!agrees(known, place.colourSet)) {
				lowering.problems.push(
					error(
						"PT204",
						`variable ${name} takes ${known.name} elsewhere, but place ${place.id} holds ${place.colourSet.name}`,
						span,
					),
				);
			}
		}
	}
	return variables;
}

function checkExpressionArc(
	lowering: Lowering,
	transition: string,
	variables: ReadonlyMap<string, ColourSet>,
	{ place, inscription }: ArcDraft,
): void {
	for (const { name, span } of variableTerms(inscription)) {
		const colourSet = variables.get(name);
		if (colourSet === undefined) {
			lowering.problems.push(
				error(
					"PT205",
					`variable ${name} is on no input or read arc of ${transition}, so no binding gives it a value`,
					span,
				),
			);
		} else if (!agrees(colourSet, place.colourSet)) {
			lowering.problems.push(
				error(
					"PT206",
					`variable ${name} holds ${colourSet.name}, but place ${place.id} holds ${place.colourSet.name}`,
					span,
				),
			);
		}
	}
}

function checkTokens(lowering: Lowering, place: Place, terms: readonly Term[]): void {
	for (const term of terms) {
		if (term.value.kind === "token" && !place.colourSet.contains(term.value.token)) {
			const text = term.value.token === null ? "() (a bare arc carries one)" : tokenText(term.value.token);
			const message = `token ${text} is not in ${place.colourSet.name}, the colour set of place ${place.id}`;
			lowering.problems.push(
				error("PT207", because(lowering, message, place.colourSet, term.value.token), term.span),
			);
		}
	}
}

/** The message, and after a colon the field that is wrong, when the colour set is a record. */
function because(lowering: Lowering, message: string, colourSet: ColourSet, token: Token): string {
	return withReason(message, lowering.colourReasons.get(colourSet)?.(token));
}

function variableTerms(terms: readonly Term[]): readonly { readonly name: string; readonly span: Span }[] {
	return terms.flatMap(({ value, span }) => (value.kind === "variable" ? [{ name: value.name, span }] : []));
}

function repeat<T>(value: T, count: number): readonly T[] {
	return Array.from({ length: count }, () => value);
}

/** One arc for the variables, which bind, and one for the literal tokens. */
function inputArcs({ place, inscription }: ArcDraft): readonly InputArc[] {
	const variables = inscription.flatMap(({ value, count }) =>
		value.kind === "variable" ? repeat(value.name, count) : [],
	);
	const tokens = literalTokens(inscription);
	return [
		...(variables.length > 0 ? [{ place, variables }] : []),
		...(tokens.length > 0 ? [{ place, expression: () => tokens }] : []),
	];
}

function outputArc(
	lowering: Lowering,
	{ place, inscription }: ArcDraft,
	context: Omit<ExpressionContext, "check">,
): OutputArc {
	const check: ResultCheck = (token) =>
		place.colourSet.contains(token)
			? undefined
			: because(
					lowering,
					`it is not in ${place.colourSet.name}, the colour set of place ${place.id}`,
					place.colourSet,
					token,
				);
	const producers = inscription.map((term) => ({
		count: term.count,
		produce: producer(lowering, term, { ...context, check }),
	}));
	return {
		place,
		expression: (binding) => producers.flatMap(({ count, produce }) => repeat(produce(binding), count)),
	};
}

function producer(lowering: Lowering, { value }: Term, context: ExpressionContext): LoweredExpression {
	switch (value.kind) {
		case "token":
			return () => value.token;
		case "variable":
			return (binding) => boundValue(value.name, binding);
		case "expression":
			return lowered(lowering, value.expression, context).evaluate;
	}
}

function boundValue(name: string, binding: Binding): Token {
	const bound = binding[name];
	if (bound === undefined) {
		throw new Error(`variable ${name} has no value, though lowering checked that an input or read arc binds it`);
	}
	return bound;
}

function knownPlace(lowering: Lowering, name: Name): Place | undefined {
	const entry = canonicalPlaceOf(lowering, name.text);
	if (entry === undefined) {
		lowering.problems.push(error("PT208", `place ${name.text} is not in the net`, name.span));
	}
	return entry?.place;
}

function lowerMarking(
	lowering: Lowering,
	statements: readonly Extract<Statement, { kind: "marking" }>[],
	base: Marking,
): Marking {
	const marking = new Map<PlaceId, Token[]>(Object.entries(base).map(([id, tokens]) => [placeId(id), [...tokens]]));
	for (const { place: name, tokens } of statements) {
		const place = knownPlace(lowering, name);
		markingVariables(lowering, tokens);
		refuseExpressions(lowering, tokens, "a marking holds tokens");
		if (place !== undefined) {
			checkTokens(lowering, place, tokens);
			marking.set(place.id, [...(marking.get(place.id) ?? []), ...literalTokens(tokens)]);
		}
	}
	return Object.fromEntries(marking);
}

function markingVariables(lowering: Lowering, terms: readonly Term[]): void {
	for (const { name, span } of variableTerms(terms)) {
		lowering.problems.push(
			error("PT209", `${name} is a name, but a marking holds tokens; write a string as "${name}"`, span),
		);
	}
}

/** The tokens of the terms that are not variables, each as many times as its count. */
function literalTokens(terms: readonly Term[]): readonly Token[] {
	return terms.flatMap(({ value, count }) => (value.kind === "token" ? repeat(value.token, count) : []));
}

function lowerFinals(
	lowering: Lowering,
	statements: readonly Extract<Statement, { kind: "final" }>[],
): readonly (readonly PlaceId[])[] | undefined {
	duplicates(
		lowering,
		"final line",
		statements.slice(1).map(({ span }) => span),
	);
	const alternatives = statements.flatMap(({ alternatives: list }) => list);
	const lowered = alternatives.map((names) => names.flatMap((name) => knownPlace(lowering, name)?.id ?? []));
	return statements.length === 0 ? undefined : lowered;
}

function lowerInvariants(
	lowering: Lowering,
	statements: readonly Extract<Statement, { kind: "invariant" }>[],
	imported: readonly DeclaredInvariant[],
	knownTransitions: ReadonlySet<TransitionId>,
	knownSources: ReadonlySet<TransitionId>,
): readonly DeclaredInvariant[] {
	const names = new Set(imported.map(({ name }) => name));
	const root = statements.map(({ name, sum, constant, span }) => {
		if (names.has(name)) {
			lowering.problems.push(error("PT201", `invariant ${JSON.stringify(name)} is declared twice`, span));
		}
		names.add(name);
		const { weights, handlerWeights } = weightsOf(lowering, sum, knownTransitions, knownSources);
		return { name, weights, handlerWeights, constant, span };
	});
	return [...imported, ...root];
}

/**
 * The weights of places and active transitions; a repeated target gets the exact bigint sum of its weights, checked
 * against `Number.MAX_SAFE_INTEGER` at the end so term order cannot cause a spurious overflow.
 */
function weightsOf(
	lowering: Lowering,
	sum: readonly WeightedTerm[],
	knownTransitions: ReadonlySet<TransitionId>,
	knownSources: ReadonlySet<TransitionId>,
): {
	readonly weights: Readonly<Record<PlaceId, number>>;
	readonly handlerWeights: Readonly<Record<TransitionId, number>>;
} {
	const placeTotals = new Map<PlaceId, { sum: bigint; name: Name }>();
	const handlerTotals = new Map<TransitionId, { sum: bigint; name: Name }>();
	for (const term of sum) {
		if (term.kind === "handler") {
			addHandlerTerm(lowering, handlerTotals, term, knownTransitions, knownSources);
		} else {
			const id = knownPlace(lowering, term.name)?.id;
			if (id !== undefined) {
				addWeight(placeTotals, id, term.weight, term.name);
			}
		}
	}
	return {
		weights: checkedWeights(lowering, placeTotals, "place"),
		handlerWeights: checkedWeights(lowering, handlerTotals, "handler"),
	};
}

function addHandlerTerm(
	lowering: Lowering,
	totals: Map<TransitionId, { sum: bigint; name: Name }>,
	term: WeightedTerm,
	knownTransitions: ReadonlySet<TransitionId>,
	knownSources: ReadonlySet<TransitionId>,
): void {
	const id = transitionId(term.name.text);
	if (knownSources.has(id)) {
		lowering.problems.push(
			error("PT208", `transition ${term.name.text} is a source and has no in-flight activations`, term.name.span),
		);
		return;
	}
	if (!knownTransitions.has(id)) {
		lowering.problems.push(error("PT208", `transition ${term.name.text} is not in the net`, term.name.span));
		return;
	}
	addWeight(totals, id, term.weight, term.name);
}

function addWeight<K extends string>(
	totals: Map<K, { sum: bigint; name: Name }>,
	id: K,
	weight: number,
	name: Name,
): void {
	const previous = totals.get(id)?.sum ?? 0n;
	totals.set(id, { sum: previous + BigInt(weight), name });
}

function checkedWeights(
	lowering: Lowering,
	totals: ReadonlyMap<PlaceId, { readonly sum: bigint; readonly name: Name }>,
	kind: "place",
): Readonly<Record<PlaceId, number>>;
function checkedWeights(
	lowering: Lowering,
	totals: ReadonlyMap<TransitionId, { readonly sum: bigint; readonly name: Name }>,
	kind: "handler",
): Readonly<Record<TransitionId, number>>;
function checkedWeights(
	lowering: Lowering,
	totals: ReadonlyMap<string, { readonly sum: bigint; readonly name: Name }>,
	kind: "place" | "handler",
): Readonly<Record<string, number>> {
	const weights = new Map<string, number>();
	for (const [id, { sum, name }] of totals) {
		if (!isSafeWeight(sum)) {
			const message = `the weights of ${kind} ${name.text} add up to a number beyond ±${String(Number.MAX_SAFE_INTEGER)}; write smaller weights`;
			lowering.problems.push(error("PT214", message, name.span));
		}
		weights.set(id, Number(sum));
	}
	return Object.fromEntries(weights);
}

function duplicates(lowering: Lowering, what: string, spans: readonly Span[]): void {
	for (const span of spans) {
		lowering.problems.push(error("PT201", `the file has a second ${what}`, span));
	}
}
