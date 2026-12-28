// Planted defect: a place with exactly the tokens the binding takes counts as short.
import type {
	Binding,
	Marking,
	NotABinding,
	NotEnabled,
	Result,
	Token,
	PlainTransition,
} from "../../packages/petri-net/src/index.ts";
import { err, ok, tokenKey, tokensAt } from "../../packages/petri-net/src/index.ts";
import { checkEnablement, consumeArcs, demandFromArcs, applyOutputs, plainOutputs } from "../../packages/petri-net/src/fire.ts";
import { keyedMarking } from "../../packages/petri-net/src/marking.ts";

function count(tokens: readonly Token[], token: Token): number {
	const key = tokenKey(token);
	return tokens.filter((candidate) => tokenKey(candidate) === key).length;
}

export function fireOffByOne(
	transition: PlainTransition,
	binding: Binding,
	marking: Marking,
): Result<Marking, NotABinding | NotEnabled> {
	const checked = checkEnablement(transition, binding, keyedMarking(marking).counts);
	if (!checked.ok) {
		return checked;
	}
	const demand = demandFromArcs(checked.value.arcs);
	const shortfalls = [...demand]
		.filter(([place, wanted]) => wanted.some((token) => count(tokensAt(marking, place), token) <= count(wanted, token)))
		.map(([place, wanted]) => ({ place, missing: wanted }));
	if (shortfalls.length > 0) {
		return err({ kind: "not-enabled", transition: transition.id, shortfalls });
	}
	return ok(applyOutputs(consumeArcs(checked.value.arcs, marking).marking, plainOutputs(transition, binding)));
}
