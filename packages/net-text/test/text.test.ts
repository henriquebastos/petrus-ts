import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { Binding, Marking, Net, Token } from "@petrus/petri-net";
import {
	enabledElements,
	fire,
	isHandlerTransition,
	markingProblems,
	netProblems,
	placeId,
	tokenKey,
	transitionId,
} from "@petrus/petri-net";
import type { ChainArc, Diagnostic, LoweredNet, NetDocument, Span, Statement, Term } from "../src/index.ts";
import { formatDiagnostic, lowerNet, parseNet, printNet, readNet, tokenText } from "../src/index.ts";

const mutualExclusion = `// Dijkstra's mutual exclusion
net mutual_exclusion "Mutual exclusion"
colour Process = "p1" | "p2"
colour Lock = "lock"
place (waiting): Process
place (mutex): Lock
place (busy): Process

(waiting) -process-> [enter] -process-> (busy) -process-> [leave] -process-> (finished)
(mutex) -lock-> [enter]
[leave] -"lock"-> (mutex)
place (finished): Process

marking initial (waiting) <- "p1", "p2"
marking initial (mutex) <- "lock"
final (finished)
invariant "one holder" (mutex) + (busy) = 1
`;

function lowered(source: string): LoweredNet {
	const result = readNet(source);
	if (!result.ok) {
		throw new Error(result.error.map((diagnostic) => formatDiagnostic("net", diagnostic)).join("\n"));
	}
	return result.value;
}

/** Fires the binding element of the transition named `name`; a failure fails the test. */
function fireNamed(net: Net, name: string, binding: Binding, marking: Marking): Marking {
	const transition = net.transitions.find(({ id }) => id === transitionId(name));
	const fired =
		transition === undefined || isHandlerTransition(transition) ? undefined : fire(transition, binding, marking);
	if (fired?.ok !== true) {
		throw new Error(`${name} does not fire`);
	}
	return fired.value;
}

function errors(source: string): readonly string[] {
	const result = readNet(source);
	return result.ok ? [] : result.error.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic));
}

describe("examples", () => {
	test("reads a coloured net into a net of petri-net with its marking, facts and source positions", () => {
		const { name, net, initial, finals, invariants } = lowered(mutualExclusion);
		expect(name).toBe("mutual_exclusion");
		expect(netProblems(net)).toStrictEqual([]);
		expect(markingProblems(net, initial)).toStrictEqual([]);
		expect(net.places.map(({ id, colourSet }) => [id, colourSet.name])).toStrictEqual([
			["waiting", "Process"],
			["mutex", "Lock"],
			["busy", "Process"],
			["finished", "Process"],
		]);
		expect(initial).toStrictEqual({ waiting: ["p1", "p2"], mutex: ["lock"] });
		expect(finals).toStrictEqual([["finished"]]);
		expect(invariants).toStrictEqual([
			{
				name: "one holder",
				weights: { mutex: 1, busy: 1 },
				handlerWeights: {},
				constant: 1,
				span: invariants[0]?.span,
			},
		]);
	});

	test("points the net line, each place, transition, final line and invariant at its text", () => {
		const { invariants, sources } = lowered(mutualExclusion);
		const at = (span: Span | undefined): readonly [string, number, number] | undefined =>
			span === undefined ? undefined : [mutualExclusion.slice(span.start, span.end), span.line, span.column];
		expect(at(invariants[0]?.span)).toStrictEqual(['invariant "one holder" (mutex) + (busy) = 1', 17, 1]);
		expect(at(sources.net)).toStrictEqual(['net mutual_exclusion "Mutual exclusion"', 2, 1]);
		expect(at(sources.places.get(placeId("finished")))).toStrictEqual(["place (finished): Process", 12, 1]);
		expect(at(sources.places.get(placeId("waiting")))).toStrictEqual(["place (waiting): Process", 5, 1]);
		expect(at(sources.transitions.get(transitionId("leave")))).toStrictEqual(["leave", 9, 60]);
		expect(at(sources.final)).toStrictEqual(["final (finished)", 16, 1]);
	});

	test("binds the variables of an arc to the tokens of its place, and the outputs give them on", () => {
		const { net, initial } = lowered(mutualExclusion);
		expect(enabledElements(net, initial).map(({ binding }) => binding)).toStrictEqual([
			{ process: "p1", lock: "lock" },
			{ process: "p2", lock: "lock" },
		]);
		const entered = fireNamed(net, "enter", { process: "p2", lock: "lock" }, initial);
		expect(entered).toStrictEqual({ waiting: ["p1"], busy: ["p2"] });
		expect(fireNamed(net, "leave", { process: "p2" }, entered)).toStrictEqual({
			waiting: ["p1"],
			finished: ["p2"],
			mutex: ["lock"],
		});
	});

	test("a place that no line declares holds (), and a bare arc and 2 * () carry unit tokens", () => {
		const { net, initial, finals } = lowered(
			"(fork) -2 * ()-> [eat] -> (fed)\n[eat] -> (fork)\nmarking initial (fork) <- 2 * (), null\nfinal (fed) + (fork), (fed)\n",
		);
		expect(net.places.map(({ colourSet }) => colourSet.name)).toStrictEqual(["UNIT", "UNIT"]);
		expect(initial).toStrictEqual({ fork: [null, null, null] });
		expect(finals).toStrictEqual([["fed", "fork"], ["fed"]]);
		expect(fireNamed(net, "eat", {}, initial)).toStrictEqual({ fork: [null, null], fed: [null] });
	});

	test("reads `->?` and `->0` only from a place to a transition", () => {
		const source = [
			"[start] -> (p) ->? [check] -> (q) ->0 [once] -> (seen)",
			"(ticket) -> [check]",
			"(ticket) -> [once]",
			"marking initial (ticket) <- 2 * ()",
			"",
		].join("\n");
		expect(printNet(parseNet(source).document)).toBe(source);
		const { net, initial, incidence } = lowered(source);
		const enabled = (marking: Marking): readonly string[] =>
			enabledElements(net, marking).map(({ transition }) => transition);
		expect(enabled(initial)).toStrictEqual(["start", "once"]);
		const started = fireNamed(net, "start", {}, initial);
		expect(enabled(started)).toStrictEqual(["start", "check", "once"]);
		const checked = fireNamed(net, "check", {}, started);
		expect(checked).toStrictEqual({ p: [null], q: [null], ticket: [null] });
		expect(enabled(checked)).toStrictEqual(["start", "check"]);
		expect(incidence.get(transitionId("check"))).toStrictEqual(
			new Map([
				[placeId("ticket"), -1],
				[placeId("q"), 1],
			]),
		);
		expect(incidence.get(transitionId("once"))).toStrictEqual(
			new Map([
				[placeId("ticket"), -1],
				[placeId("seen"), 1],
			]),
		);

		const wrong = "[t] ->? (p)\n[t] -x->0 (p)\n(p) ->0 (q)\n[t] ->? [u]\n[t] -> (p) -> [u]";
		expect(errors(wrong)).toStrictEqual(
			[1, 2, 3, 4].map(
				(line) =>
					`f.pnet:${String(line)}:5: error[PT219]: a read or inhibitor arc goes from a place to a transition`,
			),
		);
	});

	test("each read or inhibitor arrow is one lexeme", () => {
		const source = "(p) -> ? [t]\n(p) -> 0 [t]\n(p) ->?? [t]\n(p) ->00 [t]";
		expect(parseNet(source).diagnostics.map(({ code, span }) => [code, span.column])).toStrictEqual([
			["PT102", 8],
			["PT103", 8],
			["PT102", 8],
			["PT103", 8],
		]);
	});

	test("an inhibitor term with a count or an unbound variable is an error", () => {
		const source = [
			"colour C = 1",
			"place (p): C",
			"(p) -x->? [t]",
			"(p) -x, 2 * x, 1 * 1->0 [t]",
			"(p) -y->0 [t]",
			"(q) -x->0 [t]",
			"(p) -`1`->? [t]",
			"(p) -2->? [t]",
			"(p) -2->0 [t]",
			"(q) -x-> [t]",
			"(p) ->0 [t]",
		].join("\n");
		expect(printNet(parseNet(source).document)).toBe(`${source}\n`);
		expect(errors(source)).toStrictEqual([
			"f.pnet:4:9: error[PT220]: an inhibitor arc tests whether a token is there, so a count has no meaning",
			"f.pnet:4:16: error[PT220]: an inhibitor arc tests whether a token is there, so a count has no meaning",
			"f.pnet:5:6: error[PT205]: variable y is on no input or read arc of t, so no binding gives it a value",
			"f.pnet:6:6: error[PT206]: variable x holds C, but place q holds UNIT",
			"f.pnet:7:6: error[PT213]: a read arc tests tokens or binds variables; use CEL only in a guard or on an output or inhibitor arc",
			"f.pnet:8:6: error[PT207]: token 2 is not in C, the colour set of place p",
			"f.pnet:9:6: error[PT207]: token 2 is not in C, the colour set of place p",
			"f.pnet:10:6: error[PT204]: variable x takes C elsewhere, but place q holds UNIT",
			"f.pnet:11:5: error[PT207]: token () (a bare arc carries one) is not in C, the colour set of place p",
		]);
	});

	test("lowering rejects a counted inhibitor even in a document without a count span", () => {
		const [chain] = parseNet("(p) ->0 [t] -> (q)").document.statements;
		if (chain?.kind !== "chain") {
			throw new Error("expected a chain");
		}
		const term: Term = { count: 2, value: { kind: "token", token: null }, span: chain.span };
		const arcs = chain.arcs.map((arc) => (arc.mode === "inhibit" ? { ...arc, inscription: [term] } : arc));
		const document = { statements: [{ ...chain, arcs }] };
		expect(printNet(document)).toBe("(p) -2 * ()->0 [t] -> (q)\n");
		const result = lowerNet(document);
		expect(result.ok ? [] : result.error.map(({ code }) => code)).toStrictEqual(["PT220"]);
	});

	test("a read binds the variables of an inhibitor and a guard protects its expression", () => {
		const source = [
			"colour N = 0 | 1 | 2 | 3",
			"place (p): N",
			"place (q): N",
			"(q) -x, `x + 1`->0 [t]",
			"(p) -2 * x, 0->? [t] -x-> (q)",
			"guard [t] `x < 3`",
			"marking initial (p) <- 0, 2 * 1, 2 * 2, 2 * 3",
			"marking initial (q) <- 3",
			"(ticket) -> [t]",
			"marking initial (ticket) <- 2 * ()",
		].join("\n");
		const { net, initial } = lowered(source);
		const [t] = net.transitions;
		expect(t?.reads?.map((arc) => arc.variables ?? arc.expression({}))).toStrictEqual([["x", "x"], [0]]);
		expect(t?.inhibitors?.map((arc) => arc.expression({ x: 1 }))).toStrictEqual([[1, 2]]);
		expect(enabledElements(net, initial).map(({ binding }) => binding)).toStrictEqual([{ x: 1 }]);
		const fired = fireNamed(net, "t", { x: 1 }, initial);
		expect(fired).toStrictEqual({ p: [0, 1, 1, 2, 2, 3, 3], q: [3, 1], ticket: [null] });
		expect(enabledElements(net, fired)).toStrictEqual([]);
		expect(errors(source.replace("x < 3", "true"))).toStrictEqual([
			"f.pnet:4:9: error[PT211]: the expression gives 4 for x = 3; it is not in N, the colour set of place q",
		]);
	});

	test("an arc with variables and tokens takes both, and an output repeats a variable as often as its count", () => {
		const { net, initial } = lowered(
			'colour C = "a" | "b"\nplace (p): C\nplace (q): C\n(p) -x, "b"-> [t] -2 * x, "a"-> (q)\nmarking initial (p) <- "a", "b"\n',
		);
		const [t] = net.transitions;
		expect(t?.inputs.map((arc) => arc.variables ?? arc.expression({}))).toStrictEqual([["x"], ["b"]]);
		expect(enabledElements(net, initial).map(({ binding }) => binding)).toStrictEqual([{ x: "a" }]);
		expect(fireNamed(net, "t", { x: "a" }, initial)).toStrictEqual({ q: ["a", "a", "a"] });
	});

	test("reports each line that does not parse once, at the first lexeme it did not expect, and reads the others", () => {
		const source = [
			"net",
			'colour C = "a" |',
			"(p) -x-> [t",
			'(p) -"open-> [t]',
			"(p) ~> [t] ~",
			"marking (p) <- ()",
			"place (p) Process",
			"invariant (p) = 1",
			'invariant "i" (p) = 1.5',
			"(p) -0 * x-> [t]",
			"(p)",
			"final (p) (q)",
			'colour D = "\\q"',
			"(p) -x-> [t]",
		].join("\n");
		const { document, diagnostics } = parseNet(source);
		expect(diagnostics.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic))).toStrictEqual([
			"f.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
			"f.pnet:2:17: error[PT103]: expected a token: a JSON string, number, true, false, null, (), an object or an array, found the end of the line",
			"f.pnet:3:12: error[PT103]: expected `]`, found the end of the line",
			"f.pnet:4:6: error[PT101]: a string has no closing quote on its line",
			'f.pnet:5:5: error[PT102]: the character "~" has no meaning here',
			"f.pnet:6:9: error[PT103]: expected `initial`, found `(`",
			"f.pnet:7:11: error[PT103]: expected `:` and the colour set of the place, found `Process`",
			"f.pnet:8:11: error[PT103]: expected the name of the invariant, a string, found `(`",
			"f.pnet:9:21: error[PT103]: expected an integer constant, found `1.5`",
			"f.pnet:10:6: error[PT103]: expected a count from 1 to 10000, found `0`",
			"f.pnet:11:4: error[PT103]: expected an arc: `->` or `-` inscription `->`, found the end of the line",
			"f.pnet:12:11: error[PT103]: expected the end of the line, found `(`",
			'f.pnet:13:12: error[PT103]: expected a JSON string: an escape or a control character is not valid, found `"\\q"`',
		]);
		expect(printNet(document)).toBe("(p) -x-> [t]\n");
	});

	test("reports each error of the net at the text it is about, in source order", () => {
		const source = [
			'colour C = "a"',
			'colour C = "b"',
			"place (p): C",
			"place (p): C",
			"place (q): Nope",
			"(p) -> [t] -y-> (r)",
			"(p) -x-> [u] -x-> (r)",
			"(q) -x-> [u]",
			"(p) -> (r)",
			"[t] -> [u]",
			'(r) -"z"-> [v]',
			"marking initial (p) <- a",
			"marking initial (s) <- ()",
			"final (r)",
			"final (zz)",
			'invariant "i" (p) = 1',
			'invariant "i" (q) - (p) = 1',
			"net n",
			'invariant "big" 9007199254740991 (p) + 9007199254740991 (p) - 9007199254740991 (q) - 2 (q) = 0',
			"net m",
		].join("\n");
		expect(errors(source)).toStrictEqual([
			"f.pnet:2:8: error[PT201]: colour set C is declared twice",
			"f.pnet:4:8: error[PT201]: place p is declared twice",
			"f.pnet:5:12: error[PT202]: colour set Nope is not declared",
			"f.pnet:6:5: error[PT207]: token () (a bare arc carries one) is not in C, the colour set of place p",
			"f.pnet:6:13: error[PT205]: variable y is on no input or read arc of t, so no binding gives it a value",
			"f.pnet:7:15: error[PT206]: variable x holds C, but place r holds UNIT",
			"f.pnet:9:5: error[PT203]: an arc must join a place and a transition, not two places",
			"f.pnet:10:5: error[PT203]: an arc must join a place and a transition, not two transitions",
			'f.pnet:11:6: error[PT207]: token "z" is not in UNIT, the colour set of place r',
			'f.pnet:12:24: error[PT209]: a is a name, but a marking holds tokens; write a string as "a"',
			"f.pnet:13:18: error[PT208]: place s is not in the net",
			"f.pnet:15:1: error[PT201]: the file has a second final line",
			"f.pnet:15:8: error[PT208]: place zz is not in the net",
			'f.pnet:17:1: error[PT201]: invariant "i" is declared twice',
			"f.pnet:19:58: error[PT214]: the weights of place p add up to a number beyond ±9007199254740991; write smaller weights",
			"f.pnet:19:89: error[PT214]: the weights of place q add up to a number beyond ±9007199254740991; write smaller weights",
			"f.pnet:20:5: error[PT201]: the file has a second net line",
		]);
	});

	test("refuses a count above 10000, a number JSON cannot hold, a comma between colour values and a new UNIT", () => {
		const { diagnostics } = parseNet(
			'marking initial (p) <- 10001 * ()\nmarking initial (p) <- 10000 * ()\ncolour C = 1e999\ncolour D = -1e999\ncolour E = "a", "b"\n',
		);
		expect(diagnostics.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic))).toStrictEqual([
			"f.pnet:1:24: error[PT103]: expected a count from 1 to 10000, found `10001`",
			"f.pnet:3:12: error[PT103]: expected a finite number, found `1e999`",
			"f.pnet:4:13: error[PT103]: expected a finite number, found `1e999`",
			"f.pnet:5:15: error[PT103]: expected `|` between the values of a colour set, found `,`",
		]);
		expect(errors('colour UNIT = "x"\n(p) -> [t]\n')).toStrictEqual([
			"f.pnet:1:8: error[PT201]: colour set UNIT is built in",
		]);
	});

	test("a line separator, a tab and an emoji are lexemes or errors, never the end of the file; a byte order mark is a space", () => {
		const { document, diagnostics } = parseNet("\uFEFF(p) -> [t]\n(p)\u2028 -> [u]\n\t(q) -> [v] 🙂\n(r) -> [w]\n");
		expect(diagnostics.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic))).toStrictEqual([
			'f.pnet:2:4: error[PT102]: the character "\u2028" has no meaning here',
			'f.pnet:3:13: error[PT102]: the character "🙂" has no meaning here',
		]);
		expect(printNet(document)).toBe("(p) -> [t]\n(r) -> [w]\n");
	});

	test("a place with an unknown colour set gives one error, at its place line, and no error at its arcs", () => {
		expect(
			errors(
				'colour C = "a"\nplace (q): Nope\nplace (p): C\n(q) -x-> [t] -x-> (q)\n(q) -"b"-> [t]\n(q) -y-> [u]\n(p) -y-> [u]\n',
			),
		).toStrictEqual(["f.pnet:2:12: error[PT202]: colour set Nope is not declared"]);
	});

	test("a variable on input arcs of two colour sets, and a marking token outside its colour set, are errors", () => {
		expect(
			errors(
				'colour C = "a"\ncolour D = "b"\nplace (p): C\nplace (q): D\n(p) -x-> [t]\n(q) -x-> [t]\nmarking initial (p) <- "b"\n',
			),
		).toStrictEqual([
			"f.pnet:6:6: error[PT204]: variable x takes C elsewhere, but place q holds D",
			'f.pnet:7:24: error[PT207]: token "b" is not in C, the colour set of place p',
		]);
	});

	test("names in each message what the parse expected, for each kind of line", () => {
		const source = [
			"foo",
			'colour = "a"',
			'colour C "a"',
			"place (p): 1",
			'marking initial (p) "a"',
			'invariant "i" (p) (q) = 1',
			'invariant "i" 1.5 (p) = 1',
			"[1]",
			"(p) -x [t]",
			"place p: C",
			"(1) -> [t]",
			"(p -> [t]",
			"marking initial (p) <- (",
			"colour O = {id 1}",
			"colour A = [1 2]",
			"marking initial (p) <- 2 ()",
			'(p) -2 "a"-> [t]',
			'marking initial (p) <- "a" "b"',
			"marking initial (p) <- {a: 1}",
			'marking initial (p) <- {"a" 1}',
			'marking initial (p) <- {"a": 1, "b": 2, "a": 3}',
			'marking initial (p) <- {"a": 1',
			"colour R = { a: A, b: B, a: C }",
			"colour R = { a: A",
			"colour R = { a: 1 }",
			`marking initial (p) <- ${"[".repeat(33)}`,
			"marking initial (p) <- 2 [1]",
			'marking initial (p) <- 2 {"a": 1}',
			"colour R = { a: A, 1: B }",
		].join("\n");
		expect(parseNet(source).diagnostics.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic))).toStrictEqual([
			"f.pnet:1:1: error[PT103]: expected a statement (net, colour, place, marking, final, invariant, guard, handler, variant, use or fuse), a place (name) or a transition [name], found `foo`",
			"f.pnet:2:8: error[PT103]: expected the name of the colour set, found `=`",
			'f.pnet:3:10: error[PT103]: expected `=` and the tokens of the colour set, found `"a"`',
			"f.pnet:4:12: error[PT103]: expected the name of a colour set, found `1`",
			'f.pnet:5:21: error[PT103]: expected `<-` and the tokens of the place, found `"a"`',
			"f.pnet:6:19: error[PT103]: expected `+`, `-` or `=` and the constant, found `(`",
			"f.pnet:7:15: error[PT103]: expected an integer weight, found `1.5`",
			"f.pnet:8:2: error[PT103]: expected the name of the transition, found `1`",
			"f.pnet:9:8: error[PT103]: expected `,` or `->`, found `[`",
			"f.pnet:10:7: error[PT103]: expected a place: `(` name `)`, found `p`",
			"f.pnet:11:2: error[PT103]: expected the name of a place, found `1`",
			"f.pnet:12:4: error[PT103]: expected `)`, found `->`",
			"f.pnet:13:25: error[PT103]: expected `)` of the unit token `()`, found the end of the line",
			"f.pnet:14:16: error[PT103]: expected `:` and the colour set of the field, found `1`",
			"f.pnet:15:15: error[PT103]: expected `,` or the `]` that closes the array, found `2`",
			"f.pnet:16:26: error[PT103]: expected `*` between a count and its token, as in `2 * ()`, or `,` between two terms, found `(`",
			'f.pnet:17:8: error[PT103]: expected `*` between a count and its token, as in `2 * ()`, or `,` between two terms, found `"a"`',
			'f.pnet:18:28: error[PT103]: expected the end of the line, found `"b"`',
			"f.pnet:19:25: error[PT103]: expected a key of the object: a JSON string, found `a`",
			"f.pnet:20:29: error[PT103]: expected `:` and the value of the key, found `1`",
			'f.pnet:21:41: error[PT104]: the object has the key "a" twice',
			"f.pnet:22:31: error[PT103]: expected `,` or the `}` that closes the object, found the end of the line",
			"f.pnet:23:26: error[PT104]: the record has the field a twice",
			"f.pnet:24:18: error[PT103]: expected `,` or the `}` that closes the record, found the end of the line",
			'f.pnet:25:17: error[PT103]: expected the name of a colour set declared above, such as `Id`; an object token quotes its keys, as in `{"id": 1}`, found `1`',
			"f.pnet:26:56: error[PT103]: expected a token that nests objects and arrays at most 32 deep, found `[`",
			"f.pnet:27:26: error[PT103]: expected `*` between a count and its token, as in `2 * ()`, or `,` between two terms, or the `->` that ends an arc, found `[`",
			"f.pnet:28:26: error[PT103]: expected `*` between a count and its token, as in `2 * ()`, or `,` between two terms, found `{`",
			"f.pnet:29:20: error[PT103]: expected the name of a field, found `1`",
		]);
	});

	test("an open string is one error whose span runs to the end of its line", () => {
		const { diagnostics } = parseNet('(p) -"open ~ -> [t]\n(q) -> [u]\n');
		expect(diagnostics.map(({ code, span }) => ({ code, span }))).toStrictEqual([
			{ code: "PT101", span: { start: 5, end: 19, line: 1, column: 6 } },
		]);
	});

	test("prints a title, a weight other than 1, and a sum of places as the text they came from", () => {
		const source = 'net n "The title"\ninvariant "i" (p) + 2 (q) - (r) - 3 (s) = -1\n';
		expect(printNet(parseNet(source).document)).toBe(source);
	});

	test("an input arc of variables only or of tokens only is one arc; an output given a binding without its variable throws", () => {
		const { net } = lowered('colour C = "a"\nplace (p): C\n(p) -x-> [t] -x-> (p)\n(p) -"a"-> [u]\n(r) -> [v]\n');
		expect(
			net.transitions.map(({ inputs }) => inputs.map((arc) => arc.variables ?? arc.expression({}))),
		).toStrictEqual([[["x"]], [["a"]], [[null]]]);
		const first = net.transitions[0];
		expect(() =>
			first === undefined || isHandlerTransition(first) ? undefined : first.outputs[0]?.expression({}),
		).toThrow("variable x has no value, though lowering checked that an input or read arc binds it");
	});

	test("returns only the syntax errors when a line does not parse, so the rest gives no false errors", () => {
		expect(errors("place (p) C\n(p) -> [t]\nmarking initial (q) <- ()\n")).toStrictEqual([
			"f.pnet:1:11: error[PT103]: expected `:` and the colour set of the place, found `C`",
		]);
	});

	test("a net without a net line is named net and points at the start of the file", () => {
		const parsed = parseNet("(p) -> [t]\n");
		const result = lowerNet(parsed.document);
		expect(result.ok).toBe(true);
		const { name, sources, finals } = lowered("(p) -> [t]\n");
		expect(name).toBe("net");
		expect(sources.net).toStrictEqual({ start: 0, end: 0, line: 1, column: 1 });
		expect(finals).toBeUndefined();
	});

	test("formats a diagnostic as a compiler line with its details indented below it", () => {
		const diagnostic: Diagnostic = {
			code: "PA302",
			severity: "warning",
			message: "a message",
			span: { start: 4, end: 9, line: 2, column: 3 },
			details: ["one", "two"],
		};
		expect(formatDiagnostic("dir/f.pnet", diagnostic)).toBe(
			"dir/f.pnet:2:3: warning[PA302]: a message\n  one\n  two",
		);
	});
});

const nowhere: Span = { start: 0, end: 0, line: 1, column: 1 };
const nameArbitrary = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,5}$/).map((text) => ({ text, span: nowhere }));
const variableArbitrary = fc
	.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,5}$/)
	.filter((text) => !["true", "false", "null"].includes(text));
const textArbitrary = fc.string({ unit: "binary" });
const scalarArbitrary: fc.Arbitrary<Token> = fc.oneof(
	textArbitrary,
	fc.integer({ min: -1000, max: 1000 }),
	fc.constantFrom(Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, 1e21, 1.5e-7),
	fc.double({ noNaN: true, noDefaultInfinity: true }).map((value) => value + 0),
	fc.boolean(),
	fc.constant(null),
);
/** Scalars, and objects and arrays that nest them, with any keys. */
const tokenArbitrary: fc.Arbitrary<Token> = fc.letrec<{ token: Token }>((tie) => ({
	token: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		scalarArbitrary,
		fc.array(tie("token"), { maxLength: 3 }),
		fc.dictionary(textArbitrary, tie("token"), { maxKeys: 3, noNullPrototype: true }),
	),
})).token;
/** Any text without a backtick or a line end: the text of an expression need not be valid CEL to round-trip. */
const expressionArbitrary = fc
	.string({ unit: "binary" })
	.filter((source) => !/[`\n]/.test(source))
	.map((source) => ({ source, span: nowhere }));
const termArbitrary: fc.Arbitrary<Term> = fc.record({
	count: fc.oneof(fc.integer({ min: 1, max: 4 }), fc.constant(10_000)),
	value: fc.oneof(
		variableArbitrary.map((name) => ({ kind: "variable" as const, name })),
		tokenArbitrary.map((token) => ({ kind: "token" as const, token })),
		expressionArbitrary.map((expression) => ({ kind: "expression" as const, expression })),
	),
	span: fc.constant(nowhere),
});
const termsArbitrary = fc.array(termArbitrary, { minLength: 1, maxLength: 3 });
const arcArbitrary: fc.Arbitrary<ChainArc> = fc.record({
	mode: fc.constantFrom("ordinary", "read", "inhibit"),
	inscription: fc.oneof(fc.constant([]), termsArbitrary),
	span: fc.constant(nowhere),
});
const placeNames = fc.array(nameArbitrary, { minLength: 1, maxLength: 3 });

const statementArbitrary: fc.Arbitrary<Statement> = fc.oneof(
	fc.record({
		kind: fc.constant("net"),
		name: nameArbitrary,
		title: fc.option(textArbitrary, { nil: undefined }),
		span: fc.constant(nowhere),
	}),
	fc.record({
		kind: fc.constant("colour"),
		name: nameArbitrary,
		values: fc.array(
			tokenArbitrary.map((token) => ({ token, span: nowhere })),
			{ minLength: 1, maxLength: 3 },
		),
		span: fc.constant(nowhere),
	}),
	fc.record({
		kind: fc.constant("record"),
		name: nameArbitrary,
		fields: fc.uniqueArray(fc.record({ name: nameArbitrary, colour: nameArbitrary }), {
			minLength: 1,
			maxLength: 3,
			selector: (field) => field.name.text,
		}),
		span: fc.constant(nowhere),
	}),
	fc.record({ kind: fc.constant("place"), place: nameArbitrary, colour: nameArbitrary, span: fc.constant(nowhere) }),
	fc.integer({ min: 1, max: 4 }).chain((arcCount) =>
		fc.record({
			kind: fc.constant("chain"),
			nodes: fc.array(fc.record({ kind: fc.constantFrom("place", "transition"), name: nameArbitrary }), {
				minLength: arcCount + 1,
				maxLength: arcCount + 1,
			}),
			arcs: fc.array(arcArbitrary, {
				minLength: arcCount,
				maxLength: arcCount,
			}),
			span: fc.constant(nowhere),
		}),
	),
	fc.record({
		kind: fc.constant("marking"),
		place: nameArbitrary,
		tokens: termsArbitrary,
		span: fc.constant(nowhere),
	}),
	fc.record({
		kind: fc.constant("final"),
		alternatives: fc.array(placeNames, { minLength: 1, maxLength: 3 }),
		span: fc.constant(nowhere),
	}),
	fc.record({
		kind: fc.constant("guard"),
		transition: nameArbitrary,
		expression: expressionArbitrary,
		span: fc.constant(nowhere),
	}),
	fc.record({
		kind: fc.constant("invariant"),
		name: textArbitrary,
		sum: fc.array(
			fc.record({
				kind: fc.constantFrom("place" as const, "handler" as const),
				weight: fc.oneof(
					fc.integer({ min: -5, max: 5 }),
					fc.constantFrom(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER),
				),
				name: nameArbitrary,
			}),
			{
				minLength: 1,
				maxLength: 3,
			},
		),
		constant: fc.oneof(fc.integer({ min: -9, max: 9 }), fc.constant(-Number.MAX_SAFE_INTEGER)),
		span: fc.constant(nowhere),
	}),
	fc.record({ kind: fc.constant("handler"), transition: nameArbitrary, span: fc.constant(nowhere) }),
	fc.record({
		kind: fc.constant("variant"),
		name: nameArbitrary,
		param: fc.option(fc.record({ name: nameArbitrary, colour: nameArbitrary }), { nil: undefined }),
		outputs: fc.array(
			fc.record({
				arc: arcArbitrary,
				place: nameArbitrary,
			}),
			{ minLength: 0, maxLength: 3 },
		),
		span: fc.constant(nowhere),
	}),
	fc.record({ kind: fc.constant("use"), alias: nameArbitrary, file: textArbitrary, span: fc.constant(nowhere) }),
	fc.record({
		kind: fc.constant("fuse"),
		left: fc.tuple(nameArbitrary, nameArbitrary).map(([a, b]) => ({ text: `${a.text}.${b.text}`, span: nowhere })),
		right: fc.tuple(nameArbitrary, nameArbitrary).map(([a, b]) => ({ text: `${a.text}.${b.text}`, span: nowhere })),
		span: fc.constant(nowhere),
	}),
);

const colouredPlaces = ["p0", "p1", "p2"];
const unitPlaces = ["u0", "u1"];

/** One arc to or from a place of colour C: the variable x, a literal token, or both, with counts. */
function colouredArc(withX: boolean): fc.Arbitrary<string> {
	return fc
		.tuple(
			fc.constantFrom(...colouredPlaces),
			fc.integer({ min: 1, max: 2 }),
			fc.constantFrom('"a"', '"b"'),
			fc.boolean(),
		)
		.map(([place, count, token, both]) => {
			const terms = [
				...(withX ? [`${count === 1 ? "" : `${String(count)} * `}x`] : []),
				...(both || !withX ? [token] : []),
			];
			return `${place}|${terms.join(", ")}`;
		});
}

/** One transition: an input or read arc binds x if any output or inhibitor needs it. */
const transitionArbitrary = fc
	.tuple(
		fc.boolean(),
		fc.array(colouredArc(false), { maxLength: 1 }),
		fc.array(fc.boolean().chain(colouredArc), { maxLength: 2 }),
		fc.array(
			fc.tuple(
				fc.constantFrom(...unitPlaces),
				fc.integer({ min: 1, max: 2 }),
				fc.constantFrom("input", "output", "read", "inhibit"),
			),
			{
				maxLength: 2,
			},
		),
		fc.constantFrom("->", "->?"),
		fc.subarray(colouredPlaces, { maxLength: 1 }),
	)
	.map(([withX, inputs, outputs, units, arrow, tested]) => ({
		inputs: [...(withX ? ["p0|x"] : []), ...inputs],
		arrow,
		inhibitors: tested.map((place) => `(${place}) -${withX ? "x" : '"b"'}->0`),
		outputs: withX ? outputs : outputs.filter((arc) => !arc.includes("x")),
		units,
	}));

/** A file with a colour set, three places of it, two places of UNIT, transitions and an initial marking. */
const validNetArbitrary: fc.Arbitrary<string> = fc
	.tuple(
		fc.array(transitionArbitrary, { minLength: 1, maxLength: 4 }),
		fc.array(fc.constantFrom(...colouredPlaces), { maxLength: 4 }),
	)
	.map(([transitions, marked]) => {
		const head = ['colour C = "a" | "b"', ...colouredPlaces.map((place) => `place (${place}): C`)];
		const arcs = transitions.flatMap(({ inputs, outputs, units, arrow, inhibitors }, index) => {
			const name = `[t${String(index)}]`;
			const coloured = (arc: string): readonly string[] => arc.split("|");
			return [
				`(u0) -> ${name} -> (u0)`,
				...inputs.map((arc) => `(${coloured(arc)[0] ?? ""}) -${coloured(arc)[1] ?? ""}${arrow} ${name}`),
				...inhibitors.map((test) => `${test} ${name}`),
				...outputs.map((arc) => `${name} -${coloured(arc)[1] ?? ""}-> (${coloured(arc)[0] ?? ""})`),
				...units.map(([place, count, mode]) => {
					const inscription = `-${String(count)} * ()->`;
					switch (mode) {
						case "input":
							return `(${place}) ${inscription} ${name}`;
						case "read":
							return `(${place}) ${inscription}? ${name}`;
						case "inhibit":
							return `(${place}) ->0 ${name}`;
						case "output":
							return `${name} ${inscription} (${place})`;
					}
				}),
			];
		});
		const marking = marked.map(
			(place, index) => `marking initial (${place}) <- ${index % 2 === 0 ? '"a"' : '2 * "b"'}`,
		);
		return [
			...head,
			...arcs,
			"(u1) -> [never]",
			"[supply] -> (u0)",
			"marking initial (u0) <- 3 * ()",
			...marking,
		].join("\n");
	});

/** The value without its spans, which printing does not keep. */
function withoutSpans(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(withoutSpans);
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => key !== "span" && key !== "countSpan")
				.map(([key, inner]) => [key, withoutSpans(inner)]),
		);
	}
	return value;
}

/** The line and column of an offset, counted from the source itself. */
function position(source: string, offset: number): { readonly line: number; readonly column: number } {
	const before = source.slice(0, offset).split("\n");
	return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
}

const counter = `colour N = 0 | 1 | 2 | 3
place (count): N
place (done): N
(count) -n-> [inc] -\`n + 1\`-> (count)
guard [inc] \`n < 3\`
(count) -n-> [stop] -n, \`n - 3\`-> (done)
guard [stop] \`n == 3\`
marking initial (count) <- 0
`;

const orders = [
	"colour Id = 1 | 2",
	"colour Amount = 50 | 500",
	"colour Order = { id: Id, amount: Amount }",
	"place (p): Order",
].join("\n");

describe("records", () => {
	test("a record colour set holds the objects with exactly its fields, each value in the set of its field", () => {
		const source = [
			orders,
			"colour Line = { order: Order, ok: Flag }",
			"colour Flag = true",
			"colour Item = { order: Order, ok: UNIT }",
			"place (q): Item",
			'marking initial (p) <- {"id": 1, "amount": 50}, {"amount": 500, "id": 2}',
			'marking initial (p) <- {"id": 1, "amount": 70}',
			'marking initial (p) <- {"id": 1}',
			'marking initial (p) <- {"id": 1, "amount": 50, "note": "x"}',
			"marking initial (p) <- [1, 50], (), 5",
			'marking initial (q) <- {"order": {"id": 3, "amount": 50}, "ok": ()}',
			"place (l): Line",
			'marking initial (l) <- {"order": 1, "ok": 2}',
		].join("\n");
		expect(errors(source)).toStrictEqual([
			"f.pnet:5:35: error[PT202]: colour set Flag is not declared before record Line",
			'f.pnet:10:24: error[PT207]: token {"id": 1, "amount": 70} is not in Order, the colour set of place p: field amount holds 70, which is not in Amount',
			'f.pnet:11:24: error[PT207]: token {"id": 1} is not in Order, the colour set of place p: field amount is missing',
			'f.pnet:12:24: error[PT207]: token {"id": 1, "amount": 50, "note": "x"} is not in Order, the colour set of place p: Order has no field "note"',
			"f.pnet:13:24: error[PT207]: token [1, 50] is not in Order, the colour set of place p: Order holds objects with the fields id, amount",
			"f.pnet:13:33: error[PT207]: token () (a bare arc carries one) is not in Order, the colour set of place p: Order holds objects with the fields id, amount",
			"f.pnet:13:37: error[PT207]: token 5 is not in Order, the colour set of place p: Order holds objects with the fields id, amount",
			'f.pnet:14:24: error[PT207]: token {"order": {"id": 3, "amount": 50}, "ok": null} is not in Item, the colour set of place q: field order holds {"id": 3, "amount": 50}, which is not in Order: field id holds 3, which is not in Id',
		]);
		const { initial, whyNotIn, net } = lowered(`${orders}\nmarking initial (p) <- {"amount": 50, "id": 1}\n`);
		expect(initial).toStrictEqual({ p: [{ amount: 50, id: 1 }] });
		const order = net.places[0]?.colourSet;
		expect(order === undefined ? "" : whyNotIn(order, { id: 2 })).toBe("field amount is missing");
		expect(order === undefined ? "" : whyNotIn(order, { id: 2, amount: 50 })).toBeUndefined();
	});

	test("a record names only colour sets of lines above it, has at most 10,000 values, and a name of its own", () => {
		const many = Array.from({ length: 101 }, (_, index) => String(index)).join(" | ");
		const source = [
			`colour Big = ${many}`,
			`colour Hundred = ${many.replace(" | 100", "")}`,
			"colour Max = { a: Hundred, b: Hundred }",
			"place (m): Max",
			'marking initial (m) <- {"a": 0, "b": 99}, {"a": 0, "b": 100}',
			"colour Huge = { a: Big, b: Big }",
			"colour Fine = { a: Big, b: UNIT }",
			"colour Fine = { a: Nowhere }",
			"place (p): Huge",
			"(p) -h-> [t] -h-> (p)",
			"guard [t] `h.a > 0`",
		].join("\n");
		expect(errors(source)).toStrictEqual([
			'f.pnet:5:43: error[PT207]: token {"a": 0, "b": 100} is not in Max, the colour set of place m: field b holds 100, which is not in Hundred',
			"f.pnet:6:8: error[PT215]: colour set Huge has 10201 values, more than the 10000 that lowering can check; use smaller field sets",
			"f.pnet:8:8: error[PT201]: colour set Fine is declared twice",
			"f.pnet:8:20: error[PT202]: colour set Nowhere is not declared before record Fine",
		]);
	});

	test("a guard reads a field, and an output expression builds a record, checked for each binding", () => {
		const source = [
			orders,
			"place (big): Order",
			'(p) -o-> [raise] -`{"id": o.id, "amount": 500}`-> (big)',
			"guard [raise] `o.amount < 100`",
			'marking initial (p) <- {"id": 2, "amount": 50}',
		].join("\n");
		const { net, initial } = lowered(source);
		expect(enabledElements(net, initial).map(({ binding }) => binding)).toStrictEqual([{ o: { id: 2, amount: 50 } }]);
		expect(fireNamed(net, "raise", { o: { id: 2, amount: 50 } }, initial)).toStrictEqual({
			big: [{ id: 2, amount: 500 }],
		});
		const wrong = source.replace("`o.amount < 100`", "`true`").replace("500}`", "o.amount + 10}`");
		expect(errors(wrong)).toStrictEqual([
			'f.pnet:6:19: error[PT211]: the expression gives {"id": 1, "amount": 60} for o = {"id": 1, "amount": 50}; it is not in Order, the colour set of place big: field amount holds 60, which is not in Amount',
		]);
	});
});

const fieldPool: readonly Token[] = [0, 1, 2, "a", "b", true];

/** One to three fields, each with a nonempty set of values of the pool. */
const fieldsArbitrary = fc.array(fc.subarray([...fieldPool], { minLength: 1 }), { minLength: 1, maxLength: 3 });

/** A candidate token: each field holds a value of the pool, one outside it, or is missing; maybe an extra key. */
function candidateArbitrary(fieldCount: number): fc.Arbitrary<readonly (readonly [string, Token])[]> {
	return fc
		.tuple(
			fc.array(fc.option(fc.constantFrom(...fieldPool, "out"), { nil: undefined }), {
				minLength: fieldCount,
				maxLength: fieldCount,
			}),
			fc.boolean(),
		)
		.chain(([values, extra]) =>
			fc.shuffledSubarray(
				[
					...values.flatMap((value, index) =>
						value === undefined ? [] : [[`f${String(index)}`, value] as const],
					),
					...(extra ? [["extra", 0] as const] : []),
				],
				{ minLength: values.filter((value) => value !== undefined).length + (extra ? 1 : 0) },
			),
		);
}

function recordNet(fields: readonly (readonly Token[])[]): string {
	return [
		...fields.map((values, index) => `colour F${String(index)} = ${values.map(tokenText).join(" | ")}`),
		`colour R = { ${fields.map((_, index) => `f${String(index)}: F${String(index)}`).join(", ")} }`,
		"place (p): R",
	].join("\n");
}

describe("record properties", () => {
	test.prop([fieldsArbitrary.chain((fields) => fc.tuple(fc.constant(fields), candidateArbitrary(fields.length)))])(
		"a record colour set holds a token exactly when it has each field once, with a value of the field's set",
		([fields, entries]) => {
			const colourSet = lowered(recordNet(fields)).net.places[0]?.colourSet;
			const member =
				entries.length === fields.length &&
				entries.every(([key, value]) => fields[Number(key.slice(1))]?.includes(value) === true);
			expect(colourSet?.contains(Object.fromEntries(entries))).toBe(member);
			const marked = errors(
				`${recordNet(fields)}\nmarking initial (p) <- ${tokenText(Object.fromEntries(entries))}\n`,
			);
			expect(marked.map((line) => line.split(": error[")[1]?.slice(0, 5))).toStrictEqual(member ? [] : ["PT207"]);
		},
	);

	test.prop([
		fieldsArbitrary.chain((fields) =>
			fc.tuple(fc.constant(fields), fc.tuple(...fields.map((values) => fc.constantFrom(...values)))),
		),
	])(
		"lowering checks an expression for each value of a record colour set, which are the product of its fields",
		([fields, picked]) => {
			const member = Object.fromEntries(picked.map((value, index) => [`f${String(index)}`, value]));
			const net = `${recordNet(fields)}\n(p) -r-> [t] -\`r == ${tokenText(member)} ? "out" : r\`-> (p)\n`;
			const found = errors(net);
			expect(found).toHaveLength(1);
			expect(found[0]).toContain(`error[PT211]: the expression gives "out" for r = ${tokenText(member)};`);
			expect(errors(net.replace(' ? "out" : r', " ? r : r"))).toStrictEqual([]);
		},
	);

	test.prop([fc.constantFrom(1, 2), fc.constantFrom(50, 500), fc.boolean()])(
		"the order of the keys of a record token changes no guard, binding or firing",
		(id, amount, reversed) => {
			const written = reversed
				? `{"amount": ${String(amount)}, "id": ${String(id)}}`
				: `{"id": ${String(id)}, "amount": ${String(amount)}}`;
			const source = [
				orders,
				"place (big): Order",
				'(p) -o-> [raise] -`{"amount": 500, "id": o.id}`-> (big)',
				"guard [raise] `o.amount < 100`",
				`marking initial (p) <- ${written}`,
			].join("\n");
			const { net, initial } = lowered(source);
			const elements = enabledElements(net, initial);
			expect(elements.map(({ binding }) => tokenKey(binding.o ?? null))).toStrictEqual(
				amount < 100 ? [tokenKey({ id, amount })] : [],
			);
			for (const { binding } of elements) {
				expect(tokenKey(fireNamed(net, "raise", binding, initial))).toBe(tokenKey({ big: [{ id, amount: 500 }] }));
			}
		},
	);
});

describe("expressions", () => {
	test("a guard and an output expression in CEL lower to closures that the net fires", () => {
		const { net, initial } = lowered(counter);
		expect(enabledElements(net, initial).map(({ transition, binding }) => [transition, binding])).toStrictEqual([
			["inc", { n: 0 }],
		]);
		const three = fireNamed(net, "inc", { n: 2 }, { [placeId("count")]: [2] });
		expect(three).toStrictEqual({ count: [3] });
		expect(enabledElements(net, three).map(({ transition }) => transition)).toStrictEqual(["stop"]);
		expect(fireNamed(net, "stop", { n: 3 }, three)).toStrictEqual({ done: [3, 0] });
		expect(printNet(parseNet(counter).document)).toBe(counter);
	});

	test("an expression that fails, or gives a wrong value, for one binding is an error at the expression", () => {
		const source = [
			"colour N = 0 | 1 | 2 | 3",
			"place (count): N",
			"(count) -n-> [inc] -`n + 1`-> (count)",
			"guard [bad] `n`",
			"(count) -n-> [div] -`n / 0`-> (count)",
			"(count) -n-> [bad] -`n +`-> (count)",
			"(count) -n-> [other] -`m`-> (count)",
			"(count) -`n`-> [in] -> (unit)",
			"marking initial (count) <- `0`",
			"guard [nowhere] `true`",
			"guard [bad] `true`",
			'(count) -n-> [time] -`timestamp("2020-01-01T00:00:00Z")`-> (count)',
		].join("\n");
		expect(errors(source)).toStrictEqual([
			"f.pnet:3:21: error[PT211]: the expression gives 4 for n = 3; it is not in N, the colour set of place count",
			"f.pnet:4:13: error[PT211]: the expression gives 0 for n = 0; a guard gives true or false",
			"f.pnet:5:21: error[PT211]: the expression fails for n = 0: division by zero",
			"f.pnet:6:25: error[PT210]: the expression is not valid: Unexpected token: EOF",
			"f.pnet:7:24: error[PT210]: the expression is not valid: Unknown variable: m",
			"f.pnet:8:10: error[PT213]: an input arc takes tokens or binds variables; use CEL only in a guard or on an output or inhibitor arc",
			"f.pnet:9:28: error[PT213]: a marking holds tokens; use CEL only in a guard or on an output or inhibitor arc",
			"f.pnet:10:8: error[PT208]: transition nowhere is not in the net",
			"f.pnet:11:1: error[PT201]: transition bad has a second guard",
			"f.pnet:12:23: error[PT210]: the expression is not valid: timestamp is not allowed in a net; use all, exists, exists_one, map, filter, has, size, contains, startsWith, endsWith, int, double, string, bool",
		]);
	});

	test("a variable with a name that CEL keeps for itself is an error at the expression, not a throw", () => {
		expect(errors("(p) -type-> [t] -> (p)\nguard [t] `true`\n")).toStrictEqual([
			"f.pnet:2:12: error[PT210]: the expression is not valid: the transition has a variable type, a name that CEL keeps for itself; rename the variable",
		]);
		expect(readNet("(p) -type-> [t] -> (p)\n").ok).toBe(true);
	});

	test("an expression with more bindings than lowering checks is an error; one outside the colour sets throws", () => {
		const values = Array.from({ length: 101 }, (_value, index) => String(index)).join(" | ");
		expect(errors(`colour B = ${values}\nplace (p): B\n(p) -a, b-> [t]\nguard [t] \`a < b\`\n`)).toStrictEqual([
			"f.pnet:4:11: error[PT212]: the expression reads 10201 bindings, more than the 10000 that lowering checks",
		]);
		expect(
			errors(
				`colour B = ${values}\nplace (p): B\n(p) -a, b->? [t] -> (out)\n(p) -\`a + b\`->0 [t]\n(ticket) -> [t]\n`,
			),
		).toStrictEqual([
			"f.pnet:4:6: error[PT212]: the expression reads 10201 bindings, more than the 10000 that lowering checks",
		]);
		const [inc] = lowered(counter).net.transitions;
		expect(() => inc?.guard({ n: "x" })).toThrow('the expression `n < 3` fails for n = "x": no such overload');
	});

	test("reads a guard line and an expression in backticks, and reports a missing backtick once", () => {
		const { diagnostics } = parseNet("guard t `x`\nguard [t] x\n(p) -`x + 1-> [t]\nguard [1] `x`\nguard [t x\n");
		expect(diagnostics.map((diagnostic) => formatDiagnostic("f.pnet", diagnostic))).toStrictEqual([
			"f.pnet:1:7: error[PT103]: expected `[` and the name of a transition, found `t`",
			"f.pnet:2:11: error[PT103]: expected a CEL expression in backticks, found `x`",
			"f.pnet:3:6: error[PT101]: an expression has no closing backtick on its line",
			"f.pnet:4:8: error[PT103]: expected the name of the transition, found `1`",
			"f.pnet:5:10: error[PT103]: expected `]`, found `x`",
		]);
		expect(diagnostics[2]?.span).toStrictEqual({ start: 29, end: 41, line: 3, column: 6 });
	});

	test("an error inside an expression points at its text; a message names each variable of the binding", () => {
		const result = readNet(
			"colour N = 0 | 1\nplace (p): N\n(p) -n-> [t] -`n + m`-> (p)\n(p) -a, b-> [u] -`a / b`-> (p)\n(r) -> [v] -`1 / 0`-> (r)\n",
		);
		expect(result.ok ? [] : result.error.map(({ message, span }) => ({ message, span }))).toStrictEqual([
			{
				message: "the expression is not valid: Unknown variable: m",
				span: { start: 49, end: 50, line: 3, column: 20 },
			},
			{
				message: "the expression fails for a = 0, b = 0: division by zero",
				span: { start: 75, end: 82, line: 4, column: 18 },
			},
			{ message: "the expression fails: division by zero", span: { start: 101, end: 108, line: 5, column: 13 } },
		]);
	});

	test("a variable of UNIT holds (); one of an unknown colour set gives no binding to check; 10000 bindings pass", () => {
		expect(errors("(p) -u-> [t] -`u == null ? 1 : 2`-> (p)\n")).toStrictEqual([
			"f.pnet:1:15: error[PT211]: the expression gives 1 for u = (); it is not in UNIT, the colour set of place p",
		]);
		expect(errors("place (q): Nope\n(q) -x-> [t] -`x + 1`-> (q)\n")).toStrictEqual([
			"f.pnet:1:12: error[PT202]: colour set Nope is not declared",
		]);
		const values = Array.from({ length: 100 }, (_value, index) => String(index)).join(" | ");
		expect(errors(`colour B = ${values}\nplace (p): B\n(p) -a, b-> [t]\nguard [t] \`a < b\`\n`)).toStrictEqual([]);
	});
});

/** CEL over the variable n of colour set N: numbers, n, and arithmetic. */
const celNumber = fc.letrec<{ term: string }>((tie) => ({
	term: fc.oneof(
		{ depthSize: "small" },
		fc.constantFrom("n", "0", "1", "2", "3"),
		fc
			.tuple(tie("term"), fc.constantFrom("+", "-", "*", "/", "%"), tie("term"))
			.map(([one, operator, other]) => `(${one} ${operator} ${other})`),
	),
})).term;
const celGuard = fc
	.tuple(celNumber, fc.constantFrom("<", "<=", "==", "!=", ">"), celNumber)
	.map(([one, operator, other]) => `${one} ${operator} ${other}`);

describe("properties", () => {
	test.prop([celGuard, celNumber])(
		"in a net that lowers, each guard gives true or false, and where it is true the output lands in its colour set",
		(guard, output) => {
			const result = readNet(
				`colour N = 0 | 1 | 2 | 3\nplace (p): N\n(p) -n-> [t] -\`${output}\`-> (p)\nguard [t] \`${guard}\`\n`,
			);
			const [first] = result.ok ? result.value.net.transitions : [];
			if (first === undefined || isHandlerTransition(first)) return;
			const [arc] = first.outputs;
			const values = [0, 1, 2, 3].filter((n) => first.guard({ n })).map((n) => arc?.expression({ n })[0]);
			expect(values.every((value) => [0, 1, 2, 3].includes(Number(value)))).toBe(true);
		},
	);

	test.prop([fc.array(statementArbitrary, { maxLength: 8 })])(
		"printing a document and parsing the text gives the same document",
		(statements) => {
			const document: NetDocument = { statements };
			const parsed = parseNet(printNet(document));
			expect(parsed.diagnostics).toStrictEqual([]);
			expect(withoutSpans(parsed.document)).toStrictEqual(withoutSpans(document));
		},
	);

	test.prop([fc.array(statementArbitrary, { maxLength: 8 })])(
		"each statement's span starts where its line starts and covers its text",
		(statements) => {
			const source = printNet({ statements });
			const parsed = parseNet(source).document.statements;
			const lines = source.split("\n");
			for (const [index, { span }] of parsed.entries()) {
				expect(source.slice(span.start, span.end)).toBe(lines[index]);
				expect(position(source, span.start)).toStrictEqual({ line: index + 1, column: 1 });
			}
		},
	);

	test.prop([
		fc.string({
			unit: fc.oneof(
				fc.constantFrom(...Array.from('()[]-><,*+=|:"\\ \n/abxnet0123colourplacefinalinvariantmarking')),
				fc.constantFrom("\u2028", "\t", "\r", "\uFEFF", "é", "🙂", "9999999", "1e999"),
				fc.constantFrom("->?", "->0", "`", "guard", "type", "for", " n ", " + ", " < ", "`n + 1`", "`n < 3`"),
				fc.constantFrom("handler", "variant", "use", "fuse", ".", ":"),
				fc.constantFrom("{", "}", '{"k": ', "{ k: C", "[".repeat(40), "colour R = {"),
			),
		}),
	])(
		"any text gives a document or errors, never a throw, and each error's line and column match its offset",
		(source) => {
			const { diagnostics } = parseNet(source);
			const result = readNet(source);
			const all = result.ok ? diagnostics : result.error;
			for (const { span } of all) {
				expect(span.end).toBeGreaterThanOrEqual(span.start);
				expect(span.end).toBeLessThanOrEqual(source.length);
				expect(position(source, span.start)).toStrictEqual({ line: span.line, column: span.column });
			}
		},
	);

	test.prop([validNetArbitrary])(
		"a valid file lowers to a well formed net of petri-net, with a marking of it, whose enabled elements all fire",
		(source) => {
			const { net, initial } = lowered(source);
			expect(netProblems(net)).toStrictEqual([]);
			expect(markingProblems(net, initial)).toStrictEqual([]);
			for (const { transition, binding } of enabledElements(net, initial)) {
				const found = net.transitions.find(({ id }) => id === transition);
				expect(found === undefined || isHandlerTransition(found) ? false : fire(found, binding, initial).ok).toBe(
					true,
				);
			}
		},
	);
	/** A net whose output arcs hold CEL expressions, an input of a variable twice, and a self loop. */
	const expressionNet = [
		"colour N = 0 | 1 | 2",
		"place (n): N",
		"place (m): N",
		"(n) -2 * x-> [t] -`x`, `x == 2 ? 0 : x + 1`-> (m)",
		"(m) -y-> [back] -`y`, 0-> (n)",
		"(m) -`x`->0 [t]",
		"(u) ->? [t]",
		"(u) -> [back] -2 * ()-> (u)",
		"marking initial (n) <- 4 * 0, 2 * 1",
		"marking initial (u) <- ()",
	].join("\n");

	/** Fires the enabled element at `pick`, modulo their number; `undefined` when none is enabled. */
	function fireAt(
		net: Net,
		marking: Marking,
		pick: number,
	): { readonly id: string; readonly next: Marking } | undefined {
		const enabled = enabledElements(net, marking);
		const element = enabled[pick % Math.max(enabled.length, 1)];
		const transition = net.transitions.find(({ id }) => id === element?.transition);
		if (transition === undefined || isHandlerTransition(transition) || element === undefined) {
			return undefined;
		}
		const fired = fire(transition, element.binding, marking);
		return fired.ok ? { id: transition.id, next: fired.value } : undefined;
	}

	test.prop([fc.oneof(validNetArbitrary, fc.constant(expressionNet)), fc.array(fc.nat(), { maxLength: 12 })])(
		"each firing changes the number of tokens on each place by the incidence of its transition",
		(source, picks) => {
			const { net, initial, incidence } = lowered(source);
			let marking = initial;
			for (const pick of picks) {
				const fired = fireAt(net, marking, pick) ?? { id: "", next: marking };
				const change = incidence.get(transitionId(fired.id));
				const counted = net.places.map(({ id }) => (fired.next[id] ?? []).length - (marking[id] ?? []).length);
				expect(counted).toStrictEqual(net.places.map(({ id }) => change?.get(id) ?? 0));
				marking = fired.next;
			}
		},
	);
});
