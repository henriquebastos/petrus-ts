import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { Binding, Marking, Net, Place, Token, Transition } from "@petrus/petri-net";
import {
	enabledElements,
	fire,
	markingProblems,
	netProblems,
	placeId,
	tokensAt,
	transitionId,
} from "@petrus/petri-net";
import type { HandlerSpec, HandlerVariant, LoweredNet, NetDocument, ReadNetFile, Span } from "../src/index.ts";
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

function mustVariant(handler: HandlerSpec, name: string): HandlerVariant {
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
	const fired = fire(transition, binding, marking);
	if (!fired.ok) {
		throw new Error(`${name} does not fire`);
	}
	return fired.value;
}

function readMap(files: Readonly<Record<string, string>>): ReadNetFile {
	return (path) => files[path];
}

function stepAndCheckIncidence(lowered: LoweredNet, marking: Marking, step: number): Marking | undefined {
	const enabled = enabledElements(lowered.analysisNet, marking);
	const element = enabled[step % Math.max(enabled.length, 1)];
	if (element === undefined) {
		return undefined;
	}
	const next = fireNamed(lowered.analysisNet, element.transition, element.binding, marking);
	const column = lowered.incidence.get(element.transition);
	for (const { id } of lowered.analysisNet.places) {
		expect(tokensAt(next, id).length - tokensAt(marking, id).length).toBe(column?.get(id) ?? 0);
	}
	return next;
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
		'invariant "one holder" (mutex) + (work:busy) = 1',
		'invariant "all processes" (waiting) + (work:busy) + (done) + (failed) = 2',
	].join("\n");

	test("lowers handler [t] into a pure base net and handler specs", () => {
		const lowered = mustLower(mutexHandler);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
		expect(lowered.net.places.map(({ id }) => id)).toStrictEqual(["waiting", "mutex", "done", "failed"]);
		expect(lowered.net.transitions).toStrictEqual([]);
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

	test("projects handler [t] into a closed 2PL analysisNet and exact incidence matrix", () => {
		const lowered = mustLower(mutexHandler);
		expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
		expect(markingProblems(lowered.analysisNet, lowered.initial)).toStrictEqual([]);
		expect(lowered.analysisNet.places.map(({ id }) => id)).toStrictEqual([
			"waiting",
			"mutex",
			"done",
			"failed",
			"work:busy",
		]);
		expect(lowered.analysisNet.transitions.map(({ id }) => id)).toStrictEqual(["work", "work:ok", "work:err"]);

		const m1 = fireNamed(lowered.analysisNet, "work", { p: "p1", l: "lock" }, lowered.initial);
		expect(m1).toStrictEqual({ waiting: ["p2"], "work:busy": [{ p: "p1", l: "lock" }] });
		const m2 = fireNamed(lowered.analysisNet, "work:ok", { busy: { p: "p1", l: "lock" } }, m1);
		expect(m2).toStrictEqual({ waiting: ["p2"], done: ["p1"], mutex: ["lock"] });
		const m3 = fireNamed(lowered.analysisNet, "work", { p: "p2", l: "lock" }, m2);
		const m4 = fireNamed(lowered.analysisNet, "work:err", { busy: { p: "p2", l: "lock" } }, m3);
		expect(m4).toStrictEqual({ done: ["p1"], failed: ["p2"], mutex: ["lock"] });

		expect(lowered.incidence.get(transitionId("work"))).toStrictEqual(
			new Map([
				[placeId("waiting"), -1],
				[placeId("mutex"), -1],
				[placeId("work:busy"), 1],
			]),
		);
		expect(lowered.incidence.get(transitionId("work:ok"))).toStrictEqual(
			new Map([
				[placeId("done"), 1],
				[placeId("mutex"), 1],
				[placeId("work:busy"), -1],
			]),
		);
		expect(lowered.incidence.get(transitionId("work:err"))).toStrictEqual(
			new Map([
				[placeId("failed"), 1],
				[placeId("mutex"), 1],
				[placeId("work:busy"), -1],
			]),
		);
		expect(lowered.invariants[0]?.weights).toStrictEqual({ mutex: 1, "work:busy": 1 });
	});

	test("points handler start, busy place and variant transitions at their declaration spans", () => {
		const { sources } = mustLower(mutexHandler);
		const at = (span: Span | undefined): readonly [string, number, number] | undefined =>
			span === undefined ? undefined : [mutexHandler.slice(span.start, span.end), span.line, span.column];
		expect(at(sources.places.get(placeId("work:busy")))).toStrictEqual(["handler [work]", 11, 1]);
		expect(at(sources.transitions.get(transitionId("work")))).toStrictEqual(["handler [work]", 11, 1]);
		expect(at(sources.transitions.get(transitionId("work:ok")))).toStrictEqual([
			"variant ok: -p-> (done), -l-> (mutex)",
			12,
			3,
		]);
		expect(at(sources.transitions.get(transitionId("work:err")))).toStrictEqual([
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
		expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
		expect(lowered.analysisNet.transitions.map(({ id }) => id)).toContain(transitionId("prep"));
		expect(lowered.analysisNet.transitions.map(({ id }) => id)).toContain(transitionId("tick"));
		const prepped = fireNamed(lowered.analysisNet, "prep", { n: 1 }, lowered.initial);
		const busyBump = fireNamed(lowered.analysisNet, "bump", { n: 1 }, prepped);
		expect(fireNamed(lowered.analysisNet, "bump:ok", { busy: { n: 1 } }, busyBump)).toStrictEqual({
			out_m: [2],
			ready: [null],
		});
		expect(fireNamed(lowered.analysisNet, "bump:drop", { busy: { n: 1 } }, busyBump)).toStrictEqual({
			ready: [null],
		});
		const busyPing = fireNamed(lowered.analysisNet, "ping", {}, prepped);
		expect(busyPing).toStrictEqual({ in_n: [1], "ping:busy": [{}] });
		expect(fireNamed(lowered.analysisNet, "ping:ok", { busy: {} }, busyPing)).toStrictEqual({
			in_n: [1],
			pong: [null],
		});
		const ticked = fireNamed(lowered.analysisNet, "tick", {}, lowered.initial);
		expect(fireNamed(lowered.analysisNet, "tick:ok", { busy: {} }, ticked)).toStrictEqual({
			start: [1],
			ready: [null],
			ticks: [null],
		});
		expect(mustPlace(lowered.analysisNet, "pong").colourSet.name).toBe("UNIT");
		expect(lowered.incidence.get(transitionId("bump:drop"))).toStrictEqual(new Map([[placeId("bump:busy"), -1]]));
	});

	test("validates busy binding colour set and throws TypeError when an end receives a non-binding", () => {
		const lowered = mustLower(mutexHandler);
		const busy = mustPlace(lowered.analysisNet, "work:busy");
		expect(busy.colourSet.name).toBe("work binding");
		expect(busy.colourSet.contains({ p: "p1", l: "lock" })).toBe(true);
		expect(busy.colourSet.contains(null)).toBe(false);
		expect(busy.colourSet.contains("p1")).toBe(false);
		expect(busy.colourSet.contains(["p1"])).toBe(false);
		expect(busy.colourSet.contains({ p: "p1" })).toBe(false);
		expect(busy.colourSet.contains({ p: "p1", wrong: "lock" })).toBe(false);
		expect(busy.colourSet.contains({ p: "bad", l: "lock" })).toBe(false);

		const end = mustTransition(lowered.analysisNet, "work:ok");
		const firstOutput = end.outputs[0];
		if (firstOutput === undefined) {
			throw new Error("missing output arc");
		}
		expect(end.guard({ busy: { p: "p1", l: "lock" } })).toBe(true);
		expect(() => firstOutput.expression({ busy: "not-a-binding" })).toThrow(
			new TypeError("work: busy token is not a binding"),
		);
		expect(() => firstOutput.expression({})).toThrow(new TypeError("work: busy token is not a binding"));
	});

	test("enforces the handler guard on the busy place colour set and busy unpacking", () => {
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
		const busy = mustPlace(lowered.analysisNet, "div:busy");
		expect(busy.colourSet.contains({ x: 1 })).toBe(true);
		expect(busy.colourSet.contains({ x: 0 })).toBe(false);
		const end = mustTransition(lowered.analysisNet, "div:ok");
		const firstOutput = end.outputs[0];
		if (firstOutput === undefined) {
			throw new Error("missing output arc");
		}
		expect(() => firstOutput.expression({ busy: { x: 0 } })).toThrow(
			new TypeError("div: busy token is not a binding"),
		);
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
			"f.pnet:9:16: error[PT205]: variable y is on no input arc of h, so no binding gives it a value",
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

	test("plain nets keep analysisNet identical to net and empty handlers", () => {
		const lowered = mustLower("(a) -> [t] -> (b)\n");
		expect(lowered.handlers).toStrictEqual([]);
		expect(lowered.analysisNet).toBe(lowered.net);
	});

	test("printNet round-trips handler, variant, use and fuse statements", () => {
		const source = [
			"net composed",
			'use a = "./a.pnet"',
			"fuse a.out = b.in",
			"(in) -x-> [work]",
			"handler [work]",
			"variant ok: -x-> (out), -> (done)",
			"variant lost:",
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
	])(
		"generated handler nets lower to well-formed nets whose analysisNet firings match the incidence matrix",
		(withGuard, initialCount, okCount, errCount) => {
			const lines = [
				'colour Item = "a" | "b"',
				"place (in_p): Item",
				"place (ok_p): Item",
				"place (err_p): Item",
				"(in_p) -x-> [h]",
				...(withGuard ? ['guard [h] `x == "a"`'] : []),
				"handler [h]",
				`  variant ok: -${String(okCount)} * x-> (ok_p)`,
				errCount === 0 ? "  variant err:" : `  variant err: -${String(errCount)} * x-> (err_p)`,
				`marking initial (in_p) <- ${String(initialCount)} * "a", "b"`,
			];
			const lowered = mustLower(lines.join("\n"));
			expect(netProblems(lowered.net)).toStrictEqual([]);
			expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
			expect(markingProblems(lowered.analysisNet, lowered.initial)).toStrictEqual([]);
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
		'invariant "flow" (a.in) + (a.step:busy) + (a.out) + (b.mid) + (b.done) = 1',
		'invariant "via alias" (a.in) + (a.step:busy) + (b.ready) + (b.mid) + (b.done) = 1',
	].join("\n");

	const pipelineFiles = { "dir/sub-a.pnet": subA, "dir/sub-b.pnet": subB };

	test("composes modules via port fusion, verifies ColourSet equivalence and fires end to end", () => {
		const lowered = mustLower(pipelineMain, "dir/main.pnet", pipelineFiles);
		expect(netProblems(lowered.net)).toStrictEqual([]);
		expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
		expect(markingProblems(lowered.net, lowered.initial)).toStrictEqual([]);
		expect(markingProblems(lowered.analysisNet, lowered.initial)).toStrictEqual([]);

		expect(lowered.net.places.map(({ id }) => id)).toStrictEqual(["a.in", "a.out", "b.mid", "b.done"]);
		expect(lowered.analysisNet.places.map(({ id }) => id)).toStrictEqual([
			"a.in",
			"a.out",
			"b.mid",
			"b.done",
			"a.step:busy",
		]);
		expect(lowered.net.transitions.map(({ id }) => id)).toStrictEqual(["b.pass", "b.pair", "b.finish"]);
		expect(lowered.handlers.map(({ id }) => id)).toStrictEqual(["a.step"]);
		expect(lowered.analysisNet.transitions.map(({ id }) => id)).toStrictEqual([
			"a.step",
			"a.step:ok",
			"b.pass",
			"b.pair",
			"b.finish",
		]);

		const aOut = mustPlace(lowered.net, "a.out");
		const bMid = mustPlace(lowered.net, "b.mid");
		expect(aOut.colourSet).toBe(bMid.colourSet);
		expect(mustPlace(lowered.analysisNet, "a.step:busy").colourSet.name).toBe("a.step binding");
		expect(lowered.whyNotIn(aOut.colourSet, { id: 9, tag: "x" })).toBe("field id holds 9, which is not in Id");
		const handler = lowered.handlers[0];
		if (handler === undefined) {
			throw new Error("missing handler");
		}
		expect(mustVariant(handler, "ok").outputs[0]?.place).toBe(aOut);
		expect(lowered.incidence.get(transitionId("a.step"))).toStrictEqual(
			new Map([
				[placeId("a.in"), -1],
				[placeId("a.step:busy"), 1],
			]),
		);
		expect(lowered.incidence.get(transitionId("b.pass"))).toStrictEqual(
			new Map([
				[placeId("a.out"), -1],
				[placeId("b.mid"), 1],
			]),
		);

		const token = { id: 1, tag: "x" };
		const m1 = fireNamed(lowered.analysisNet, "a.step", { i: token }, lowered.initial);
		const m2 = fireNamed(lowered.analysisNet, "a.step:ok", { busy: { i: token } }, m1);
		const m3 = fireNamed(lowered.analysisNet, "b.pass", { p: token }, m2);
		const m4 = fireNamed(lowered.analysisNet, "b.finish", { p: token }, m3);
		expect(m4).toStrictEqual({ "b.done": [token] });
		expect(lowered.invariants[1]?.weights).toStrictEqual({
			"a.in": 1,
			"a.step:busy": 1,
			"a.out": 1,
			"b.mid": 1,
			"b.done": 1,
		});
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
		expect(mustSpan(sources.places, placeId("a.step:busy")).file).toBe("dir/sub-a.pnet");
		expect(mustSpan(sources.places, placeId("a.step:busy")).line).toBe(8);
		expect(mustSpan(sources.transitions, transitionId("a.step:ok")).file).toBe("dir/sub-a.pnet");
		expect(mustSpan(sources.transitions, transitionId("a.step:ok")).line).toBe(9);
		expect(mustSpan(sources.transitions, transitionId("b.pass")).file).toBe("dir/sub-b.pnet");

		const subSpan = mustSpan(sources.transitions, transitionId("a.step:ok"));
		expect(
			formatDiagnostic("dir/main.pnet", {
				code: "PA303",
				severity: "error",
				message: "dead",
				span: subSpan,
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
		expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
		expect(markingProblems(lowered.analysisNet, lowered.initial)).toStrictEqual([]);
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
		expect(netProblems(okLowered.analysisNet)).toStrictEqual([]);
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
		expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
		expect(lowered.placeAliases.get(placeId("mid.done"))).toBe(placeId("abs.in"));
		expect(lowered.placeAliases.get(placeId("mid.leaf.out"))).toBe(placeId("abs.in"));
		expect(mustSpan(lowered.sources.uses, "mid.leaf").file).toBe("root/sub/mid.pnet");
		expect(mustSpan(lowered.sources.fuses, placeId("abs.in")).line).toBe(3);
		expect(mustSpan(lowered.sources.fuses, placeId("abs.in")).file).toBeUndefined();
		expect(mustSpan(lowered.sources.places, placeId("mid.leaf.in")).file).toBe("root/shared/leaf.pnet");
		expect(mustSpan(lowered.sources.transitions, transitionId("mid.leaf.work:ok")).file).toBe(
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
			expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
			expect(markingProblems(lowered.analysisNet, lowered.initial)).toStrictEqual([]);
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
			expect(netProblems(lowered.analysisNet)).toStrictEqual([]);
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
		expect(netProblems(diamond.analysisNet)).toStrictEqual([]);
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
		expect(lowered.analysisNet.transitions).toHaveLength(2001);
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
});
