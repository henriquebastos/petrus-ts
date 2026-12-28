import type {
	ChainArc,
	ChainNode,
	Name,
	NetDocument,
	Statement,
	Term,
	VariantArc,
	VariantParam,
	WeightedTerm,
} from "./document.ts";
import { tokenText } from "./token-text.ts";

/**
 * Writes a parsed document back as text, one statement on each line, in the form that `parseNet` reads. It does not
 * keep comments or the spacing of the source. A `Net` holds functions, so only a document can be printed.
 */
export function printNet(document: NetDocument): string {
	return document.statements.map((statement) => `${printStatement(statement)}\n`).join("");
}

type Kind = Statement["kind"];
type StatementOf<K extends Kind> = Extract<Statement, { readonly kind: K }>;

const printers: { readonly [K in Kind]: (statement: StatementOf<K>) => string } = {
	net: ({ name, title }) => [`net ${name.text}`, ...(title === undefined ? [] : [JSON.stringify(title)])].join(" "),
	colour: ({ name, values }) => `colour ${name.text} = ${values.map(({ token }) => tokenText(token)).join(" | ")}`,
	record: ({ name, fields }) =>
		`colour ${name.text} = { ${fields.map((field) => `${field.name.text}: ${field.colour.text}`).join(", ")} }`,
	place: (statement) => `place ${place(statement.place)}: ${statement.colour.text}`,
	chain: ({ nodes, arcs }) => chain(nodes, arcs),
	marking: (statement) => `marking initial ${place(statement.place)} <- ${printTerms(statement.tokens)}`,
	final: ({ alternatives }) => `final ${alternatives.map((names) => names.map(place).join(" + ")).join(", ")}`,
	invariant: ({ name, sum: weighted, constant }) =>
		`invariant ${JSON.stringify(name)} ${sum(weighted)} = ${String(constant)}`,
	guard: ({ transition, expression }) => `guard [${transition.text}] \`${expression.source}\``,
	handler: ({ transition }) => `handler [${transition.text}]`,
	variant: ({ name, param, outputs }) => variantText(name, param, outputs),
	use: ({ alias, file }) => `use ${alias.text} = ${JSON.stringify(file)}`,
	fuse: ({ left, right }) => `fuse ${left.text} = ${right.text}`,
};

function variantText(name: Name, param: VariantParam | undefined, outputs: readonly VariantArc[]): string {
	const header = param === undefined ? name.text : `${name.text}(${param.name.text}: ${param.colour.text})`;
	const arcs = outputs.map((output) => `${arc(output.arc)} ${place(output.place)}`).join(", ");
	return arcs === "" ? `variant ${header}:` : `variant ${header}: ${arcs}`;
}

function printStatement<K extends Kind>(statement: StatementOf<K>): string {
	const printer: (statement: StatementOf<K>) => string = printers[statement.kind];
	return printer(statement);
}

function chain(nodes: readonly ChainNode[], arcs: readonly ChainArc[]): string {
	return nodes
		.map((node, index) =>
			[node.kind === "place" ? place(node.name) : `[${node.name.text}]`, arc(arcs[index])].join(" "),
		)
		.join(" ")
		.trimEnd();
}

const arrows: Readonly<Record<ChainArc["mode"], string>> = { ordinary: "->", read: "->?", inhibit: "->0" };

function arc(chainArc: ChainArc | undefined): string {
	if (chainArc === undefined) {
		return "";
	}
	const arrow = arrows[chainArc.mode];
	return chainArc.inscription.length === 0 ? arrow : `-${printTerms(chainArc.inscription)}${arrow}`;
}

function place(name: Name): string {
	return `(${name.text})`;
}

/** Terms as an arc, a marking or a play writes them: `2 * x, "a", `n + 1``. */
export function printTerms(list: readonly Term[]): string {
	return list
		.map(({ count, countSpan, value }) => {
			const text = valueText(value);
			return count === 1 && countSpan === undefined ? text : `${String(count)} * ${text}`;
		})
		.join(", ");
}

function valueText(value: Term["value"]): string {
	switch (value.kind) {
		case "variable":
			return value.name;
		case "token":
			return tokenText(value.token);
		case "expression":
			return `\`${value.expression.source}\``;
	}
}

/** `(a) + 2 [work] - (c)`: a weight of 1 is not written, and a negative weight is a `-` and its size. */
function sum(terms: readonly WeightedTerm[]): string {
	return terms
		.map(({ kind, weight, name }, index) => {
			const size = Math.abs(weight) === 1 ? "" : `${String(Math.abs(weight))} `;
			const sign = weight < 0 ? "- " : index === 0 ? "" : "+ ";
			const target = kind === "handler" ? `[${name.text}]` : place(name);
			return `${sign}${size}${target}`;
		})
		.join(" ");
}
