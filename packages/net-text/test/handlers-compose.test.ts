import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type {
	Binding,
	HandlerTransition,
	HandlerVariant,
	Marking,
	Net,
	Place,
	PlaceId,
	Token,
	Transition,
} from "@petrus/petri-net";
import {
	completeTransition,
	enabledAutomaticElements,
	enabledElements,
	fire,
	fireSource,
	isHandlerTransition,
	isSourceTransition,
	markingProblems,
	netProblems,
	placeId,
	reserveTransition,
	tokensAt,
	transitionId,
} from "@petrus/petri-net";
import type { LoweredNet, NetDocument, ReadNetFile, Span } from "../src/index.ts";
import { formatDiagnostic, lowerNet, parseNet, printNet, readNet } from "../src/index.ts";

function mustLower(source: string, file?: string, files?: Readonly<Record<string, string>>): LoweredNet {
	const result =
		file !== undefined && files !== undefined
			? readNet(source, { file, readFile: (path) => files[path] })
			: readNet(source);
	if (!result.ok) {
		throw new Error(result.error.map((diagnostic) => formatDiagnostic(file ?? "net.pnet", diagnostic)).join("\n"));
	}
	return result.value;
}

function errorLines(source: string, file?: string, files?: Readonly<Record<string, string>>): readonly string[] {
	const result =
		file !== undefined && files !== undefined
			? readNet(source, { file, readFile: (path) => files[path] })
			: readNet(source);
	return result.ok ? [] : result.error.map((diagnostic) => formatDiagnostic(file ?? "f.pnet", diagnostic));
}

function mustPlace(net: Net, name: string): Place {
	const found = net.places.find(({ id }) => id === placeId(name));
	if (found === undefined) {
		throw new Error(`place ${name} not found`);
	}
	return found;
}

function mustTransition(net: Net, name: string): Transition {
	const found = net.transitions.find(({ id }) => id === transitionId(name));
	if (found === undefined) {
		throw new Error(`transition ${name} not found`);
	}
	return found;
}

function mustHandler(net: Net, name: string): HandlerTransition {
	const found = net.transitions.find(
		(transition): transition is HandlerTransition =>
			transition.id === transitionId(name) && isHandlerTransition(transition),
	);
	if (found === undefined) {
		throw new Error(`handler ${name} not found`);
	}
	return found;
}

function mustVariant(handler: HandlerTransition, name: string): HandlerVariant {
	const found = handler.variants[name];
	if (found === undefined) {
		throw new Error(`variant ${name} not found`);
	}
	return found;
}

function mustSpan<K>(map: ReadonlyMap<K, Span>, key: K): Span {
	const found = map.get(key);
	if (found === undefined) {
		throw new Error(`span for ${String(key)} not found`);
	}
	return found;
}

function fireNamed(net: Net, name: string, binding: Binding, marking: Marking): Marking {
	const transition = mustTransition(net, name);
	if (isHandlerTransition(transition)) {
		throw new Error(`${name} is a handler transition`);
	}
	const fired = fire(transition, binding, marking);
	if (!fired.ok) {
		throw new Error(`${name} does not fire`);
	}
	return fired.value;
}

function reserveNamed(net: Net, name: string, binding: Binding, marking: Marking): Marking {
	const handler = mustHandler(net, name);
	const reserved = reserveTransition(handler, binding, marking);
	if (!reserved.ok) {
		throw new Error(`${name} cannot be reserved`);
	}
	return reserved.value.marking;
}

function completeNamed(
	net: Net,
	name: string,
	binding: Binding,
	variant: string,
	marking: Marking,
	value: Token = null,
): Marking {
	const handler = mustHandler(net, name);
	const completed = completeTransition(handler, binding, { variant, value }, marking);
	if (!completed.ok) {
		throw new Error(`${name}:${variant} cannot complete`);
	}
	return completed.value.marking;
}

function readMap(files: Readonly<Record<string, string>>): ReadNetFile {
	return (path) => files[path];
}

function expectDeltas(
	net: Net,
	before: Marking,
	after: Marking,
	column: ReadonlyMap<PlaceId, number> | undefined,
): void {
	for (const { id } of net.places) {
		expect(tokensAt(after, id).length - tokensAt(before, id).length).toBe(column?.get(id) ?? 0);
	}
}

function stepHandlerAndCheckIncidence(
	lowered: LoweredNet,
	handler: HandlerTransition,
	binding: Binding,
	marking: Marking,
	step: number,
): Marking {
	const reserved = reserveNamed(lowered.net, handler.id, binding, marking);
	const inc = lowered.handlerIncidence.get(handler.id);
	expectDeltas(lowered.net, marking, reserved, inc?.inputs);
	const variantNames = Object.keys(handler.variants);
	const variant = variantNames[step % variantNames.length];
	if (variant === undefined) {
		return reserved;
	}
	const completed = completeNamed(lowered.net, handler.id, binding, variant, reserved);
	expectDeltas(lowered.net, reserved, completed, inc?.variants.get(variant));
	return completed;
}

function stepAndCheckIncidence(lowered: LoweredNet, marking: Marking, step: number): Marking | undefined {
	const enabled = enabledElements(lowered.net, marking);
	const element = enabled[step % Math.max(enabled.length, 1)];
	if (element === undefined) {
		return undefined;
	}
	const handler = lowered.net.transitions.find(
		(transition): transition is HandlerTransition =>
			transition.id === element.transition && isHandlerTransition(transition),
	);
	if (handler !== undefined) {
		return stepHandlerAndCheckIncidence(lowered, handler, element.binding, marking, step);
	}
	const next = fireNamed(lowered.net, element.transition, element.binding, marking);
	expectDeltas(lowered.net, marking, next, lowered.incidence.get(element.transition));
	return next;
}

function generatedHandler(
	withGuard: boolean,
	initialCount: number,
	okCount: number,
	errCount: number,
	withTests: boolean,
): LoweredNet {
	const lines = [
		'colour Item = "a" | "b"',
		"place (in_p): Item",
		"place (ok_p): Item",
		"place (err_p): Item",
		"(in_p) -x-> [h]",
		...(withTests ? ["(in_p) -x->? [h]", "(ok_p) -x->0 [h]"] : []),
		...(withGuard ? ['guard [h] `x == "a"`'] : []),
		"handler [h]",
		`  variant ok: -${String(okCount)} * x-> (ok_p)`,
		errCount === 0 ? "  variant err:" : `  variant err: -${String(errCount)} * x-> (err_p)`,
		`marking initial (in_p) <- ${String(initialCount)} * "a", "b"`,
	];
	return mustLower(lines.join("\n"));
}

describe("declarative handler transitions", () => {
	const mutexHandler = [
		'net mutex_handler "Mutual exclusion with handler"',
		'colour Process = "p1" | "p2"',
		'colour Lock = "lock"',
		"place (waiting): Process",
		"place (mutex): Lock",
		"place (done): Process",
		"place (failed): Process",
		"(waiting) -p-> [work]",
		"(mutex) -l-> [work]",
		'guard [work] `p != ""`',
		"handler [work]",
		"  variant ok: -p-> (done), -l-> (mutex)",
		"  variant err: -p-> (failed), -l-> (mutex)",
		'marking initial (waiting) <- "p1", "p2"',
		'marking initial (mutex) <- "lock"',
		"final (done) + (mutex), (failed) + (mutex), (done) + (failed) + (mutex)",
		'invariant "one holder" (mutex) + [work] = 1',
		'invariant "all processes" (waiting) + [work] + (done) + (failed) = 2',
	].join("\n");

	test("lowers handler [t] into unified net.transitions without synthetic places", () => {
		const lowered = mustLower(mutexHandler);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
		expect(lowered.net.places.map(({ id }) => id)).toStrictEqual(["waiting", "mutex", "done", "failed"]);
		expect(lowered.net.transitions).toStrictEqual(lowered.handlers);
		expect(lowered.handlers).toHaveLength(1);
		const work = lowered.handlers[0];
		if (work === undefined) {
			throw new Error("missing work handler");
		}
		expect(work.id).toBe(transitionId("work"));
		expect(Object.keys(work.variables)).toStrictEqual(["p", "l"]);
		expect(work.guard({ p: "p1", l: "lock" })).toBe(true);
		expect(Object.keys(work.variants)).toStrictEqual(["ok", "err"]);
		const okVariant = mustVariant(work, "ok");
		const errVariant = mustVariant(work, "err");
		expect(okVariant.value.name).toBe("UNIT");
		expect(okVariant.value.contains(null)).toBe(true);
		expect(okVariant.domain).toStrictEqual([null]);
		expect(
			okVariant.outputs.map((arc) => [arc.place.id, arc.expression({ p: "p1", l: "lock" }, null)]),
		).toStrictEqual([
			["done", ["p1"]],
			["mutex", ["lock"]],
		]);
		expect(
			errVariant.outputs.map((arc) => [arc.place.id, arc.expression({ p: "p2", l: "lock" }, null)]),
		).toStrictEqual([
			["failed", ["p2"]],
			["mutex", ["lock"]],
		]);
	});

	test("executes handler [t] via reserveHandler/completeHandler and records handlerIncidence and handlerWeights", () => {
		const lowered = mustLower(mutexHandler);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);

		const m1 = reserveNamed(lowered.net, "work", { p: "p1", l: "lock" }, lowered.initial);
		expect(m1).toStrictEqual({ waiting: ["p2"] });
		const m2 = completeNamed(lowered.net, "work", { p: "p1", l: "lock" }, "ok", m1);
		expect(m2).toStrictEqual({ waiting: ["p2"], done: ["p1"], mutex: ["lock"] });
		const m3 = reserveNamed(lowered.net, "work", { p: "p2", l: "lock" }, m2);
		const m4 = completeNamed(lowered.net, "work", { p: "p2", l: "lock" }, "err", m3);
		expect(m4).toStrictEqual({ done: ["p1"], failed: ["p2"], mutex: ["lock"] });

		expect(lowered.incidence.size).toBe(0);
		expect(lowered.handlerIncidence.get(transitionId("work"))).toStrictEqual({
			inputs: new Map([
				[placeId("waiting"), -1],
				[placeId("mutex"), -1],
			]),
			variants: new Map([
				[
					"ok",
					new Map([
						[placeId("done"), 1],
						[placeId("mutex"), 1],
					]),
				],
				[
					"err",
					new Map([
						[placeId("failed"), 1],
						[placeId("mutex"), 1],
					]),
				],
			]),
		});
		expect(lowered.invariants[0]?.weights).toStrictEqual({ mutex: 1 });
		expect(lowered.invariants[0]?.handlerWeights).toStrictEqual({ work: 1 });
	});

	test("points handler and variant lines at their exact declaration spans", () => {
		const { sources } = mustLower(mutexHandler);
		const at = (span: Span | undefined): readonly [string, number, number] | undefined =>
			span === undefined ? undefined : [mutexHandler.slice(span.start, span.end), span.line, span.column];
		expect(sources.places.has(placeId("work:busy"))).toBe(false);
		expect(at(sources.transitions.get(transitionId("work")))).toStrictEqual(["handler [work]", 11, 1]);
		expect(at(sources.variants.get(transitionId("work"))?.get("ok"))).toStrictEqual([
			"variant ok: -p-> (done), -l-> (mutex)",
			12,
			3,
		]);
		expect(at(sources.variants.get(transitionId("work"))?.get("err"))).toStrictEqual([
			"variant err: -p-> (failed), -l-> (mutex)",
			13,
			3,
		]);
		expect(sources.uses.size).toBe(0);
		expect(sources.fuses.size).toBe(0);
	});

	test("supports zero-variable handlers, zero-input handlers, zero-output sink variants, mixed plain+handler nets and CEL outputs", () => {
		const source = [
			"colour N = 1 | 2",
			"colour M = 2 | 3",
			"place (start): N",
			"place (in_n): N",
			"place (out_m): M",
			"(start) -n-> [prep] -n-> (in_n)",
			"(in_n) -n-> [bump]",
			"handler [bump]",
			"  variant ok: -`n + 1`-> (out_m)",
			"  variant drop:",
			"(ready) -> [ping]",
			"handler [ping]",
			"  variant ok: -> (pong)",
			"handler [tick]",
			"  variant ok: -> (ticks)",
			"marking initial (start) <- 1",
			"marking initial (ready) <- ()",
		].join("\n");
		const lowered = mustLower(source);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(lowered.net.transitions.map(({ id }) => id)).toStrictEqual(["prep", "bump", "ping", "tick"]);
		expect(lowered.handlers.map(({ id }) => id)).toStrictEqual(["bump", "ping", "tick"]);
		const prepped = fireNamed(lowered.net, "prep", { n: 1 }, lowered.initial);
		const busyBump = reserveNamed(lowered.net, "bump", { n: 1 }, prepped);
		expect(completeNamed(lowered.net, "bump", { n: 1 }, "ok", busyBump)).toStrictEqual({
			out_m: [2],
			ready: [null],
		});
		expect(completeNamed(lowered.net, "bump", { n: 1 }, "drop", busyBump)).toStrictEqual({
			ready: [null],
		});
		const busyPing = reserveNamed(lowered.net, "ping", {}, prepped);
		expect(busyPing).toStrictEqual({ in_n: [1] });
		expect(completeNamed(lowered.net, "ping", {}, "ok", busyPing)).toStrictEqual({
			in_n: [1],
			pong: [null],
		});
		const tick = mustHandler(lowered.net, "tick");
		expect(isSourceTransition(tick)).toBe(true);
		const ticked = fireSource(tick, {}, { variant: "ok", value: null }, lowered.initial);
		expect(ticked.ok).toBe(true);
		if (!ticked.ok) throw new Error("expected source tick");
		expect(ticked.value.marking).toStrictEqual({
			start: [1],
			ready: [null],
			ticks: [null],
		});
		expect(mustPlace(lowered.net, "pong").colourSet.name).toBe("UNIT");
		expect(lowered.handlerIncidence.get(transitionId("bump"))?.variants.get("drop")).toStrictEqual(new Map());
	});

	test("enforces the handler guard on reserveTransition and rejects bad completions", () => {
		const source = [
			"colour Num = 0 | 1 | 2",
			"place (in_n): Num",
			"place (out_n): Num",
			"(in_n) -x-> [div]",
			"guard [div] `x != 0`",
			"handler [div]",
			"  variant ok: -`2 / x`-> (out_n)",
			"marking initial (in_n) <- 0, 1",
		].join("\n");
		const lowered = mustLower(source);
		const div = mustHandler(lowered.net, "div");
		expect(reserveTransition(div, { x: 0 }, lowered.initial).ok).toBe(false);
		const reserved = reserveNamed(lowered.net, "div", { x: 1 }, lowered.initial);
		expect(completeNamed(lowered.net, "div", { x: 1 }, "ok", reserved)).toStrictEqual({
			in_n: [0],
			out_n: [2],
		});
		expect(completeTransition(div, { x: 1 }, { variant: "ok", value: "bad" }, reserved).ok).toBe(false);
		expect(completeTransition(div, { x: 1 }, { variant: "missing", value: null }, reserved).ok).toBe(false);
	});

	test("registers implicit places in statement order and stops attaching variants after unrelated statements", () => {
		const ordered = ["(p) -> [h]", "handler [h]", "  variant ok: -> (p)"].join("\n");
		const lowered = mustLower(ordered);
		expect(mustSpan(lowered.sources.places, placeId("p")).line).toBe(1);

		const stray = [
			"(p) -> [h]",
			"handler [h]",
			"  variant ok: -> (p)",
			"place (q): UNIT",
			"variant stray: -> (q)",
		].join("\n");
		expect(errorLines(stray)).toStrictEqual(["f.pnet:5:1: error[PT216]: variant stray has no handler above it"]);
	});

	test("reports handler, variant, use and fuse syntax errors at their exact spans", () => {
		const syntaxBad = [
			"handler t",
			"handler [1]",
			"handler [a.b]",
			"place (1): UNIT",
			"place (a.b): UNIT",
			"variant 1:",
			"variant ok -> (p)",
			"variant ok: nope",
			"variant ok: -> p",
			'use 1 = "a.pnet"',
			'use a "a.pnet"',
			"use a = 1",
			"fuse 1 = b",
			"fuse a b",
			"fuse a = 1",
			"(a.) -> [t]",
			"(a:) -> [t]",
		].join("\n");
		expect(parseNet(syntaxBad).diagnostics.map((d) => formatDiagnostic("f.pnet", d))).toStrictEqual([
			"f.pnet:1:9: error[PT103]: expected `[` and the name of a transition, found `t`",
			"f.pnet:2:10: error[PT103]: expected the name of the transition, found `1`",
			"f.pnet:3:11: error[PT103]: expected `]`, found `.`",
			"f.pnet:4:8: error[PT103]: expected the name of a place, found `1`",
			"f.pnet:5:9: error[PT103]: expected `)`, found `.`",
			"f.pnet:6:9: error[PT103]: expected the name of the variant, found `1`",
			"f.pnet:7:12: error[PT103]: expected `:` and the output arcs of the variant, found `->`",
			"f.pnet:8:13: error[PT103]: expected an arc: `->` or `-` inscription `->`, found `nope`",
			"f.pnet:9:16: error[PT103]: expected a place: `(` name `)`, found `p`",
			"f.pnet:10:5: error[PT103]: expected the alias of the imported net, found `1`",
			'f.pnet:11:7: error[PT103]: expected `=` and the path of the net file, found `"a.pnet"`',
			"f.pnet:12:9: error[PT103]: expected the path of the net file, a string, found `1`",
			"f.pnet:13:6: error[PT103]: expected the name of a place to fuse, found `1`",
			"f.pnet:14:8: error[PT103]: expected `=` and the place to fuse with, found `b`",
			"f.pnet:15:10: error[PT103]: expected the name of a place to fuse, found `1`",
			"f.pnet:16:4: error[PT103]: expected the name of a place, found `)`",
			"f.pnet:17:4: error[PT103]: expected the name of a place, found `)`",
		]);
	});

	test("reports the first missing part of a typed variant parameter and rejects literal names", () => {
		const source = [
			"variant ok(: Flag):",
			"variant ok(v Flag):",
			"variant ok(v: ):",
			"variant ok(v: Flag:",
			"variant ok(true: Flag):",
			"variant ok(false: Flag):",
			"variant ok(null: Flag):",
		].join("\n");
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:1:12: error[PT103]: expected the name of the variant value parameter, found `:`",
			"f.pnet:2:14: error[PT103]: expected `:` and the colour set of the variant value, found `Flag`",
			"f.pnet:3:15: error[PT103]: expected the colour set of the variant value, found `)`",
			"f.pnet:4:19: error[PT103]: expected `)`, found `:`",
			"f.pnet:5:12: error[PT103]: variant parameter name cannot be the literal `true`",
			"f.pnet:6:12: error[PT103]: variant parameter name cannot be the literal `false`",
			"f.pnet:7:12: error[PT103]: variant parameter name cannot be the literal `null`",
		]);
	});

	test("reports handler and variant semantic errors at their exact spans", () => {
		const semanticBad = [
			'colour A = "a"',
			'colour B = "b"',
			"place (pa): A",
			"place (pb): B",
			"variant orphan: -> (pa)",
			"(pa) -x-> [h] -x-> (pa)",
			"handler [h]",
			"handler [h]",
			"  variant ok: -y-> (pa), -x-> (pb)",
			'  variant ok: -"z"-> (pa)',
			'  variant bad_tok: -"z"-> (pa)',
			"handler [empty_h]",
			"marking initial (h:busy) <- ()",
			"final (h:busy)",
			"(a.missing) -> [t]",
			"(pa) -> [a.t]",
		].join("\n");
		expect(errorLines(semanticBad)).toStrictEqual([
			"f.pnet:5:1: error[PT216]: variant orphan has no handler above it",
			"f.pnet:6:15: error[PT216]: handler h cannot have direct output arcs; put outputs in variant lines",
			"f.pnet:8:10: error[PT201]: handler h is declared twice",
			"f.pnet:9:16: error[PT205]: variable y is on no input or read arc of h, so no binding gives it a value",
			"f.pnet:9:27: error[PT206]: variable x holds A, but place pb holds B",
			"f.pnet:10:11: error[PT201]: variant ok of handler h is declared twice",
			'f.pnet:11:21: error[PT207]: token "z" is not in A, the colour set of place pa',
			"f.pnet:12:1: error[PT216]: handler empty_h has no variants; declare at least one variant line",
			"f.pnet:13:18: error[PT208]: place h:busy is not in the net",
			"f.pnet:14:8: error[PT208]: place h:busy is not in the net",
			"f.pnet:15:2: error[PT208]: place a.missing is not in the net",
			"f.pnet:16:10: error[PT208]: transition a.t is not in the net",
		]);
	});

	test("plain nets have empty handlers and populate two-phase handlerIncidence for consuming transitions", () => {
		const lowered = mustLower("[arrive] -> (a) -> [t] -> (b)\n");
		expect(lowered.handlers).toStrictEqual([]);
		expect(lowered.incidence.get(transitionId("arrive"))).toStrictEqual(new Map([[placeId("a"), 1]]));
		expect(lowered.handlerIncidence.has(transitionId("arrive"))).toBe(false);
		expect(lowered.handlerIncidence.get(transitionId("t"))).toStrictEqual({
			inputs: new Map([[placeId("a"), -1]]),
			variants: new Map([["done", new Map([[placeId("b"), 1]])]]),
		});
	});

	test("a test arc needs a consuming input even with plain or typed outputs", () => {
		const source = [
			"(mode) -2 * m->? [copy] -m-> (out)",
			"handler [open]",
			"variant ok(value: UNIT): -value-> (gate)",
			"(gate) ->0 [open]",
			"(stop) ->0 [raise] -> (stop)",
			"(mode) ->? [start]",
			"handler [start]",
			"variant yes: -> (started)",
			"(gate) ->0 [start]",
		].join("\n");
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:1:8: error[PT222]: add a consuming input arc to [copy] to use read or inhibitor arcs",
			"f.pnet:4:8: error[PT222]: add a consuming input arc to [open] to use read or inhibitor arcs",
			"f.pnet:5:8: error[PT222]: add a consuming input arc to [raise] to use read or inhibitor arcs",
			"f.pnet:6:8: error[PT222]: add a consuming input arc to [start] to use read or inhibitor arcs",
		]);
	});

	test("reservation records the tests and completion uses the original read and typed result", () => {
		const source = [
			"colour N = 0 | 1 | 2",
			"colour Extra = 0 | 1",
			"place (limit): N",
			"place (accepted): N",
			"(accepted) -`n + 1`->0 [offer]",
			"(limit) -n->? [offer]",
			"guard [offer] `n < 2`",
			"handler [offer]",
			"variant add(extra: Extra): -`n + extra`-> (accepted)",
			"variant skip:",
			"marking initial (limit) <- 1, 2",
			"[request] -> (pending) -> [offer]",
			"marking initial (pending) <- 2 * ()",
		].join("\n");
		expect(printNet(parseNet(source).document)).toBe(`${source}\n`);
		const { net, initial, handlerIncidence } = mustLower(source);
		const offer = mustHandler(net, "offer");
		expect(netProblems(net)).toStrictEqual([]);
		expect(isSourceTransition(offer)).toBe(false);
		expect(handlerIncidence.get(offer.id)?.inputs).toStrictEqual(new Map([["pending", -1]]));
		const binding = { n: 1 };
		expect(enabledAutomaticElements(net, initial)).toStrictEqual([{ transition: "offer", binding }]);
		const reserved = reserveTransition(offer, binding, initial);
		if (!reserved.ok) throw new Error("offer did not reserve");
		expect(reserved.value.marking).toStrictEqual({ limit: [1, 2], pending: [null] });
		expect(reserved.value.tests).toStrictEqual([
			{ kind: "read", arcId: "read:offer:0", place: "limit", tokens: [1] },
			{ kind: "inhibitor", arcId: "inhibitor:offer:0", place: "accepted", tokens: [2] },
		]);
		const changed = { ...reserved.value.marking, [placeId("accepted")]: [2] };
		expect(reserveTransition(offer, binding, changed).ok).toBe(false);
		expect(completeNamed(net, "offer", binding, "add", changed, 1)).toStrictEqual({
			limit: [1, 2],
			pending: [null],
			accepted: [2, 2],
		});
		expect(errorLines(`${source}\ninvariant "bad" [request] = 0`)).toStrictEqual([
			"f.pnet:14:18: error[PT208]: transition request is a source and has no in-flight activations",
		]);
		expect(errorLines(source.replace("n < 2", "true"))).toStrictEqual([
			"f.pnet:5:13: error[PT211]: the expression gives 3 for n = 2; it is not in N, the colour set of place accepted",
			"f.pnet:9:29: error[PT211]: the expression gives 3 for n = 2, extra = 1; it is not in N, the colour set of place accepted",
		]);
	});

	test("read and inhibitor arcs alone leave plain and explicit transitions isolated", () => {
		expect(errorLines("(gate) ->? [open]\n(stop) ->0 [close]\nhandler [close]\nvariant done:")).toStrictEqual([
			"f.pnet:1:13: error[PT216]: transition open has neither consuming inputs nor outputs",
			"f.pnet:3:1: error[PT216]: transition close has neither consuming inputs nor outputs",
		]);
	});

	test("variant parameters cannot hide read variables or supply inhibitor terms", () => {
		const source = [
			"(gate) -key->? [open]",
			"(stop) -result, `result`->0 [open]",
			"handler [open]",
			"variant ok(result: UNIT): -result-> (done)",
			"variant fail(key: UNIT): -key-> (failed)",
			"(pending) -> [open]",
		].join("\n");
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:2:9: error[PT205]: variable result is on no input or read arc of open, so no binding gives it a value",
			"f.pnet:2:18: error[PT210]: the expression is not valid: Unknown variable: result",
			"f.pnet:5:14: error[PT201]: variant parameter key shadows a variable bound by an input or read arc of open",
		]);
	});

	test("local names do not multiply the bindings of variant outputs or inhibitors", () => {
		const source = [
			"colour Id = 1 | 2 | 3 | 4 | 5",
			"colour C = { a: Id, b: Id, c: Id }",
			"place (p): C",
			"place (q): C",
			"(p) -x->? [send]",
			"(p) -other->? [send]",
			"(q) -`[other].map(x, x)[0]`->0 [send]",
			"guard [send] `[1].exists(x, x == 1)`",
			"handler [send]",
			"variant ok(y: C): -`[y].map(x, x)[0]`-> (q)",
			"(pending) -> [send]",
		].join("\n");
		const send = mustHandler(mustLower(source).net, "send");
		const binding = { x: { a: 1, b: 2, c: 3 }, other: { a: 2, b: 3, c: 4 } };
		const result = { a: 3, b: 4, c: 5 };
		expect(send.inhibitors?.[0]?.expression(binding)).toStrictEqual([binding.other]);
		expect(mustVariant(send, "ok").outputs[0]?.expression(binding, result)).toStrictEqual([result]);
	});

	test("an unknown imported place does not hide a count on an inhibitor", () => {
		const source = 'use gate = "gate.pnet"\n(gate.missing) -1 * ()->0 [send] -> (out)';
		expect(errorLines(source, "main.pnet", { "gate.pnet": "place (stop): UNIT" })).toStrictEqual([
			"main.pnet:2:2: error[PT208]: place gate.missing is not in the net",
			"main.pnet:2:17: error[PT220]: an inhibitor arc tests whether a token is there, so a count has no meaning",
		]);
	});

	test("a bad variant output does not hide a missing consuming input when another output is valid", () => {
		const source = ["(mode) ->? [send]", "handler [send]", "variant ok: -> (out)", "variant fail: ->? (error)"].join(
			"\n",
		);
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:1:8: error[PT222]: add a consuming input arc to [send] to use read or inhibitor arcs",
			"f.pnet:4:15: error[PT221]: a variant output must use `->`, not a read or inhibitor arc",
		]);
	});

	test("an unresolved output or test does not hide a missing consuming input", () => {
		const source = [
			"(mode) ->? [send] -> (out)",
			"[send] -> (gate.missing)",
			"(gate.missing) ->? [start]",
			"(stop) ->0 [start] -> (started)",
		].join("\n");
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:1:8: error[PT222]: add a consuming input arc to [send] to use read or inhibitor arcs",
			"f.pnet:2:12: error[PT208]: place gate.missing is not in the net",
			"f.pnet:3:2: error[PT208]: place gate.missing is not in the net",
			"f.pnet:4:8: error[PT222]: add a consuming input arc to [start] to use read or inhibitor arcs",
		]);
	});

	test("an unresolved input or invalid variant output does not imply a missing consuming input", () => {
		const source = [
			'use gate = "gate.pnet"',
			"(gate.missing) -> [send] -> (out)",
			"(mode) ->? [send]",
			"(stop) ->0 [work]",
			"handler [work]",
			"variant ok: ->? (ready)",
			"[send] -> (gate.missing)",
			"(mode) ->? [start] -> (gate.missing)",
		].join("\n");
		expect(errorLines(source, "main.pnet", { "gate.pnet": "place (gate): UNIT" })).toStrictEqual([
			"main.pnet:2:2: error[PT208]: place gate.missing is not in the net",
			"main.pnet:6:13: error[PT221]: a variant output must use `->`, not a read or inhibitor arc",
			"main.pnet:7:12: error[PT208]: place gate.missing is not in the net",
			"main.pnet:8:24: error[PT208]: place gate.missing is not in the net",
		]);
	});

	test("a counted term invalidates the whole inhibitor when locating the first valid test", () => {
		const source = "(stop) -(), 1 * ()->0 [send] -> (out)\n(mode) ->? [send]";
		expect(errorLines(source)).toStrictEqual([
			"f.pnet:1:13: error[PT220]: an inhibitor arc tests whether a token is there, so a count has no meaning",
			"f.pnet:2:8: error[PT222]: add a consuming input arc to [send] to use read or inhibitor arcs",
		]);
	});

	test("reports each test on a variant output and each inhibitor count at its imported line", () => {
		const source = [
			"(stop) -1 * ()->0 [work]",
			"handler [work]",
			"variant ok: ->? (ready), -()->0 (done)",
			"variant skip:",
		].join("\n");
		expect(printNet(parseNet(source).document)).toBe(`${source}\n`);
		const lowered = readNet(source);
		expect(lowered.ok ? [] : lowered.error.map(({ span }) => source.slice(span.start, span.end))).toStrictEqual([
			"1",
			"->?",
			"-()->0",
		]);
		expect(errorLines('use job = "work.pnet"', "main.pnet", { "work.pnet": source })).toStrictEqual([
			"work.pnet:1:9: error[PT220]: an inhibitor arc tests whether a token is there, so a count has no meaning",
			"work.pnet:3:13: error[PT221]: a variant output must use `->`, not a read or inhibitor arc",
			"work.pnet:3:26: error[PT221]: a variant output must use `->`, not a read or inhibitor arc",
		]);
	});

	test("fusion preserves tests and read bindings but counts only token movements", () => {
		const child = [
			"colour N = 0 | 1 | 2",
			"place (limit): N",
			"place (blocked): N",
			"place (done): N",
			"(limit) -n, 0->? [work]",
			"(queue) -item-> [work]",
			"(blocked) -`n + 1`->0 [work]",
			"guard [work] `n == 1`",
			"handler [work]",
			"variant ok(value: N): -`value == 0 ? n : value`-> (done)",
			"(done) -x-> [send]",
			"(limit) -x->? [send]",
			"(blocked) -x->0 [send]",
			"marking initial (queue) <- ()",
		].join("\n");
		const root = [
			'use job = "job.pnet"',
			"colour Number = 2 | 1 | 0",
			"place (allowed): Number",
			"place (banned): Number",
			"fuse allowed = job.limit",
			"fuse banned = job.blocked",
			"marking initial (allowed) <- 0, 1",
		].join("\n");
		const { net, initial, incidence, handlerIncidence } = mustLower(root, "root.pnet", { "job.pnet": child });
		expect(netProblems(net)).toStrictEqual([]);
		const work = mustHandler(net, "job.work");
		const send = mustTransition(net, "job.send");
		expect(Object.keys(work.variables)).toStrictEqual(["n", "item"]);
		expect(work.variables.n).toBe(mustPlace(net, "allowed").colourSet);
		expect(work.reads?.map((arc) => arc.place.id)).toStrictEqual(["allowed", "allowed"]);
		expect(work.inhibitors?.[0]?.place).toBe(mustPlace(net, "banned"));
		const binding = { n: 1, item: null };
		expect(enabledElements(net, initial)).toStrictEqual([{ transition: work.id, binding }]);
		expect(enabledElements(net, { ...initial, [placeId("banned")]: [2] })).toStrictEqual([]);
		const reserved = reserveNamed(net, work.id, binding, initial);
		expect(reserved).toStrictEqual({ allowed: [0, 1] });
		const completed = completeNamed(net, work.id, binding, "ok", reserved, 0);
		expect(completed).toStrictEqual({ allowed: [0, 1], "job.done": [1] });
		expect(enabledElements(net, completed)).toStrictEqual([{ transition: send.id, binding: { x: 1 } }]);
		expect(enabledElements(net, { ...completed, [placeId("banned")]: [1] })).toStrictEqual([]);
		expect(enabledElements(net, { [placeId("job.done")]: [1] })).toStrictEqual([]);
		expect(handlerIncidence.get(work.id)).toStrictEqual({
			inputs: new Map([["job.queue", -1]]),
			variants: new Map([["ok", new Map([["job.done", 1]])]]),
		});
		expect(incidence.get(send.id)).toStrictEqual(new Map([["job.done", -1]]));
		expect(handlerIncidence.get(send.id)?.inputs).toStrictEqual(incidence.get(send.id));
	});

	test("an arc between two plain transitions leaves both isolated", () => {
		expect(errorLines("[open] -> [close]")).toStrictEqual([
			"f.pnet:1:2: error[PT216]: transition open has neither consuming inputs nor outputs",
			"f.pnet:1:8: error[PT203]: an arc must join a place and a transition, not two transitions",
			"f.pnet:1:12: error[PT216]: transition close has neither consuming inputs nor outputs",
		]);
	});

	test("a source needs outputs on only one variant and a sink needs none", () => {
		const source = [
			"handler [arrive]",
			"variant accept: -> (inbox)",
			"variant ignore:",
			"(inbox) -> [discard]",
			"handler [discard]",
			"variant done:",
		].join("\n");
		const lowered = mustLower(source);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(mustVariant(mustHandler(lowered.net, "arrive"), "ignore").outputs).toStrictEqual([]);
		expect(lowered.handlerIncidence.get(transitionId("discard"))).toStrictEqual({
			inputs: new Map([[placeId("inbox"), -1]]),
			variants: new Map([["done", new Map()]]),
		});
	});

	test("an unknown variant colour gives no value to check in a CEL output", () => {
		const source = "handler [arrive]\nvariant ok(value: Missing): -`value`-> (received)";
		expect(errorLines(source)).toStrictEqual(["f.pnet:2:19: error[PT202]: colour set Missing is not declared"]);
		expect(errorLines(`colour Missing = 1\n${source}`)).toStrictEqual([
			"f.pnet:3:30: error[PT211]: the expression gives 1 for value = 1; it is not in UNIT, the colour set of place received",
		]);
	});

	test("supports typed variant payloads, typed sources, plain [t] invariants, and rejects source [s] invariants and isolated transitions", () => {
		const typedSource = [
			'net typed_events "Typed events"',
			'colour Order = "a" | "b"',
			"place (paid): Order",
			"place (done): Order",
			"handler [payment_received]",
			"  variant ok(o: Order): -o-> (paid)",
			"(paid) -o-> [route] -o-> (done)",
			'invariant "conservation" (paid) + [route] + (done) = 0',
		].join("\n");
		const lowered = mustLower(typedSource);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		const source = mustHandler(lowered.net, "payment_received");
		expect(isSourceTransition(source)).toBe(true);
		expect(lowered.handlerIncidence.has(source.id)).toBe(false);
		expect(source.variants.ok?.value.name).toBe("Order");
		expect(source.variants.ok?.domain).toStrictEqual(["a", "b"]);
		const fired = fireSource(source, {}, { variant: "ok", value: "a" }, {});
		expect(fired.ok).toBe(true);
		if (!fired.ok) throw new Error("expected typed source firing");
		expect(fired.value.marking).toStrictEqual({ paid: ["a"] });

		const printed = printNet(parseNet(typedSource).document);
		expect(printed).toContain("variant ok(o: Order): -o-> (paid)");

		const badTyped = [
			'colour Order = "a" | "b"',
			"place (paid): Order",
			"(paid) -o-> [work]",
			"handler [work]",
			"  variant ok(o: Missing): -o-> (paid)",
			"handler [empty_source]",
			"  variant noop:",
			"handler [source_ev]",
			"  variant ok(o: Order): -o-> (paid)",
			'invariant "bad_source" [source_ev] = 0',
		].join("\n");
		expect(errorLines(badTyped)).toStrictEqual([
			"f.pnet:5:14: error[PT201]: variant parameter o shadows a variable bound by an input or read arc of work",
			"f.pnet:5:17: error[PT202]: colour set Missing is not declared",
			"f.pnet:6:1: error[PT216]: transition empty_source has neither consuming inputs nor outputs",
			"f.pnet:10:25: error[PT208]: transition source_ev is a source and has no in-flight activations",
		]);

		// Shadowed payload with a guard that throws on the shadowed domain must not crash lowering.
		const shadowCrash = [
			"colour One = 1",
			"colour Zero = 0",
			"place (in_p): One",
			"place (out_p): One",
			"(in_p) -x-> [work]",
			"guard [work] `1 / x > 0`",
			"handler [work]",
			"  variant ok(x: Zero): -`x`-> (out_p)",
		].join("\n");
		expect(errorLines(shadowCrash)).toStrictEqual([
			"f.pnet:8:14: error[PT201]: variant parameter x shadows a variable bound by an input or read arc of work",
		]);

		// Preserves exact first-use transition order across mixed plain and handler transitions.
		const mixedOrder = [
			"(p) -> [first_handler]",
			"handler [first_handler]",
			"  variant ok: -> (q)",
			"(p) -> [second_plain] -> (q)",
		].join("\n");
		expect(mustLower(mixedOrder).net.transitions.map(({ id }) => id)).toStrictEqual([
			"first_handler",
			"second_plain",
		]);
	});

	test("reports invariant transition weight errors for unknown transitions, sources, and overflow", () => {
		const badInv = [
			"place (p): UNIT",
			"(p) -> [plain] -> (p)",
			"(p) -> [h]",
			"handler [h]",
			"  variant ok: -> (p)",
			'invariant "unknown" [missing] = 1',
			'invariant "plain_ok" (p) + [plain] = 1',
			'invariant "overflow" 9007199254740991 [h] + 2 [h] = 0',
			'invariant "cancel" 9007199254740991 [h] + [h] - [h] = 0',
			'invariant "zero" [h] - [h] = 0',
		].join("\n");
		expect(errorLines(badInv)).toStrictEqual([
			"f.pnet:6:22: error[PT208]: transition missing is not in the net",
			"f.pnet:8:48: error[PT214]: the weights of handler h add up to a number beyond ±9007199254740991; write smaller weights",
		]);

		const goodCancel = [
			"place (p): UNIT",
			"(p) -> [h]",
			"handler [h]",
			"  variant ok: -> (p)",
			'invariant "cancel" 9007199254740991 [h] + [h] - [h] = 0',
			'invariant "zero" [h] - [h] = 0',
		].join("\n");
		const lowered = mustLower(goodCancel);
		expect(lowered.invariants[0]?.handlerWeights).toStrictEqual({ h: 9007199254740991 });
		expect(lowered.invariants[1]?.handlerWeights).toStrictEqual({ h: 0 });
	});

	test("printNet round-trips handler, variant, [h] invariant, use and fuse statements", () => {
		const source = [
			"net composed",
			'use a = "./a.pnet"',
			"fuse a.out = b.in",
			"(in) -x-> [work]",
			"handler [work]",
			"variant ok: -x-> (out), -> (done)",
			"variant lost:",
			'invariant "live" (in) + [work] + 2 (out) - 3 [work] = 1',
		].join("\n");
		const parsed = parseNet(source);
		expect(parsed.diagnostics).toStrictEqual([]);
		expect(printNet(parsed.document)).toBe(`${source}\n`);
	});

	test.prop([
		fc.boolean(),
		fc.integer({ min: 1, max: 3 }),
		fc.integer({ min: 1, max: 2 }),
		fc.integer({ min: 0, max: 2 }),
		fc.boolean(),
	])(
		"generated handler nets lower to well-formed nets whose reserve/complete steps match handlerIncidence",
		(withGuard, initialCount, okCount, errCount, withTests) => {
			const lowered = generatedHandler(withGuard, initialCount, okCount, errCount, withTests);
			expect(netProblems(lowered.net)).toStrictEqual([]);
			expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
			if (withTests) {
				expect(enabledElements(lowered.net, lowered.initial)).toStrictEqual(
					initialCount > 1 ? [{ transition: "h", binding: { x: "a" } }] : [],
				);
			}
			let marking: Marking | undefined = lowered.initial;
			for (let step = 0; step < 6 && marking !== undefined; step += 1) {
				marking = stepAndCheckIncidence(lowered, marking, step);
			}
		},
	);
});

describe("modular composition via use and fuse", () => {
	const subA = [
		"net sub_a",
		"colour Id = 1 | 2",
		'colour Tag = "x" | "y"',
		"colour Item = { id: Id, tag: Tag }",
		"place (in): Item",
		"place (out): Item",
		"(in) -i-> [step]",
		"handler [step]",
		"  variant ok: -i-> (out)",
		'marking initial (in) <- {"id": 1, "tag": "x"}',
	].join("\n");

	const subB = [
		"net sub_b",
		'colour Kind = "y" | "x" | "x"',
		"colour Num = 2 | 1",
		"colour Payload = { tag: Kind, id: Num }",
		"place (ready): Payload",
		"place (mid): Payload",
		"place (done): Payload",
		"(ready) -p-> [pass] -p-> (mid)",
		'(mid) -p, {"id": 1, "tag": "x"}-> [pair] -p-> (done)',
		"(mid) -p-> [finish] -p-> (done)",
	].join("\n");

	const subC = [
		"net sub_c",
		'colour Kind = "x" | "y"',
		"colour Num = 1 | 2",
		"colour Rec = { id: Num, tag: Kind }",
		"place (inbox): Rec",
		"place (archived): Rec",
		"(inbox) -r-> [archive] -r-> (archived)",
	].join("\n");

	const pipelineMain = [
		'net pipeline "Composed pipeline"',
		'use a = "./sub-a.pnet"',
		'use b = "./sub-b.pnet"',
		"fuse a.out = b.ready",
		"final (b.done)",
		'invariant "flow" (a.in) + [a.step] + (a.out) + (b.mid) + (b.done) = 1',
		'invariant "via alias" (a.in) + [a.step] + (b.ready) + (b.mid) + (b.done) = 1',
	].join("\n");

	const pipelineFiles = { "dir/sub-a.pnet": subA, "dir/sub-b.pnet": subB };

	test("composes modules via port fusion, verifies ColourSet equivalence and fires end to end", () => {
		const lowered = mustLower(pipelineMain, "dir/main.pnet", pipelineFiles);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);

		expect(lowered.net.places.map(({ id }) => id)).toStrictEqual(["a.in", "a.out", "b.mid", "b.done"]);
		expect(lowered.net.transitions.map(({ id }) => id)).toStrictEqual(["a.step", "b.pass", "b.pair", "b.finish"]);
		expect(lowered.handlers.map(({ id }) => id)).toStrictEqual(["a.step"]);

		const aOut = mustPlace(lowered.net, "a.out");
		const bMid = mustPlace(lowered.net, "b.mid");
		expect(aOut.colourSet).toBe(bMid.colourSet);
		expect(lowered.whyNotIn(aOut.colourSet, { id: 9, tag: "x" })).toBe("field id holds 9, which is not in Id");
		const handler = mustHandler(lowered.net, "a.step");
		expect(mustVariant(handler, "ok").outputs[0]?.place).toBe(aOut);
		expect(lowered.handlerIncidence.get(transitionId("a.step"))).toStrictEqual({
			inputs: new Map([[placeId("a.in"), -1]]),
			variants: new Map([["ok", new Map([[placeId("a.out"), 1]])]]),
		});
		expect(lowered.incidence.get(transitionId("b.pass"))).toStrictEqual(
			new Map([
				[placeId("a.out"), -1],
				[placeId("b.mid"), 1],
			]),
		);

		const token = { id: 1, tag: "x" };
		const m1 = reserveNamed(lowered.net, "a.step", { i: token }, lowered.initial);
		const m2 = completeNamed(lowered.net, "a.step", { i: token }, "ok", m1);
		const m3 = fireNamed(lowered.net, "b.pass", { p: token }, m2);
		const m4 = fireNamed(lowered.net, "b.finish", { p: token }, m3);
		expect(m4).toStrictEqual({ "b.done": [token] });
		expect(lowered.invariants[1]?.weights).toStrictEqual({
			"a.in": 1,
			"a.out": 1,
			"b.mid": 1,
			"b.done": 1,
		});
		expect(lowered.invariants[1]?.handlerWeights).toStrictEqual({ "a.step": 1 });
	});

	test("preserves file origins, use spans and fuse spans across composed modules", () => {
		const { sources } = mustLower(pipelineMain, "dir/main.pnet", pipelineFiles);
		expect(mustSpan(sources.uses, "a").line).toBe(2);
		expect(mustSpan(sources.uses, "a").file).toBeUndefined();
		expect(mustSpan(sources.uses, "b").line).toBe(3);
		expect(mustSpan(sources.fuses, placeId("a.out")).line).toBe(4);
		expect(mustSpan(sources.places, placeId("a.out")).line).toBe(4);
		expect(mustSpan(sources.places, placeId("a.out")).file).toBeUndefined();
		expect(mustSpan(sources.places, placeId("a.in")).file).toBe("dir/sub-a.pnet");
		expect(mustSpan(sources.places, placeId("a.in")).line).toBe(5);
		expect(mustSpan(sources.transitions, transitionId("a.step")).file).toBe("dir/sub-a.pnet");
		expect(mustSpan(sources.transitions, transitionId("a.step")).line).toBe(8);
		const okSpan = sources.variants.get(transitionId("a.step"))?.get("ok");
		if (okSpan === undefined) {
			throw new Error("missing a.step ok variant span");
		}
		expect(okSpan.file).toBe("dir/sub-a.pnet");
		expect(okSpan.line).toBe(9);
		expect(mustSpan(sources.transitions, transitionId("b.pass")).file).toBe("dir/sub-b.pnet");

		expect(
			formatDiagnostic("dir/main.pnet", {
				code: "PA303",
				severity: "error",
				message: "dead",
				span: okSpan,
				details: [],
			}),
		).toBe("dir/sub-a.pnet:9:3: error[PA303]: dead");
	});

	test("supports transitive fusion, self-loop incidence summing, initial marking merge and root glue chains", () => {
		const loopSub = [
			'colour C = "x"',
			"place (p): C",
			"place (q): C",
			"(p) -x-> [t] -x-> (q)",
			'marking initial (p) <- "x"',
			'marking initial (q) <- "x"',
		].join("\n");
		const main = [
			'use a = "./sub-a.pnet"',
			'use b = "./sub-b.pnet"',
			'use c = "./sub-c.pnet"',
			'use l = "./loop.pnet"',
			"fuse a.out = b.ready",
			"fuse c.inbox = a.out",
			"fuse l.p = l.q",
			"fuse l.p = l.p",
			'marking initial (b.ready) <- {"id": 2, "tag": "y"}',
			"(b.done) -x-> [tap] -x-> (c.archived)",
		].join("\n");
		const files = {
			"sub-a.pnet": subA,
			"sub-b.pnet": subB,
			"sub-c.pnet": subC,
			"loop.pnet": loopSub,
		};
		const lowered = mustLower(main, "main.pnet", files);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
		expect(lowered.net.places.map(({ id }) => id)).toContain(placeId("c.inbox"));
		expect(lowered.net.places.map(({ id }) => id)).not.toContain(placeId("a.out"));
		expect(lowered.net.places.map(({ id }) => id)).not.toContain(placeId("b.ready"));
		expect(lowered.sources.fuses.get(placeId("c.inbox"))?.line).toBe(6);
		expect(lowered.sources.fuses.has(placeId("l.p"))).toBe(true);
		expect(mustSpan(lowered.sources.places, placeId("l.p")).line).toBe(7);
		expect(lowered.placeAliases.get(placeId("b.ready"))).toBe(placeId("c.inbox"));
		expect(lowered.placeAliases.get(placeId("a.out"))).toBe(placeId("c.inbox"));
		expect(lowered.initial[placeId("c.inbox")]).toStrictEqual([{ id: 2, tag: "y" }]);
		expect(lowered.initial[placeId("l.p")]).toStrictEqual(["x", "x"]);
		expect(lowered.incidence.get(transitionId("l.t"))?.get(placeId("l.p"))).toBe(0);

		const reflexive = ['colour C = "x"', "place (p): C", "fuse p = p"].join("\n");
		const refLowered = mustLower(reflexive);
		expect(refLowered.sources.fuses.size).toBe(0);
		expect(mustSpan(refLowered.sources.places, placeId("p")).line).toBe(2);
	});

	test("preserves imported invariants across fusion, keeps finals module-local and checks invariant overflow/collisions", () => {
		const child = [
			'colour C = "x"',
			"place (p): C",
			"place (q): C",
			"(p) -x-> [t] -x-> (q)",
			'marking initial (p) <- "x"',
			"final (q)",
			'invariant "kept" (p) + (q) = 1',
		].join("\n");
		const root = ['use a = "./child.pnet"', "fuse a.p = a.q"].join("\n");
		const lowered = mustLower(root, "dir/root.pnet", { "dir/child.pnet": child });
		expect(lowered.finals).toBeUndefined();
		expect(lowered.invariants).toStrictEqual([
			{
				name: "a.kept",
				weights: { "a.p": 2 },
				handlerWeights: {},
				constant: 1,
				span: { start: 100, end: 130, line: 7, column: 1, file: "dir/child.pnet" },
			},
		]);

		const colliding = ['use a = "./child.pnet"', 'invariant "a.kept" (a.p) = 1'].join("\n");
		expect(errorLines(colliding, "dir/root.pnet", { "dir/child.pnet": child })).toStrictEqual([
			'dir/root.pnet:2:1: error[PT201]: invariant "a.kept" is declared twice',
		]);

		const cancelChild = [
			"place (p): UNIT",
			"place (q): UNIT",
			"place (r): UNIT",
			'invariant "safe" 9007199254740991 (p) + (q) - (r) = 0',
		].join("\n");
		const cancelRoot = ['use a = "./c.pnet"', "fuse a.p = a.q", "fuse a.p = a.r"].join("\n");
		expect(mustLower(cancelRoot, "dir/r.pnet", { "dir/c.pnet": cancelChild }).invariants[0]?.weights).toStrictEqual({
			"a.p": 9007199254740991,
		});
		const localCancel = [
			"place (p): UNIT",
			'invariant "a" 9007199254740991 (p) + (p) - (p) = 0',
			'invariant "b" 9007199254740991 (p) - (p) + (p) = 0',
		].join("\n");
		expect(mustLower(localCancel).invariants.map(({ weights }) => weights)).toStrictEqual([
			{ p: 9007199254740991 },
			{ p: 9007199254740991 },
		]);

		const hugeChild = [
			"place (p): UNIT",
			"place (q): UNIT",
			'invariant "big" 9007199254740991 (p) + 2 (q) = 0',
			'invariant "neg" -9007199254740991 (p) - 2 (q) = 0',
		].join("\n");
		const overflowRoot = ["place (bad): Nope", "net one", 'use a = "./huge.pnet"', "fuse a.p = a.q", "net two"].join(
			"\n",
		);
		expect(errorLines(overflowRoot, "dir/root.pnet", { "dir/huge.pnet": hugeChild })).toStrictEqual([
			"dir/root.pnet:1:14: error[PT202]: colour set Nope is not declared",
			"dir/root.pnet:5:5: error[PT201]: the file has a second net line",
			"dir/huge.pnet:3:1: error[PT214]: the weights of place a.p add up to a number beyond ±9007199254740991; write smaller weights",
			"dir/huge.pnet:4:1: error[PT214]: the weights of place a.p add up to a number beyond ±9007199254740991; write smaller weights",
		]);
	});

	test("deduplicates enum colour values so fusion direction never changes CEL binding counts", () => {
		const dupSub = [
			"colour Ten = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 10",
			"place (p): Ten",
			"(p) -x-> [t] -x-> (p)",
		].join("\n");
		const makeRoot = (fuseLine: string): string =>
			[
				'use a = "./dup.pnet"',
				"colour Ten = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10",
				"place (q): Ten",
				"place (r): Ten",
				fuseLine,
				"(q) -w-> [g]",
				"(q) -x-> [g]",
				"(q) -y-> [g]",
				"(q) -z-> [g]",
				"[g] -w-> (r)",
				"guard [g] `w + x + y + z > 0`",
			].join("\n");
		const files = { "dup.pnet": dupSub };
		expect(mustLower(makeRoot("fuse q = a.p"), "main.pnet", files).net.transitions).toHaveLength(2);
		expect(mustLower(makeRoot("fuse a.p = q"), "main.pnet", files).net.transitions).toHaveLength(2);
	});

	test("enforces max token nesting depth of 32 on record colour sets", () => {
		const depth32 = `${"[".repeat(32)}1${"]".repeat(32)}`;
		const depth31 = `${"[".repeat(31)}1${"]".repeat(31)}`;
		const tooDeepRecord = [
			`colour A = ${depth32}`,
			"colour R = { v: A }",
			"place (p): R",
			"marking initial (p) <- 1",
		].join("\n");
		expect(errorLines(tooDeepRecord)).toStrictEqual([
			"f.pnet:2:8: error[PT215]: colour set R nests objects and arrays deeper than the 32 that lowering allows",
		]);

		const okRecord = [
			`colour A = ${depth31}`,
			"colour R = { v: A }",
			"place (in_a): A",
			"place (in_r): R",
			"place (out_r): R",
			'(in_a) -x-> [wrap] -`{"v": x}`-> (in_r)',
			"(in_r) -r-> [h]",
			"handler [h]",
			"  variant ok: -r-> (out_r)",
			`marking initial (in_a) <- ${depth31}`,
		].join("\n");
		const okLowered = mustLower(okRecord);
		expect(netProblems(okLowered.net)).toStrictEqual([]);
		const inR = okLowered.net.places.find(({ id }) => id === placeId("in_r"));
		expect(inR?.colourSet.name).toBe("R");
		expect(inR?.colourSet.contains({ v: 99 })).toBe(false);
	});

	test("supports nested composition, preserves nested uses/fuses/placeAliases and handles POSIX paths", () => {
		const leaf = [
			"place (in): UNIT",
			"place (out): UNIT",
			"(in) -> [work]",
			"handler [work]",
			"  variant ok: -> (out)",
			"marking initial (in) <- ()",
		].join("\n");
		const mid = ['use leaf = "../shared/leaf.pnet"', "place (done): UNIT", "fuse leaf.out = done"].join("\n");
		const top = [
			'use mid = "./sub/mid.pnet"',
			'use abs = "/abs/leaf.pnet"',
			"fuse abs.in = mid.done",
			"(mid.done) -> [tap] -> (tapped)",
			"final (abs.out)",
		].join("\n");
		const files = {
			"root/sub/mid.pnet": mid,
			"root/shared/leaf.pnet": leaf,
			"/abs/leaf.pnet": leaf,
		};
		const lowered = mustLower(top, "root/top.pnet", files);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(lowered.placeAliases.get(placeId("mid.done"))).toBe(placeId("abs.in"));
		expect(lowered.placeAliases.get(placeId("mid.leaf.out"))).toBe(placeId("abs.in"));
		expect(mustSpan(lowered.sources.uses, "mid.leaf").file).toBe("root/sub/mid.pnet");
		expect(mustSpan(lowered.sources.fuses, placeId("abs.in")).line).toBe(3);
		expect(mustSpan(lowered.sources.fuses, placeId("abs.in")).file).toBeUndefined();
		expect(mustSpan(lowered.sources.places, placeId("mid.leaf.in")).file).toBe("root/shared/leaf.pnet");
		expect(lowered.sources.variants.get(transitionId("mid.leaf.work"))?.get("ok")?.file).toBe(
			"root/shared/leaf.pnet",
		);
		expect(mustSpan(lowered.sources.places, placeId("abs.out")).file).toBe("/abs/leaf.pnet");

		const unfusedTop = 'use mid = "./sub/mid.pnet"\n';
		const unfused = mustLower(unfusedTop, "root/top.pnet", files);
		expect(mustSpan(unfused.sources.fuses, placeId("mid.leaf.out")).file).toBe("root/sub/mid.pnet");
		expect(mustSpan(unfused.sources.fuses, placeId("mid.leaf.out")).line).toBe(3);

		const relTop = 'use up = "../../leaf.pnet"\n';
		expect(
			mustSpan(mustLower(relTop, "top.pnet", { "../../leaf.pnet": leaf }).sources.places, placeId("up.in")).file,
		).toBe("../../leaf.pnet");
		const absTop = 'use up = "../../leaf.pnet"\n';
		expect(
			mustSpan(mustLower(absTop, "/top.pnet", { "/leaf.pnet": leaf }).sources.places, placeId("up.in")).file,
		).toBe("/leaf.pnet");
	});

	test("handles deep import cycles, failing diamonds and large diagnostic lists without stack overflow", () => {
		const depth = 2000;
		const deepFiles: Record<string, string> = {};
		for (let i = 0; i < depth; i += 1) {
			const next = (i + 1) % depth;
			deepFiles[`m${String(i)}.pnet`] = `use next = "./m${String(next)}.pnet"\n`;
		}
		expect(errorLines(deepFiles["m0.pnet"] ?? "", "m0.pnet", deepFiles)).toStrictEqual([
			'm1999.pnet:1:1: error[PT217]: cyclic use of "m0.pnet"',
		]);

		const childCycleFiles = {
			"root.pnet": 'use a = "./a.pnet"\n',
			"a.pnet": 'use b = "./b.pnet"\n',
			"b.pnet": 'use a = "./a.pnet"\n',
		};
		expect(errorLines(childCycleFiles["root.pnet"], "root.pnet", childCycleFiles)).toStrictEqual([
			'b.pnet:1:1: error[PT217]: cyclic use of "a.pnet"',
		]);

		const twoBad = {
			"top.pnet": 'use a = "./bad1.pnet"\nuse b = "./bad2.pnet"\n',
			"bad1.pnet": "net\n",
			"bad2.pnet": "net\n",
		};
		expect(errorLines(twoBad["top.pnet"], "top.pnet", twoBad)).toStrictEqual([
			"bad1.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
			"bad2.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
		]);
	});

	test("memoizes imported modules across valid and failing diamonds", () => {
		const countingReader = (
			files: Readonly<Record<string, string>>,
		): { readonly counts: Map<string, number>; readonly readFile: (file: string) => string | undefined } => {
			const counts = new Map<string, number>();
			return {
				counts,
				readFile: (file: string): string | undefined => {
					counts.set(file, (counts.get(file) ?? 0) + 1);
					return files[file];
				},
			};
		};
		const countedErrors = (
			source: string,
			file: string,
			readFile: (name: string) => string | undefined,
		): string[] => {
			const result = readNet(source, { file, readFile });
			return result.ok ? [] : result.error.map((problem) => formatDiagnostic(file, problem));
		};

		const failingDiamond: Record<string, string> = { "d12.pnet": "place (p): Missing\n" };
		for (let i = 0; i < 12; i += 1) {
			failingDiamond[`d${String(i)}.pnet`] =
				`use left = "./d${String(i + 1)}.pnet"\nuse right = "./d${String(i + 1)}.pnet"\n`;
		}
		const failReads = countingReader(failingDiamond);
		expect(countedErrors(failingDiamond["d0.pnet"] ?? "", "d0.pnet", failReads.readFile)).toStrictEqual([
			"d12.pnet:1:12: error[PT202]: colour set Missing is not declared",
		]);
		expect(failReads.counts.get("d12.pnet")).toBe(1);

		const syntaxDiamond = {
			"top.pnet": 'use a = "./bad.pnet"\nuse b = "./bad.pnet"\n',
			"bad.pnet": "net\n",
		};
		const syntaxReads = countingReader(syntaxDiamond);
		expect(countedErrors(syntaxDiamond["top.pnet"], "top.pnet", syntaxReads.readFile)).toStrictEqual([
			"bad.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
		]);
		expect(syntaxReads.counts.get("bad.pnet")).toBe(1);

		const shared = "(p) -> [t] -> (q)\n";
		const side = 'use s = "./shared.pnet"\n';
		const diamond = ['use a = "./a.pnet"', 'use b = "./b.pnet"', "fuse a.s.q = b.s.p"].join("\n");
		const okReads = countingReader({ "a.pnet": side, "b.pnet": side, "shared.pnet": shared });
		const okResult = readNet(diamond, { file: "main.pnet", readFile: okReads.readFile });
		expect(okResult.ok).toBe(true);
		expect(okReads.counts.get("shared.pnet")).toBe(1);
		expect(okResult.ok ? netProblems(okResult.value.net) : ["failed"]).toStrictEqual([]);
	});

	test("handles 130,000 imported diagnostics without call-stack overflow", () => {
		const manyBad = "net\n".repeat(130_000);
		const bigResult = readNet('use big = "./big.pnet"\n', {
			file: "main.pnet",
			readFile: readMap({ "big.pnet": manyBad }),
		});
		expect(bigResult.ok).toBe(false);
		if (!bigResult.ok) {
			expect(bigResult.error).toHaveLength(130_000);
		}
	});

	test.prop([
		fc.integer({ min: 1, max: 3 }),
		fc.integer({ min: 1, max: 2 }),
		fc.integer({ min: 1, max: 2 }),
		fc.boolean(),
	])(
		"composed nets with port fusion have well-formed nets whose firings match the merged incidence matrix",
		(initialCount, produceCount, consumeCount, selfLoop) => {
			const modA = [
				'colour Item = "x" | "y"',
				"place (in_a): Item",
				"place (out_a): Item",
				"(in_a) -i-> [send]",
				"handler [send]",
				`  variant ok: -${String(produceCount)} * i-> (out_a)`,
				`marking initial (in_a) <- ${String(initialCount)} * "x"`,
			].join("\n");
			const modB = [
				'colour Item = "y" | "x"',
				"place (in_b): Item",
				"place (done_b): Item",
				`(in_b) -${String(consumeCount)} * i-> [take] -i-> (done_b)`,
			].join("\n");
			const main = [
				'use a = "./a.pnet"',
				'use b = "./b.pnet"',
				"fuse a.out_a = b.in_b",
				...(selfLoop ? ["fuse a.in_a = b.done_b"] : []),
			].join("\n");
			const lowered = mustLower(main, "main.pnet", { "a.pnet": modA, "b.pnet": modB });
			expect(netProblems(lowered.net)).toStrictEqual([]);
			expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
			let marking: Marking | undefined = lowered.initial;
			for (let step = 0; step < 8 && marking !== undefined; step += 1) {
				marking = stepAndCheckIncidence(lowered, marking, step);
			}
		},
	);

	test("propagates record whyNotIn reasons when fusing an enum colour set with an equivalent record colour set", () => {
		const enumMod = ['colour E = {"id": 1}', "place (p): E", "(p) -x-> [t] -x-> (p)"].join("\n");
		const recMod = ["colour Id = 1", "colour R = { id: Id }", "place (q): R", "(q) -x-> [u] -x-> (q)"].join("\n");
		const main = ['use a = "./e.pnet"', 'use b = "./r.pnet"', "fuse a.p = b.q"].join("\n");
		const lowered = mustLower(main, "main.pnet", { "e.pnet": enumMod, "r.pnet": recMod });
		const place = mustPlace(lowered.net, "a.p");
		expect(lowered.whyNotIn(place.colourSet, { id: 2 })).toBe("field id holds 2, which is not in Id");
	});

	test("supports local fuse statements without use imports", () => {
		const source = [
			'colour C = "a"',
			"place (p): C",
			"place (q): C",
			"fuse p = q",
			"(p) -x-> [t] -x-> (q)",
			'marking initial (q) <- "a"',
		].join("\n");
		const lowered = mustLower(source);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(lowered.net.places.map(({ id }) => id)).toStrictEqual(["p"]);
		expect(lowered.initial).toStrictEqual({ p: ["a"] });
	});

	test("reports use errors: missing readFile, duplicate alias, missing file, cycles and sub-module errors", () => {
		const withUse = 'use a = "./a.pnet"\n';
		expect(errorLines(withUse)).toStrictEqual([
			'f.pnet:1:1: error[PT217]: use a requires reading "./a.pnet"; pass file and readFile to readNet',
		]);
		expect(lowerNet(parseNet(withUse).document).ok).toBe(false);

		const dupAndMissing = ['use a = "./missing.pnet"', 'use a = "./other.pnet"'].join("\n");
		expect(errorLines(dupAndMissing, "dir/main.pnet", {})).toStrictEqual([
			'dir/main.pnet:1:1: error[PT217]: cannot read module "./missing.pnet"',
			"dir/main.pnet:2:5: error[PT201]: alias a is declared twice",
		]);

		const cycleFiles = { "a.pnet": 'use b = "./b.pnet"\n', "b.pnet": 'use a = "./a.pnet"\n' };
		expect(errorLines(cycleFiles["a.pnet"], "a.pnet", cycleFiles)).toStrictEqual([
			'b.pnet:1:1: error[PT217]: cyclic use of "a.pnet"',
		]);

		const badSubFiles = { "dir/syntax.pnet": "net\n", "dir/lower.pnet": "place (p): Missing\n" };
		const badRoot = ['use s = "./syntax.pnet"', 'use l = "./lower.pnet"'].join("\n");
		expect(errorLines(badRoot, "dir/main.pnet", badSubFiles)).toStrictEqual([
			"dir/syntax.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
			"dir/lower.pnet:1:12: error[PT202]: colour set Missing is not declared",
		]);
	});

	test("reports fuse errors for unknown places and incompatible colour sets", () => {
		const fuseBad = [
			'colour Small = "a"',
			'colour Big = "a" | "b"',
			"place (s): Small",
			"place (b): Big",
			"place (u): Nope",
			"fuse s = b",
			"fuse s = missing",
			"fuse missing = b",
			"fuse s = u",
			"fuse u = b",
		].join("\n");
		expect(errorLines(fuseBad)).toStrictEqual([
			"f.pnet:5:12: error[PT202]: colour set Nope is not declared",
			"f.pnet:6:1: error[PT218]: cannot fuse s (Small) with b (Big): their colour sets do not hold the same tokens",
			"f.pnet:7:10: error[PT208]: place missing is not in the net",
			"f.pnet:8:6: error[PT208]: place missing is not in the net",
		]);

		const plain = readNet("(a) -> [t] -> (b)\n", { file: "plain.pnet", readFile: readMap({}) });
		expect(plain.ok).toBe(true);
	});

	test("preserves child colour equivalences across nested and diamond fusion and keeps handler variant values UNIT", () => {
		const childSub = (fuseLine: string): string =>
			[
				"colour Q = null",
				"place (p): UNIT",
				"place (q): Q",
				fuseLine,
				"(p) -> [h]",
				"handler [h]",
				"  variant ok: -> (q)",
			].join("\n");
		const parent = ['use a = "./sub.pnet"', "(a.p) -x-> [g] -x-> (out)"].join("\n");
		const unitColour = mustPlace(mustLower("(u) -> [t] -> (u)\n").net, "u").colourSet;
		for (const fuseLine of ["fuse q = p", "fuse p = q"]) {
			const lowered = mustLower(parent, "root.pnet", { "sub.pnet": childSub(fuseLine) });
			expect(netProblems(lowered.net)).toStrictEqual([]);
			expect(lowered.handlers[0]?.variants.ok?.value).toBe(unitColour);
		}

		const shared = ["colour S = null", "place (p): UNIT", "place (q): S", "fuse q = p"].join("\n");
		const left = ['use s = "./shared.pnet"', "colour L = null", "place (l): L", "fuse l = s.p"].join("\n");
		const right = ['use s = "./shared.pnet"', "colour R = null", "place (r): R", "fuse r = s.p"].join("\n");
		const top = [
			'use a = "./left.pnet"',
			'use b = "./right.pnet"',
			"(a.l) -x-> [g] -x-> (b.r)",
			"(b.r) -y-> [h] -y-> (out)",
		].join("\n");
		const diamond = mustLower(top, "top.pnet", {
			"shared.pnet": shared,
			"left.pnet": left,
			"right.pnet": right,
		});
		expect(netProblems(diamond.net)).toStrictEqual([]);
	});

	test("enforces max token nesting depth of 32 on programmatic lowerNet enumerations", () => {
		const nest = (levels: number): Token => {
			let value: Token = 1;
			for (let i = 0; i < levels; i += 1) {
				value = [value];
			}
			return value;
		};
		const makeDag = (levels: number): Token => {
			let value: Token = 1;
			for (let i = 0; i < levels; i += 1) {
				value = [value, value];
			}
			return value;
		};
		const span: Span = { start: 0, end: 1, line: 1, column: 1 };
		const makeDoc = (name: string, token: Token, withBadMarking: boolean): NetDocument => ({
			statements: [
				{ kind: "colour", name: { text: name, span }, values: [{ token, span }], span },
				{ kind: "place", place: { text: "p", span }, colour: { text: name, span }, span },
				...(withBadMarking
					? [
							{
								kind: "marking" as const,
								place: { text: "p", span },
								tokens: [{ count: 1, value: { kind: "token" as const, token: 1 }, span }],
								span,
							},
						]
					: []),
			],
		});
		const loweredErrors = (token: Token): string[] => {
			const res = lowerNet(makeDoc("Deep", token, true));
			return res.ok ? [] : res.error.map((problem) => formatDiagnostic("f.pnet", problem));
		};
		const shared30 = nest(30);
		const deepCases: readonly Token[] = [
			nest(33),
			nest(10_000),
			makeDag(35),
			[nest(32), nest(31)],
			[nest(31), nest(32)],
			[nest(34), makeDag(31)],
			[makeDag(31), nest(34)],
			[[[shared30]], shared30],
			[shared30, [[shared30]]],
		];
		for (const token of deepCases) {
			expect(loweredErrors(token)).toStrictEqual([
				"f.pnet:1:1: error[PT215]: colour set Deep nests objects and arrays deeper than the 32 that lowering allows",
			]);
		}
		const okDepth = lowerNet(makeDoc("Ok", [nest(31), null], false));
		expect(okDepth.ok).toBe(true);
		const place = okDepth.ok ? mustPlace(okDepth.value.net, "p") : undefined;
		expect(place?.colourSet.name).toBe("Ok");
		expect(place?.colourSet.contains(1)).toBe(false);
	});

	test("compares DAG-shared record colour sets and structural token sets without string explosion", () => {
		const dagLines = ["colour C0 = 1", "colour D0 = 1"];
		for (let i = 1; i <= 26; i += 1) {
			dagLines.push(`colour C${String(i)} = { x: C${String(i - 1)}, y: C${String(i - 1)} }`);
			dagLines.push(`colour D${String(i)} = { y: D${String(i - 1)}, x: D${String(i - 1)} }`);
		}
		dagLines.push("place (p): C26", "place (q): D26", "fuse p = q");
		expect(netProblems(mustLower(dagLines.join("\n")).net)).toStrictEqual([]);

		const equalStruct = [
			'colour A1 = [1, 2] | {"a": 1, "b": 2}',
			'colour B1 = {"b": 2, "a": 1} | [1, 2]',
			"place (a): A1",
			"place (b): B1",
			"fuse a = b",
		].join("\n");
		expect(netProblems(mustLower(equalStruct).net)).toStrictEqual([]);

		const unequalCases = [
			["colour A = 1 | 2", "colour B = 1 | 3", "place (a): A", "place (b): B", "fuse a = b"],
			["colour A = [1]", "colour B = [2]", "place (a): A", "place (b): B", "fuse a = b"],
			["colour A = [1]", 'colour B = {"0": 1}', "place (a): A", "place (b): B", "fuse a = b"],
			["colour A = []", "colour B = {}", "place (a): A", "place (b): B", "fuse a = b"],
			['colour A = {"a": 1}', 'colour B = {"a": 2}', "place (a): A", "place (b): B", "fuse a = b"],
		];
		for (const lines of unequalCases) {
			expect(errorLines(lines.join("\n"))).toStrictEqual([
				"f.pnet:5:1: error[PT218]: cannot fuse a (A) with b (B): their colour sets do not hold the same tokens",
			]);
		}
	});

	test("lowers a handler with many variants without stack overflow or quadratic duplicate checks", () => {
		const lines = ["(in) -> [work]", "handler [work]"];
		for (let i = 0; i < 2000; i += 1) {
			lines.push(`  variant v${String(i)}: -> (out)`);
		}
		const lowered = mustLower(lines.join("\n"));
		expect(lowered.handlers).toHaveLength(1);
		expect(Object.keys(lowered.handlers[0]?.variants ?? {})).toHaveLength(2000);
	});

	test("caches missing module reads and groups loader diagnostics by file", () => {
		const counts = new Map<string, number>();
		const files: Readonly<Record<string, string>> = { "bad.pnet": "net\n" };
		const readFile: ReadNetFile = (file) => {
			counts.set(file, (counts.get(file) ?? 0) + 1);
			return files[file];
		};
		const source = ['use a = "./gone.pnet"', 'use b = "./bad.pnet"', 'use c = "./gone.pnet"'].join("\n");
		const result = readNet(source, { file: "top.pnet", readFile });
		expect(result.ok ? [] : result.error.map((problem) => formatDiagnostic("top.pnet", problem))).toStrictEqual([
			'top.pnet:1:1: error[PT217]: cannot read module "./gone.pnet"',
			'top.pnet:3:1: error[PT217]: cannot read module "./gone.pnet"',
			"bad.pnet:1:4: error[PT103]: expected the name of the net, found the end of the line",
		]);
		expect(counts.get("gone.pnet")).toBe(1);
	});

	test("prefixes handler weights of sub-module invariants during use composition", () => {
		const sub = [
			"net worker",
			"(ready) -> [run]",
			"handler [run]",
			"  variant ok: -> (done)",
			"marking initial (ready) <- ()",
			'invariant "conserved" (ready) + [run] + (done) = 1',
		].join("\n");
		const parent = 'net top\nuse sub = "./sub.pnet"\n';
		const lowered = mustLower(parent, "top.pnet", { "sub.pnet": sub });
		expect(lowered.invariants).toHaveLength(1);
		expect(lowered.invariants[0]?.handlerWeights).toStrictEqual({ [transitionId("sub.run")]: 1 });
	});
});
