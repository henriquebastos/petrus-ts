// Planted defect: after binding validation, only variable arcs count toward shortfalls and consumption.
import type {
	Binding,
	Marking,
	NotABinding,
	NotEnabled,
	PlaceId,
	Result,
	Token,
	PlainTransition,
} from "../../packages/petri-net/src/index.ts";
import { err, ok, removeTokens, tokensAt } from "../../packages/petri-net/src/index.ts";
import { checkEnablement, applyOutputs, plainOutputs } from "../../packages/petri-net/src/fire.ts";
import { keyedMarking } from "../../packages/petri-net/src/marking.ts";
import { takeTokens } from "../../packages/petri-net/src/token.ts";

export function fireWithoutExpressionArcs(
	transition: PlainTransition,
	binding: Binding,
	marking: Marking,
): Result<Marking, NotABinding | NotEnabled> {
	const checked = checkEnablement(transition, binding, keyedMarking(marking).counts);
	if (!checked.ok && checked.error.kind === "not-a-binding") {
		return checked;
	}
	const demand = new Map<PlaceId, Token[]>();
	for (const arc of transition.inputs) {
		if (arc.variables !== undefined && arc.variables.length > 0) {
			const taken = arc.variables.map((name) => binding[name] ?? null);
			demand.set(arc.place.id, [...(demand.get(arc.place.id) ?? []), ...taken]);
		}
	}
	const shortfalls = [...demand]
		.map(([place, wanted]) => ({ place, missing: takeTokens(tokensAt(marking, place), wanted).missing }))
		.filter((shortfall) => shortfall.missing.length > 0);
	if (shortfalls.length > 0) {
		return err({ kind: "not-enabled", transition: transition.id, shortfalls });
	}
	const consumed = [...demand].reduce((next, [place, wanted]) => removeTokens(next, place, wanted), marking);
	return ok(applyOutputs(consumed, plainOutputs(transition, binding)));
}
