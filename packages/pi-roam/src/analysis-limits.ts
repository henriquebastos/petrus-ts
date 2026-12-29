import type { ChainNode, LoweredNet, NetDocument, Span, Statement } from "@petrus/net-text";
import type { ColourSet, PlaceId, Result, Transition } from "@petrus/petri-net";
import { err, ok, tokenKey } from "@petrus/petri-net";

export const maxBindings = 4096;
export const maxResults = 1024;

function declaredColours(document: NetDocument): ReadonlyMap<string, number> {
	const colours = new Map([["UNIT", 1]]);
	for (const line of document.statements) {
		if (line.kind === "colour")
			colours.set(line.name.text, new Set(line.values.map(({ token }) => tokenKey(token))).size);
		if (line.kind === "record") {
			const product = line.fields.reduce((size, field) => size * (colours.get(field.colour.text) ?? Infinity), 1);
			colours.set(line.name.text, product);
		}
	}
	return colours;
}

function plainResults(nodes: readonly ChainNode[], counted: Set<string>): number {
	const before = counted.size;
	for (const node of nodes) {
		if (node.kind === "transition") counted.add(node.name.text);
	}
	return counted.size - before;
}

// The search compiles one completion per value and copies every output arc into each completion.
function resultCost(line: Statement, colours: ReadonlyMap<string, number>, counted: Set<string>): number {
	if (line.kind === "chain") return plainResults(line.nodes, counted);
	if (line.kind !== "variant") return 0;
	const values = line.param ? (colours.get(line.param.colour.text) ?? 0) : 1;
	return values * Math.max(1, line.outputs.length);
}

/** Charge each module instance before lowering materializes records. Track place sizes for input products. */
export function collectDomains(
	sizes: Map<string, number>,
	prefix: string,
	document: NetDocument,
	available: number,
): Result<number, Span> {
	const colours = declaredColours(document);
	const handlers = document.statements.filter((line) => line.kind === "handler");
	const counted = new Set(handlers.map(({ transition }) => transition.text));
	for (const line of document.statements) {
		if (line.kind === "place") sizes.set(prefix + line.place.text, colours.get(line.colour.text) ?? Infinity);
		available -= resultCost(line, colours, counted);
		if (available < 0) return err(line.span);
	}
	return ok(available);
}

/** A fused place has the same domain as each alias. Undeclared places have the single UNIT value. */
export function oversizedProduct(lowered: LoweredNet, sizes: ReadonlyMap<string, number>): Transition | undefined {
	const domains = new Map<ColourSet, number>();
	for (const place of lowered.net.places) {
		const size = sizes.get(place.id);
		if (size !== undefined) domains.set(place.colourSet, size);
	}
	return lowered.net.transitions.find(
		({ variables }) =>
			Object.values(variables).reduce((n, colour) => n * (domains.get(colour) ?? 1), 1) > maxBindings,
	);
}

function sum(column: ReadonlyMap<PlaceId, number>): number {
	return [...column.values()].reduce((total, value) => total + value, 0);
}

function maxGrowth(lowered: LoweredNet): number {
	let growth = 0;
	for (const { inputs, variants } of lowered.handlerIncidence.values()) {
		const consumed = sum(inputs);
		for (const outputs of variants.values()) growth = Math.max(growth, consumed + sum(outputs));
	}
	return growth;
}

/** At depth d, at most floor(d/2) firings have finished. Each unfinished firing replaces at least one token. */
export function stateLimit(lowered: LoweredNet): number {
	const initial = Object.values(lowered.initial).reduce((n, tokens) => n + tokens.length, 0);
	const growth = maxGrowth(lowered);
	let budget = 1_000_000;
	for (let index = 0; index < 10_000; index++) {
		// The shortest path to a state cannot be longer than its discovery index.
		budget -= initial + Math.floor(index / 2) * growth;
		if (budget < 0) return index;
	}
	return 10_000;
}
