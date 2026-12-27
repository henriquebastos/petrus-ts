import type {
	ColourSet,
	HandlerTransition,
	HandlerVariant,
	InputArc,
	OutputArc,
	Place,
	PlaceId,
	Token,
} from "@petrus/petri-net";
import { transitionId } from "@petrus/petri-net";
import { unit } from "./colours.ts";
import type { Span } from "./diagnostic.ts";
import type { Name, Term, VariantParam } from "./document.ts";
import type { Condition, VariableValues } from "./expressions.ts";

/** Token deltas of one consuming transition: inputs consumed on reserve, and per-variant outputs on complete. */
export type HandlerIncidence = {
	readonly inputs: ReadonlyMap<PlaceId, number>;
	readonly variants: ReadonlyMap<string, ReadonlyMap<PlaceId, number>>;
};

/** An arc draft attached to a resolved place before lowering to a `petri-net` arc. */
export type ArcDraft = { readonly place: Place; readonly inscription: readonly Term[]; readonly span: Span };

/** Prepared input variables, finite domains and guard of a transition or handler. */
export type PreparedInputs = {
	readonly variables: ReadonlyMap<string, ColourSet>;
	readonly values: VariableValues;
	readonly condition: Condition;
};

/** Resolved typed payload of one variant, or `undefined` for unit-valued variants. */
export type ResolvedVariantParam = {
	readonly name: string;
	readonly colourSet: ColourSet;
	readonly domain: readonly Token[] | undefined;
	readonly shadowed: boolean;
};

type VariantInput = {
	readonly name: Name;
	readonly param: VariantParam | undefined;
	readonly span: Span;
	readonly outputs: readonly ArcDraft[];
};

/** Result of lowering one declarative `handler [t]` into its first-class `HandlerTransition`, incidence, and spans. */
export type LoweredHandler = {
	readonly handler: HandlerTransition;
	readonly incidence: HandlerIncidence;
	readonly span: Span;
	readonly variantSpans: ReadonlyMap<string, Span>;
};

/** Parameters for lowering one declarative handler transition. */
export type HandlerLoweringInput = {
	readonly transitionName: string;
	readonly span: Span;
	readonly prepared: PreparedInputs;
	readonly inputDrafts: readonly ArcDraft[];
	readonly inputs: readonly InputArc[];
	readonly variants: readonly VariantInput[];
	readonly resolveParam: (param: VariantParam) => ResolvedVariantParam;
	readonly lowerOutputs: (arcs: readonly ArcDraft[], scope: PreparedInputs) => readonly OutputArc[];
};

/**
 * Lowers a declarative `handler [t]` directly into a first-class `@petrus/petri-net` `HandlerTransition` and its
 * structural incidence (`inputs` and per-variant `outputs`), supporting both unit and typed variant payloads.
 */
export function lowerHandlerTransition({
	transitionName,
	span,
	prepared,
	inputDrafts,
	inputs,
	variants,
	resolveParam,
	lowerOutputs,
}: HandlerLoweringInput): LoweredHandler {
	const id = transitionId(transitionName);
	const variantEntries: (readonly [string, HandlerVariant])[] = [];
	const variantIncidence = new Map<string, ReadonlyMap<PlaceId, number>>();
	const variantSpans = new Map<string, Span>();
	for (const variant of variants) {
		const loweredVariant = lowerOneVariant(variant, prepared, resolveParam, lowerOutputs);
		variantEntries.push([variant.name.text, loweredVariant]);
		variantIncidence.set(variant.name.text, changes([], variant.outputs));
		variantSpans.set(variant.name.text, variant.span);
	}
	return {
		handler: {
			id,
			variables: Object.fromEntries(prepared.variables),
			guard: prepared.condition.holds,
			inputs,
			variants: Object.fromEntries(variantEntries),
		},
		incidence: { inputs: changes(inputDrafts, []), variants: variantIncidence },
		span,
		variantSpans,
	};
}

function lowerOneVariant(
	variant: VariantInput,
	prepared: PreparedInputs,
	resolveParam: (param: VariantParam) => ResolvedVariantParam,
	lowerOutputs: (arcs: readonly ArcDraft[], scope: PreparedInputs) => readonly OutputArc[],
): HandlerVariant {
	if (variant.param === undefined) {
		const outputs = lowerOutputs(variant.outputs, prepared);
		return {
			value: unit,
			domain: [null],
			outputs: outputs.map((arc) => ({ place: arc.place, expression: (binding) => arc.expression(binding) })),
		};
	}
	const resolved = resolveParam(variant.param);
	const scope = extendScope(prepared, resolved);
	const outputs = lowerOutputs(variant.outputs, scope);
	const mapped = outputs.map((arc) => ({
		place: arc.place,
		expression: (binding: Readonly<Record<string, Token>>, value: Token) =>
			arc.expression({ ...binding, [resolved.name]: value }),
	}));
	return resolved.domain === undefined
		? { value: resolved.colourSet, outputs: mapped }
		: { value: resolved.colourSet, domain: resolved.domain, outputs: mapped };
}

function extendScope(prepared: PreparedInputs, param: ResolvedVariantParam): PreparedInputs {
	if (param.shadowed) {
		return prepared;
	}
	const variables = new Map(prepared.variables);
	variables.set(param.name, param.colourSet);
	const values = new Map(prepared.values);
	values.set(param.name, param.domain ?? []);
	return { variables, values, condition: prepared.condition };
}

/**
 * The tokens that one occurrence of a transition adds to each place, less the tokens it takes. Each arc moves a
 * fixed number of tokens, whatever the binding: each term of an inscription is one token, `count` times.
 */
export function changes(inputs: readonly ArcDraft[], outputs: readonly ArcDraft[]): ReadonlyMap<PlaceId, number> {
	const change = new Map<PlaceId, number>();
	const add = ({ place, inscription }: ArcDraft, sign: number): void => {
		const count = inscription.reduce((sum, term) => sum + term.count, 0);
		change.set(place.id, (change.get(place.id) ?? 0) + sign * count);
	};
	for (const arc of inputs) {
		add(arc, -1);
	}
	for (const arc of outputs) {
		add(arc, 1);
	}
	return change;
}
