import { describe, expect, test } from "vitest";
import { createAnalysisContext } from "@petrus/net-analysis";
import type { DeclaredInvariant, LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import { placeId, transitionId } from "@petrus/petri-net";
import type { CheckContext, CheckRule } from "../src/index.ts";
import {
	boundednessRule,
	checkLoweredNet,
	checkNet,
	createCheckContext,
	deadlockFreedomRule,
	defaultCheckRules,
	formatReport,
	minimalSemiflowsRule,
	netCheckCommand,
	noDeadTransitionsRule,
	placeInvariantsRule,
} from "../src/index.ts";

const lockSource = `net lock
(waiting) -> [enter] -> (busy) -> [leave] -> (done)
(mutex) -> [enter]
[leave] -> (mutex)
marking initial (waiting) <- ()
marking initial (mutex) <- ()
final (done) + (mutex)
invariant "one lock" (mutex) + (busy) = 1
`;

describe("composable check rules", () => {
	test("exposes PA301-PA305 as independent rules in defaultCheckRules", () => {
		expect(defaultCheckRules.map(({ id, code }) => ({ id, code }))).toStrictEqual([
			{ id: "boundedness", code: "PA301" },
			{ id: "deadlock-freedom", code: "PA302" },
			{ id: "no-dead-transitions", code: "PA303" },
			{ id: "place-invariants", code: "PA304" },
			{ id: "minimal-semiflows", code: "PA305" },
		]);
		expect(defaultCheckRules).toStrictEqual([
			boundednessRule,
			deadlockFreedomRule,
			noDeadTransitionsRule,
			placeInvariantsRule,
			minimalSemiflowsRule,
		]);
	});

	test("runs a structural subset without triggering state-space exploration", () => {
		// maxStates: 0 would throw RangeError if any rule called exploreStateSpace.
		const report = checkNet(lockSource, {
			maxStates: 0,
			rules: [placeInvariantsRule, minimalSemiflowsRule],
		});
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ code, severity, proof }) => ({ code, severity, proof }))).toStrictEqual([
			{ code: "PA304", severity: "note", proof: "structural" },
			{ code: "PA305", severity: "note", proof: "structural" },
		]);
	});

	test("composes custom mathematical rules sharing the lazy state space", () => {
		const seenSpaces: unknown[] = [];
		const stateCountRule: CheckRule = {
			id: "state-count",
			code: "PA901",
			check: (context) => {
				const space = context.analysis.stateSpace();
				seenSpaces.push(space);
				return [
					{
						code: "PA901",
						severity: "note",
						message: `explored ${String(space.markings.length)} states`,
						span: context.lowered.sources.net,
						details: [],
					},
				];
			},
		};
		const secondObserverRule: CheckRule = {
			id: "second-observer",
			code: "PA903",
			check: (context) => {
				seenSpaces.push(context.analysis.stateSpace());
				return [];
			},
		};
		const failingRule: CheckRule = {
			id: "custom-error",
			code: "PA902",
			check: (context) => [
				{
					code: "PA902",
					severity: "error",
					message: "custom error",
					span: context.lowered.sources.net,
					details: [],
				},
			],
		};

		const okReport = checkNet(lockSource, {
			maxStates: 100,
			rules: [boundednessRule, stateCountRule, secondObserverRule],
		});
		expect(okReport.passed).toBe(true);
		expect(seenSpaces).toHaveLength(2);
		expect(seenSpaces[0]).toBe(seenSpaces[1]);
		expect(okReport.diagnostics.map(({ code, message }) => ({ code, message }))).toStrictEqual([
			{ code: "PA301", message: "the net is bounded (proved on the state space)" },
			{ code: "PA901", message: "explored 3 states" },
		]);

		// Non-PA301 errors do not annotate warnings as unbounded.
		const partialWithCustomError = checkNet(lockSource, {
			maxStates: 1,
			rules: [boundednessRule, deadlockFreedomRule, failingRule],
		});
		expect(partialWithCustomError.passed).toBe(false);
		const warning = partialWithCustomError.diagnostics.find(({ code }) => code === "PA302");
		expect(warning?.severity).toBe("warning");
		expect(warning?.message).not.toContain("the net is unbounded");
		expect(warning?.details).toStrictEqual([]);
	});

	test("appends the unboundedness suffix only to built-in state-space warnings when boundednessRule refutes", () => {
		const fakePa301Rule: CheckRule = {
			id: "fake-pa301",
			code: "PA301",
			check: (context) => [
				{
					code: "PA301",
					severity: "error",
					message: "custom error pretending to be PA301",
					span: context.lowered.sources.net,
					details: [],
				},
			],
		};
		const spoofed = checkNet(lockSource, { maxStates: 1, rules: [fakePa301Rule, deadlockFreedomRule] });
		const spoofedPa302 = spoofed.diagnostics.find(({ code }) => code === "PA302");
		expect(spoofedPa302?.severity).toBe("warning");
		expect(spoofedPa302?.message).not.toContain("the net is unbounded");
	});

	test("leaves custom PA302 warnings untouched on an unbounded net while annotating built-in PA304 warnings", () => {
		const customPa302WarningRule: CheckRule = {
			id: "custom-warning",
			code: "PA302",
			check: (context) => [
				{
					code: "PA302",
					severity: "warning",
					message: "custom warning",
					span: context.lowered.sources.net,
					details: [],
				},
			],
		};
		const unboundedWithNonStructuralInv = [
			"(on) -> [tick] -> (on)",
			"[tick] -> (count)",
			"(dead_p) -> [ghost] -> (on)",
			"marking initial (on) <- ()",
			'invariant "on" (on) = 1',
		].join("\n");
		const unboundedReport = checkNet(unboundedWithNonStructuralInv, {
			maxStates: 5,
			rules: [boundednessRule, placeInvariantsRule, customPa302WarningRule],
		});
		const pa304 = unboundedReport.diagnostics.find(({ code }) => code === "PA304");
		const customPa302 = unboundedReport.diagnostics.find(({ code }) => code === "PA302");
		expect(pa304?.severity).toBe("warning");
		expect(pa304?.message).toContain("; the net is unbounded, so a larger limit cannot complete it");
		expect(customPa302?.severity).toBe("warning");
		expect(customPa302?.message).toBe("custom warning");
	});

	test("omits PA305 pasteable invariant suggestions whose weights or constant exceed Number.MAX_SAFE_INTEGER", () => {
		// Exact maxSafe constant (9007199254740991) parses and is suggested; maxSafe + 1 is omitted.
		const chain3 = [
			"(p0) -10000 * ()-> [t0] -> (p1)",
			"(p1) -10000 * ()-> [t1] -> (p2)",
			"(p2) -10000 * ()-> [t2] -> (p3)",
			"marking initial (p3) <- 9007 * ()",
			"marking initial (p2) <- 1992 * ()",
			"marking initial (p1) <- 5474 * ()",
		];
		const atMaxConstant = [...chain3, "marking initial (p0) <- 991 * ()"].join("\n");
		const atMaxNotes = checkNet(atMaxConstant, { maxStates: 1, rules: [minimalSemiflowsRule] }).diagnostics;
		expect(atMaxNotes).toHaveLength(1);
		const suggestedLine = atMaxNotes[0]?.details[0] ?? "";
		expect(suggestedLine).toContain("= 9007199254740991");
		expect(readNet(`${atMaxConstant}\n${suggestedLine}\n`).ok).toBe(true);

		const overMaxConstant = [...chain3, "marking initial (p0) <- 992 * ()"].join("\n");
		expect(checkNet(overMaxConstant, { maxStates: 1, rules: [minimalSemiflowsRule] }).diagnostics).toStrictEqual([]);

		// Semiflow with weight > maxSafe (10^16) is omitted; exact maxSafe weight is suggested.
		const overMaxWeight = [
			"(p0) -10000 * ()-> [t0] -> (p1)",
			"(p1) -10000 * ()-> [t1] -> (p2)",
			"(p2) -10000 * ()-> [t2] -> (p3)",
			"(p3) -10000 * ()-> [t3] -> (p4)",
		].join("\n");
		expect(checkNet(overMaxWeight, { maxStates: 1, rules: [minimalSemiflowsRule] }).diagnostics).toStrictEqual([]);

		const base = readNet("(a) -> [t] -> (b)\n");
		expect(base.ok).toBe(true);
		if (!base.ok) {
			return;
		}
		const a = placeId("a");
		const b = placeId("b");
		const exactMaxWeightContext: CheckContext = {
			lowered: base.value,
			analysis: createAnalysisContext({
				net: base.value.net,
				initial: {},
				incidence: {
					places: [a, b],
					changes: new Map([
						[
							transitionId("t"),
							new Map([
								[a, -1],
								[b, Number.MAX_SAFE_INTEGER],
							]),
						],
					]),
				},
			}),
			netFile: undefined,
		};
		expect(minimalSemiflowsRule.check(exactMaxWeightContext)[0]?.details).toStrictEqual([
			'invariant "a + b" 9007199254740991 (a) + (b) = 0',
		]);
	});

	test("checkLoweredNet and createCheckContext match checkNet and handle contexts without incidence", () => {
		const read = readNet(lockSource);
		expect(read.ok).toBe(true);
		if (!read.ok) {
			return;
		}
		expect(checkLoweredNet(read.value, { maxStates: 100 })).toStrictEqual(checkNet(lockSource, { maxStates: 100 }));

		const context = createCheckContext(read.value, { maxStates: 100, netFile: "lock.pnet" });
		expect(context.netFile).toBe("lock.pnet");
		expect(context.analysis.stateSpace()).toBe(context.analysis.stateSpace());

		// Without incidence, PA304 omits the structural suffix and PA305 reports missing incidence.
		const noIncidence: CheckContext = {
			lowered: read.value,
			analysis: createAnalysisContext({
				net: read.value.net,
				initial: read.value.initial,
				finals: read.value.finals,
				invariants: read.value.invariants,
				maxStates: 1,
			}),
			netFile: undefined,
		};
		const invFindings = placeInvariantsRule.check(noIncidence);
		expect(invFindings).toStrictEqual([
			{
				code: "PA304",
				severity: "warning",
				message:
					'cannot decide invariant "one lock": the search stopped at its limit of 1 states before it found every reachable marking',
				span: read.value.invariants[0]?.span,
				details: [],
			},
		]);
		const semiflowFindings = minimalSemiflowsRule.check(noIncidence);
		expect(semiflowFindings).toStrictEqual([
			{
				code: "PA305",
				severity: "note",
				message: "cannot list the invariants of the net: no incidence matrix is available",
				span: read.value.sources.net,
				details: [],
			},
		]);
	});

	test("snapshots lowered.initial and lowered.invariants in createCheckContext so mutations cannot break consistency", () => {
		const read = readNet(lockSource);
		if (!read.ok) {
			throw new Error("expected lockSource to read");
		}
		const [firstInvariant] = read.value.invariants;
		if (firstInvariant === undefined) {
			throw new Error("expected invariant");
		}
		expectSnappedCheckContext(read.value, firstInvariant);
	});

	test("preserves record ColourSet identity on handler nets for whyNotIn", () => {
		const recordHandler = [
			"colour Id = 1 | 2",
			"colour Item = { id: Id }",
			"place (inbox): Item",
			"place (done): Item",
			"(inbox) -item-> [work]",
			"handler [work]",
			"  variant ok: -item-> (done)",
			'marking initial (inbox) <- {"id": 1}',
		].join("\n");
		const parsedRecord = readNet(recordHandler);
		if (!parsedRecord.ok) {
			throw new Error("expected recordHandler to read");
		}
		const recordCtx = createCheckContext(parsedRecord.value, { maxStates: 100 });
		const inboxPlace = recordCtx.lowered.net.places.find(({ id }) => id === placeId("inbox"));
		expect(inboxPlace).toBeDefined();
		if (inboxPlace !== undefined) {
			expect(recordCtx.lowered.whyNotIn(inboxPlace.colourSet, { id: 99 })).toContain("id");
		}
	});
});

describe("handlers and composed nets", () => {
	const handlerLock = `net handler_lock
colour Process = "p1" | "p2"
colour Lock = "lock"
place (waiting): Process
place (mutex): Lock
place (done): Process
place (failed): Process
(waiting) -p-> [work]
(mutex) -l-> [work]
handler [work]
  variant ok: -p-> (done), -l-> (mutex)
  variant err: -p-> (failed), -l-> (mutex)
marking initial (waiting) <- "p1"
marking initial (mutex) <- "lock"
final (done) + (mutex), (failed) + (mutex)
invariant "one holder" (mutex) + [work] = 1
`;

	test("proves PA301-PA305 for a standalone handler net with [h] invariant", () => {
		const report = checkNet(handlerLock, { maxStates: 1000 });
		expect(report.passed).toBe(true);
		const lines = formatReport("h.pnet", report).trimEnd().split("\n");
		expect(lines).toContain("h.pnet:1:1: note[PA301]: the net is bounded (proved on the state space)");
		expect(lines).toContain("  [work] holds at most 1");
		expect(lines).toContain("h.pnet:1:1: note[PA303]: every transition can occur (proved on the state space)");
		expect(lines).toContain(
			'h.pnet:16:1: note[PA304]: invariant "one holder" holds in every reachable marking (proved structurally: each transition keeps the sum)',
		);
	});

	test("points dead handler, dead variant and unbounded handler findings at handler and variant spans", () => {
		const deadHandler = [
			"net dead_handler",
			"(idle) -> [run] -> (done)",
			"(never_marked) -> [unused]",
			"handler [unused]",
			"  variant ok: -> (done)",
			"  variant err: -> (done)",
			"marking initial (idle) <- ()",
			"final (done)",
		].join("\n");
		const deadLines = formatReport("dead.pnet", checkNet(deadHandler, { maxStates: 100 }))
			.trimEnd()
			.split("\n")
			.filter((line) => line.includes("PA303"));
		expect(deadLines).toStrictEqual([
			"dead.pnet:4:1: error[PA303]: transition unused is dead: no reachable marking enables it",
			"dead.pnet:5:3: error[PA303]: variant ok of handler unused is dead: no reachable marking completes it",
			"dead.pnet:6:3: error[PA303]: variant err of handler unused is dead: no reachable marking completes it",
		]);

		const unboundedBusy = ["net pump_handler", "handler [work]", "  variant ok: -> (done)"].join("\n");
		const unboundedLines = formatReport("pump.pnet", checkNet(unboundedBusy, { maxStates: 20 }))
			.trimEnd()
			.split("\n")
			.filter((line) => line.includes("PA301"));
		expect(unboundedLines).toStrictEqual([
			"pump.pnet:2:1: error[PA301]: handler work is unbounded: a sequence of firings adds in-flight activations to it and can repeat forever",
		]);
	});

	test("PA305 distinguishes same-name place (work) and handler [work] without PT201 name collision", () => {
		const sameName = [
			"net same_name",
			"(work) -> [work]",
			"handler [work]",
			"  variant ok: -> (work)",
			"marking initial (work) <- ()",
		].join("\n");
		const report = checkNet(sameName, { maxStates: 50, rules: [minimalSemiflowsRule] });
		const suggested = report.diagnostics.flatMap(({ details }) => details);
		expect(suggested).toStrictEqual(['invariant "work + [work]" (work) + [work] = 1']);
		expect(readNet(`${sameName}\n${suggested.join("\n")}\n`).ok).toBe(true);
	});

	test("PA305 sorts semiflows by places + handlers, prints weighted [h] terms, and ignores zero handler weights", () => {
		const weightedAndOrdered = [
			"net weighted_handlers",
			"(a) -> [step] -> (b)",
			"(b) -> [back] -> (a)",
			"(c) -> [h1]",
			"handler [h1]",
			"  variant ok: -> (c)",
			"(c) -> [h2]",
			"handler [h2]",
			"  variant ok: -> (c)",
			"(d) -2 * ()-> [pair]",
			"handler [pair]",
			"  variant ok: -2 * ()-> (d)",
			"marking initial (a) <- ()",
			"marking initial (c) <- ()",
			"marking initial (d) <- 2 * ()",
		].join("\n");
		const report = checkNet(weightedAndOrdered, { maxStates: 100, rules: [minimalSemiflowsRule] });
		const suggested = report.diagnostics.flatMap(({ details }) => details);
		expect(suggested).toStrictEqual([
			'invariant "a + b" (a) + (b) = 1',
			'invariant "d + [pair]" (d) + 2 [pair] = 2',
			'invariant "c + [h1] + [h2]" (c) + [h1] + [h2] = 1',
		]);

		// A declared invariant with 0 [h1] still matches (a) + (b) = 1 proportionally.
		const withZeroHandler = `${weightedAndOrdered}\ninvariant "ab" (a) + (b) + 0 [h1] = 1\ninvariant "dd" (d) + 2 [pair] = 2\ninvariant "cc" (c) + [h1] + [h2] = 1\n`;
		const covered = checkNet(withZeroHandler, { maxStates: 100, rules: [minimalSemiflowsRule] });
		expect(covered.diagnostics).toStrictEqual([]);
	});

	test("checks composed nets via use/fuse and reports sub-module file paths and fuse spans", () => {
		const files = new Map([
			[
				"dir/sub-a.pnet",
				[
					"net sub_a",
					"(start) -> [work]",
					"handler [work]",
					"  variant ok: -> (out)",
					"marking initial (start) <- ()",
				].join("\n"),
			],
			[
				"dir/sub-b.pnet",
				["net sub_b", "(ready) -> [finish] -> (done)", "(orphan) -> [dead_step] -> (done)"].join("\n"),
			],
			[
				"dir/main.pnet",
				[
					"net pipeline",
					'use a = "./sub-a.pnet"',
					'use b = "./sub-b.pnet"',
					"fuse a.out = b.ready",
					"final (b.done)",
					'invariant "conservation" (a.start) + [a.work] + (a.out) + (b.done) = 1',
				].join("\n"),
			],
		]);
		const read = (file: string): string | undefined => files.get(file);

		// Sub-module dead transition points at dir/sub-b.pnet in text and JSON output.
		const cmd = netCheckCommand(["dir/main.pnet"], read);
		expect(cmd.exitCode).toBe(1);
		expect(cmd.stdout).toContain("dir/sub-b.pnet:3:14: error[PA303]: transition b.dead_step is dead");
		expect(cmd.stdout).toContain(
			'dir/main.pnet:6:1: note[PA304]: invariant "conservation" holds in every reachable marking (proved on the state space)',
		);

		const jsonCmd = netCheckCommand(["--json", "dir/main.pnet"], read);
		expect(jsonCmd.exitCode).toBe(1);
		expect(jsonCmd.stdout).toContain('"file":"dir/sub-b.pnet"');

		// Fixing sub-b makes the composed pipeline pass end-to-end with structural conservation.
		files.set("dir/sub-b.pnet", "net sub_b\n(ready) -> [finish] -> (done)\n");
		const good = netCheckCommand(["dir/main.pnet"], read);
		expect(good.exitCode).toBe(0);
		expect(good.stdout).toContain(
			'dir/main.pnet:6:1: note[PA304]: invariant "conservation" holds in every reachable marking (proved structurally: each transition keeps the sum)',
		);
		expect(good.stdout).toContain("dir/main.pnet: passed");

		// An unbounded fused place points PA301 at the fuse line in dir/main.pnet.
		files.set(
			"dir/pump-a.pnet",
			"net pump_a\n(src) -> [emit] -> (src)\n[emit] -> (out)\nmarking initial (src) <- ()\n",
		);
		files.set("dir/pump-b.pnet", "net pump_b\n(in_port) -> [sink]\n");
		files.set(
			"dir/pump-main.pnet",
			'net pump_main\nuse a = "./pump-a.pnet"\nuse b = "./pump-b.pnet"\nfuse a.out = b.in_port\n',
		);
		const pumpReport = checkNet(files.get("dir/pump-main.pnet") ?? "", {
			maxStates: 20,
			read: { file: "dir/pump-main.pnet", readFile: read },
		});
		expect(pumpReport.passed).toBe(false);
		const pa301 = pumpReport.diagnostics.find(({ code }) => code === "PA301");
		expect(pa301?.severity).toBe("error");
		expect(pa301?.span.line).toBe(4);
		expect(pa301?.span.file).toBeUndefined();
	});
});

function expectSnappedCheckContext(lowered: LoweredNet, firstInvariant: DeclaredInvariant): void {
	const mutableInitialTokens = [...(lowered.initial[placeId("waiting")] ?? [])];
	const mutableWeights = { ...firstInvariant.weights };
	const mutableSpan = { ...firstInvariant.span };
	const mutableInvariants = [
		{
			name: firstInvariant.name,
			weights: mutableWeights,
			handlerWeights: { ...firstInvariant.handlerWeights },
			constant: firstInvariant.constant,
			span: mutableSpan,
		},
	];
	const mutableDelta = new Map(lowered.incidence.get(transitionId("enter")) ?? []);
	const mutableIncidence = new Map([...lowered.incidence, [transitionId("enter"), mutableDelta]]);
	const snappedContext = createCheckContext(
		{
			...lowered,
			initial: { ...lowered.initial, [placeId("waiting")]: mutableInitialTokens },
			invariants: mutableInvariants,
			incidence: mutableIncidence,
		},
		{ maxStates: 100 },
	);
	expect(snappedContext.lowered.net).toBe(snappedContext.analysis.net);
	expect(snappedContext.lowered.incidence).toBe(snappedContext.analysis.incidence?.changes);
	mutableInitialTokens.push(null, null);
	mutableWeights[placeId("mutex")] = 99;
	mutableSpan.line = 999;
	mutableInvariants.pop();
	mutableDelta.set(placeId("mutex"), 99);
	mutableIncidence.clear();
	expectSnappedFindings(snappedContext, firstInvariant);
}

function expectSnappedFindings(snappedContext: CheckContext, firstInvariant: DeclaredInvariant): void {
	const enterDelta = snappedContext.lowered.incidence.get(transitionId("enter"));
	expect(enterDelta?.get(placeId("mutex"))).toBe(-1);
	expect(placeInvariantsRule.check(snappedContext)).toStrictEqual([
		{
			code: "PA304",
			severity: "note",
			proof: "structural",
			message:
				'invariant "one lock" holds in every reachable marking (proved structurally: each transition keeps the sum)',
			span: firstInvariant.span,
			details: [],
		},
	]);
	expect(minimalSemiflowsRule.check(snappedContext)[0]?.details).toStrictEqual([
		'invariant "waiting + busy + done" (waiting) + (busy) + (done) = 1',
	]);
}
