import type { ColourSet, Place, PlaceId, Result, Token, Transition, TransitionId } from "@petrus/petri-net";
import { err, ok, placeId, transitionId } from "@petrus/petri-net";
import type { Diagnostic, Span } from "./diagnostic.ts";
import { error, withFile } from "./diagnostic.ts";
import type { NetDocument, Statement } from "./document.ts";
import type { DeclaredInvariant, PlaceEntry } from "./fusion.ts";
import { rewriteHandler, rewriteTransition, unionColour } from "./fusion.ts";
import type { HandlerSpec } from "./handlers.ts";
import type { ImportedModules, LoweredModule, LoweredNet } from "./lower.ts";
import { lowerModule, sortDiagnostics } from "./lower.ts";
import { parseNet } from "./parse.ts";

/** Reads the text of a referenced `.pnet` file, or returns `undefined` when it cannot be read. */
export type ReadNetFile = (file: string) => string | undefined;

/** Options for resolving `use` module imports relative to the root `.pnet` file. */
export type ReadNetOptions = {
	readonly file: string;
	readonly readFile: ReadNetFile;
};

/**
 * Parses a net file and builds its net. When a line does not parse, it returns only the syntax errors: the net
 * without that line would give errors that are not in the text, such as a place that the line declared.
 * Pass `options` (`{ file, readFile }`) to resolve and compose `use`d sub-nets via port fusion.
 */
export function readNet(source: string, options?: ReadNetOptions): Result<LoweredNet, readonly Diagnostic[]> {
	const { document, diagnostics } = parseNet(source);
	if (diagnostics.length > 0) {
		return err(diagnostics);
	}
	if (options === undefined) {
		const lowered = lowerModule(document);
		return lowered.ok ? ok(lowered.value.lowered) : lowered;
	}
	return loadWithStack(document, options);
}

type UseStatement = Extract<Statement, { kind: "use" }>;
type ModuleResult = Result<LoweredModule, readonly Diagnostic[]>;

type LoadedUse = {
	readonly alias: string;
	readonly span: Span;
	readonly file: string;
	readonly module: LoweredModule;
};

type ChildOrigin = {
	readonly alias: string;
	readonly span: Span;
};

type LoadFrame = {
	readonly file: string;
	readonly document: NetDocument;
	readonly uses: readonly UseStatement[];
	index: number;
	readonly seen: Set<string>;
	readonly seenErrors: Set<string>;
	readonly problems: Diagnostic[];
	readonly loaded: LoadedUse[];
};

type ChildFrame = {
	readonly frame: LoadFrame;
	readonly origin: ChildOrigin;
};

type StackEntry = {
	readonly parent: LoadFrame;
	readonly origin: ChildOrigin;
};

type LoaderState = {
	readonly readFile: ReadNetFile;
	readonly active: Set<string>;
	readonly cache: Map<string, ModuleResult>;
	readonly missing: Set<string>;
};

function createFrame(file: string, document: NetDocument): LoadFrame {
	const uses = document.statements.filter((statement): statement is UseStatement => statement.kind === "use");
	return {
		file,
		document,
		uses,
		index: 0,
		seen: new Set(),
		seenErrors: new Set(),
		problems: [],
		loaded: [],
	};
}

/**
 * Iterative post-order module loader with memoization: handles arbitrarily deep graphs without call-stack overflow
 * and prevents exponential error amplification across diamond imports.
 */
function loadWithStack(rootDocument: NetDocument, options: ReadNetOptions): Result<LoweredNet, readonly Diagnostic[]> {
	const rootFile = normalizePath(options.file);
	const stack: StackEntry[] = [];
	let current = createFrame(rootFile, rootDocument);
	const state: LoaderState = {
		readFile: options.readFile,
		active: new Set([rootFile]),
		cache: new Map(),
		missing: new Set(),
	};
	for (;;) {
		const next = nextChildFrame(current, state);
		if (next !== undefined) {
			stack.push({ parent: current, origin: next.origin });
			current = next.frame;
			continue;
		}
		state.active.delete(current.file);
		const result = finishFrame(current, state.cache);
		const entry = stack.pop();
		if (entry === undefined) {
			return result.ok ? ok(result.value.lowered) : result;
		}
		applyModuleResult(entry.parent, entry.origin, current.file, result);
		current = entry.parent;
	}
}

function nextChildFrame(frame: LoadFrame, state: LoaderState): ChildFrame | undefined {
	for (let statement = frame.uses[frame.index]; statement !== undefined; statement = frame.uses[frame.index]) {
		frame.index += 1;
		const child = openUse(frame, statement, state);
		if (child !== undefined) {
			return child;
		}
	}
	return undefined;
}

function openUse(frame: LoadFrame, { alias, file, span }: UseStatement, state: LoaderState): ChildFrame | undefined {
	if (frame.seen.has(alias.text)) {
		recordProblem(frame, error("PT201", `alias ${alias.text} is declared twice`, alias.span));
		return undefined;
	}
	frame.seen.add(alias.text);
	const resolved = resolveNetPath(frame.file, file);
	if (state.active.has(resolved)) {
		recordProblem(frame, error("PT217", `cyclic use of ${JSON.stringify(resolved)}`, span));
		return undefined;
	}
	return resolveChild(frame, { alias: alias.text, file, resolved, span }, state);
}

type ChildRequest = {
	readonly alias: string;
	readonly file: string;
	readonly resolved: string;
	readonly span: Span;
};

function resolveChild(frame: LoadFrame, request: ChildRequest, state: LoaderState): ChildFrame | undefined {
	if (state.missing.has(request.resolved)) {
		recordProblem(frame, error("PT217", `cannot read module ${JSON.stringify(request.file)}`, request.span));
		return undefined;
	}
	const cached = state.cache.get(request.resolved);
	if (cached !== undefined) {
		applyModuleResult(frame, { alias: request.alias, span: request.span }, request.resolved, cached);
		return undefined;
	}
	return parseChild(frame, request, state);
}

function parseChild(
	frame: LoadFrame,
	{ alias, file, resolved, span }: ChildRequest,
	state: LoaderState,
): ChildFrame | undefined {
	const text = state.readFile(resolved);
	if (text === undefined) {
		state.missing.add(resolved);
		recordProblem(frame, error("PT217", `cannot read module ${JSON.stringify(file)}`, span));
		return undefined;
	}
	const parsed = parseNet(text);
	if (parsed.diagnostics.length > 0) {
		const tagged = tagDiagnostics(parsed.diagnostics, resolved);
		state.cache.set(resolved, err(tagged));
		appendProblems(frame, tagged);
		return undefined;
	}
	state.active.add(resolved);
	return { frame: createFrame(resolved, parsed.document), origin: { alias, span } };
}

function finishFrame(frame: LoadFrame, cache: Map<string, ModuleResult>): ModuleResult {
	const result =
		frame.problems.length > 0
			? err(sortDiagnostics(frame.problems))
			: lowerModule(frame.document, combineImported(frame.loaded));
	cache.set(frame.file, result);
	return result;
}

function applyModuleResult(parent: LoadFrame, origin: ChildOrigin, childFile: string, result: ModuleResult): void {
	if (!result.ok) {
		appendProblems(parent, tagDiagnostics(result.error, childFile));
		return;
	}
	parent.loaded.push({ alias: origin.alias, span: origin.span, file: childFile, module: result.value });
}

function tagDiagnostics(diagnostics: readonly Diagnostic[], file: string): readonly Diagnostic[] {
	const tagged: Diagnostic[] = [];
	for (const problem of diagnostics) {
		tagged.push({ ...problem, span: withFile(problem.span, file) });
	}
	return tagged;
}

function appendProblems(frame: LoadFrame, problems: readonly Diagnostic[]): void {
	for (const problem of problems) {
		recordProblem(frame, problem);
	}
}

function recordProblem(frame: LoadFrame, problem: Diagnostic): void {
	const key = diagnosticKey(problem);
	if (!frame.seenErrors.has(key)) {
		frame.seenErrors.add(key);
		frame.problems.push(problem);
	}
}

function diagnosticKey({ code, message, span }: Diagnostic): string {
	return JSON.stringify([span.file, span.start, span.end, code, message]);
}

type CombinedAccumulator = {
	readonly places: Map<string, PlaceEntry>;
	readonly busyPlaces: Map<string, PlaceEntry>;
	readonly placeAliases: Map<string, string>;
	readonly plainTransitions: Transition[];
	readonly analysisTransitions: Transition[];
	readonly handlers: HandlerSpec[];
	readonly initial: Map<PlaceId, readonly Token[]>;
	readonly invariants: DeclaredInvariant[];
	readonly incidence: Map<TransitionId, ReadonlyMap<PlaceId, number>>;
	readonly transitionSpans: Map<TransitionId, Span>;
	readonly uses: Map<string, Span>;
	readonly fuses: Map<PlaceId, Span>;
	readonly colourValues: Map<ColourSet, readonly Token[]>;
	readonly colourReasons: Map<ColourSet, (token: Token) => string | undefined>;
	readonly colourParent: Map<ColourSet, ColourSet>;
};

function combineImported(loaded: readonly LoadedUse[]): ImportedModules {
	const acc: CombinedAccumulator = {
		places: new Map(),
		busyPlaces: new Map(),
		placeAliases: new Map(),
		plainTransitions: [],
		analysisTransitions: [],
		handlers: [],
		initial: new Map(),
		invariants: [],
		incidence: new Map(),
		transitionSpans: new Map(),
		uses: new Map(),
		fuses: new Map(),
		colourValues: new Map(),
		colourReasons: new Map(),
		colourParent: new Map(),
	};
	for (const entry of loaded) {
		addPrefixedModule(acc, entry);
	}
	return { ...acc, initial: Object.fromEntries(acc.initial) };
}

function addPrefixedModule(acc: CombinedAccumulator, { alias, span, file, module }: LoadedUse): void {
	const prefix = `${alias}.`;
	const { lowered } = module;
	acc.uses.set(alias, span);
	copyMap(acc.colourValues, module.colourValues);
	copyMap(acc.colourReasons, module.colourReasons);
	for (const [child, parent] of module.colourParent) {
		unionColour(acc.colourParent, parent, child);
	}
	const { placeMap, busyColours } = prefixPlaces(acc, lowered, prefix, file);
	prefixTransitions(acc, lowered, { prefix, placeMap, busyColours });
	prefixMetadata(acc, lowered, prefix, file);
	prefixNestedSources(acc, lowered, prefix, file);
}

function copyMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
	for (const [key, value] of source) {
		target.set(key, value);
	}
}

type PlaceMaps = {
	readonly placeMap: Map<Place, Place>;
	readonly busyColours: Map<ColourSet, ColourSet>;
};

function prefixPlaces(acc: CombinedAccumulator, lowered: LoweredNet, prefix: string, file: string): PlaceMaps {
	const placeMap = new Map<Place, Place>();
	const busyColours = new Map<ColourSet, ColourSet>();
	const authored = new Set(lowered.net.places);
	for (const place of lowered.net.places) {
		const id = placeId(`${prefix}${place.id}`);
		const prefixed: Place = { id, colourSet: place.colourSet };
		placeMap.set(place, prefixed);
		acc.places.set(id, { place: prefixed, span: withFile(placeSpan(lowered, place.id), file) });
	}
	for (const place of lowered.analysisNet.places) {
		if (!authored.has(place)) {
			addPrefixedBusy(acc, lowered, { place, prefix, file, placeMap, busyColours });
		}
	}
	for (const [fromId, toId] of lowered.placeAliases) {
		acc.placeAliases.set(`${prefix}${fromId}`, `${prefix}${toId}`);
	}
	return { placeMap, busyColours };
}

type BusyPrefixContext = {
	readonly place: Place;
	readonly prefix: string;
	readonly file: string;
	readonly placeMap: Map<Place, Place>;
	readonly busyColours: Map<ColourSet, ColourSet>;
};

function addPrefixedBusy(
	acc: CombinedAccumulator,
	lowered: LoweredNet,
	{ place, prefix, file, placeMap, busyColours }: BusyPrefixContext,
): void {
	const id = placeId(`${prefix}${place.id}`);
	const colourSet: ColourSet = { name: `${prefix}${place.colourSet.name}`, contains: place.colourSet.contains };
	const prefixed: Place = { id, colourSet };
	placeMap.set(place, prefixed);
	busyColours.set(place.colourSet, colourSet);
	acc.busyPlaces.set(id, { place: prefixed, span: withFile(placeSpan(lowered, place.id), file) });
}

function placeSpan(lowered: LoweredNet, id: PlaceId): Span {
	// Stryker disable next-line ConditionalExpression: every place in a lowered net has an entry in sources.places
	return lowered.sources.places.get(id) ?? lowered.sources.net;
}

type PrefixContext = {
	readonly prefix: string;
	readonly placeMap: ReadonlyMap<Place, Place>;
	readonly busyColours: ReadonlyMap<ColourSet, ColourSet>;
};

function prefixTransitions(acc: CombinedAccumulator, lowered: LoweredNet, context: PrefixContext): void {
	const mapPlace = (place: Place): Place => mappedPlace(context.placeMap, place);
	const mapColour = (colourSet: ColourSet): ColourSet => context.busyColours.get(colourSet) ?? colourSet;
	for (const transition of lowered.net.transitions) {
		acc.plainTransitions.push(
			rewriteTransition(transition, transitionId(`${context.prefix}${transition.id}`), mapPlace, mapColour),
		);
	}
	for (const transition of lowered.analysisNet.transitions) {
		acc.analysisTransitions.push(
			rewriteTransition(transition, transitionId(`${context.prefix}${transition.id}`), mapPlace, mapColour),
		);
	}
	for (const handler of lowered.handlers) {
		acc.handlers.push(
			rewriteHandler(handler, transitionId(`${context.prefix}${handler.id}`), mapPlace, (colourSet) => colourSet),
		);
	}
}

function mappedPlace(placeMap: ReadonlyMap<Place, Place>, place: Place): Place {
	// Stryker disable next-line ConditionalExpression: every arc place belongs to the module's lowered net
	return placeMap.get(place) ?? place;
}

function prefixMetadata(acc: CombinedAccumulator, lowered: LoweredNet, prefix: string, file: string): void {
	for (const [id, tokens] of Object.entries(lowered.initial)) {
		acc.initial.set(placeId(`${prefix}${id}`), tokens);
	}
	for (const invariant of lowered.invariants) {
		acc.invariants.push({
			name: `${prefix}${invariant.name}`,
			weights: Object.fromEntries(
				Object.entries(invariant.weights).map(([pid, weight]) => [placeId(`${prefix}${pid}`), weight]),
			),
			constant: invariant.constant,
			span: withFile(invariant.span, file),
		});
	}
	for (const [tid, column] of lowered.incidence) {
		const prefixedColumn = new Map([...column].map(([pid, delta]) => [placeId(`${prefix}${pid}`), delta]));
		acc.incidence.set(transitionId(`${prefix}${tid}`), prefixedColumn);
	}
}

function prefixNestedSources(acc: CombinedAccumulator, lowered: LoweredNet, prefix: string, file: string): void {
	for (const [tid, span] of lowered.sources.transitions) {
		acc.transitionSpans.set(transitionId(`${prefix}${tid}`), withFile(span, file));
	}
	for (const [childAlias, span] of lowered.sources.uses) {
		acc.uses.set(`${prefix}${childAlias}`, withFile(span, file));
	}
	for (const [pid, span] of lowered.sources.fuses) {
		acc.fuses.set(placeId(`${prefix}${pid}`), withFile(span, file));
	}
}

/** Resolves `target` relative to `fromFile` using normalized POSIX `/` segments. */
export function resolveNetPath(fromFile: string, target: string): string {
	const combined = target.startsWith("/") ? target : `${fromFile.slice(0, fromFile.lastIndexOf("/") + 1)}${target}`;
	return normalizePath(combined);
}

function normalizePath(path: string): string {
	const absolute = path.startsWith("/");
	const segments: string[] = [];
	for (const part of path.split("/")) {
		applySegment(segments, part, absolute);
	}
	return `${absolute ? "/" : ""}${segments.join("/")}`;
}

function applySegment(segments: string[], part: string, absolute: boolean): void {
	if (part === "" || part === ".") {
		return;
	}
	if (part === "..") {
		popSegment(segments, absolute);
		return;
	}
	segments.push(part);
}

function popSegment(segments: string[], absolute: boolean): void {
	if (segments.length > 0 && segments.at(-1) !== "..") {
		segments.pop();
	} else if (!absolute) {
		segments.push("..");
	}
}
