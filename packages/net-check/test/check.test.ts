import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { CheckReport } from "../src/index.ts";
import { exploreStateSpace } from "@petrus/net-analysis";
import { parsePlay, runPlay } from "@petrus/net-play";
import { readNet } from "@petrus/net-text";
import type { Marking } from "@petrus/petri-net";
import { placeId, tokensAt } from "@petrus/petri-net";
import { checkNet, formatReport, netCheckCommand } from "../src/index.ts";

const limits = { maxStates: 1000 };

function mutex(release: string): string {
	return `net mutex
colour Process = "p1" | "p2"
colour Lock = "lock"
place (waiting): Process
place (mutex): Lock
place (busy): Process
place (done): Process
(waiting) -p-> [enter] -p-> (busy) -p-> [leave] -p-> (done)
(mutex) -l-> [enter]
${release}
marking initial (waiting) <- "p1", "p2"
marking initial (mutex) <- "lock"
final (done) + (mutex)
invariant "one holder" (mutex) + (busy) + [enter] + [leave] = 1
`;
}

const philosophers = `net philosophers "Two philosophers who take the left fork first"
(think0) -> [take_left0] -> (left0) -> [take_right0] -> (eat0) -> [release0] -> (think0)
(fork0) -> [take_left0]
(fork1) -> [take_right0]
[release0] -> (fork0)
[release0] -> (fork1)
(think1) -> [take_left1] -> (left1) -> [take_right1] -> (eat1) -> [release1] -> (think1)
(fork1) -> [take_left1]
(fork0) -> [take_right1]
[release1] -> (fork1)
[release1] -> (fork0)
marking initial (think0) <- ()
marking initial (think1) <- ()
marking initial (fork0) <- ()
marking initial (fork1) <- ()
`;

function lines(report: CheckReport): readonly string[] {
	return formatReport("f.pnet", report).trimEnd().split("\n");
}

describe("examples", () => {
	test("proves mutual exclusion bounded, stopping only when final, with no dead transition and one holder", () => {
		const report = checkNet(mutex('[leave] -"lock"-> (mutex)'), limits);
		expect(report.passed).toBe(true);
		expect(lines(report)).toStrictEqual([
			"f.pnet:1:1: note[PA301]: the net is bounded (proved on the state space)",
			"  (waiting) holds at most 2",
			"  (mutex) holds at most 1",
			"  (busy) holds at most 1",
			"  (done) holds at most 2",
			"  [enter] holds at most 1",
			"  [leave] holds at most 1",
			"f.pnet:13:1: note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty (proved on the state space)",
			"f.pnet:1:1: note[PA303]: every transition can occur (proved on the state space)",
			'f.pnet:14:1: note[PA304]: invariant "one holder" holds in every reachable marking (proved structurally: each transition keeps the sum)',
			"f.pnet:1:1: note[PA305]: an invariant holds that no line declares; the line below declares it (proved structurally: each transition keeps the sum)",
			'  invariant "waiting + busy + done + [enter] + [leave]" (waiting) + (busy) + (done) + [enter] + [leave] = 2',
		]);
	});

	test("a lock that is never given back gives the shortest path to the deadlock and to the broken invariant", () => {
		const report = checkNet(mutex("(mutex) -l-> [stuck]"), limits);
		expect(report.passed).toBe(false);
		expect(lines(report)).toStrictEqual([
			"f.pnet:1:1: note[PA301]: the net is bounded (proved on the state space)",
			"  (waiting) holds at most 2",
			"  (mutex) holds at most 1",
			"  (busy) holds at most 1",
			"  (done) holds at most 1",
			"  [enter] holds at most 1",
			"  [leave] holds at most 1",
			"  [stuck] holds at most 1",
			"f.pnet:13:1: error[PA302]: the net stops in a marking that is not final",
			"  play:",
			'    reserve [stuck] l = "lock"',
			'    complete [stuck] done l = "lock"',
			'    expect (waiting) == "p1", "p2"',
			"    expect (mutex) empty",
			"    expect (busy) empty",
			"    expect (done) empty",
			"    expect quiescent",
			"  a final marking holds a token on each place of one final alternative and no token on any other place",
			"f.pnet:1:1: note[PA303]: every transition can occur (proved on the state space)",
			'f.pnet:14:1: error[PA304]: invariant "one holder" does not hold: the sum is 0, not 1',
			"  play:",
			'    reserve [stuck] l = "lock"',
			'    expect (waiting) == "p1", "p2"',
			"    expect [stuck] count 1",
			"f.pnet:1:1: note[PA305]: an invariant holds that no line declares; the line below declares it (proved structurally: each transition keeps the sum)",
			'  invariant "waiting + busy + done + [enter] + [leave]" (waiting) + (busy) + (done) + [enter] + [leave] = 2',
		]);
	});

	test("finds the deadlock of the philosophers who each hold one fork, without a final line", () => {
		const report = checkNet(philosophers, limits);
		const all = lines(report);
		const from = all.findIndex((line) => line.includes("PA302"));
		expect(all.slice(from, all.findIndex((line) => line.includes("PA303")) + 1)).toStrictEqual([
			"f.pnet:1:1: error[PA302]: the net stops in a marking that is not final",
			"  play:",
			"    reserve [take_left0]",
			"    complete [take_left0] done",
			"    reserve [take_left1]",
			"    complete [take_left1] done",
			"    expect (left0) == ()",
			"    expect (left1) == ()",
			"    expect (think0) empty",
			"    expect (eat0) empty",
			"    expect (fork0) empty",
			"    expect (fork1) empty",
			"    expect (think1) empty",
			"    expect (eat1) empty",
			"    expect quiescent",
			"  the file has no final line, so each dead marking is a deadlock",
			"f.pnet:1:1: note[PA303]: every transition can occur (proved on the state space)",
		]);
	});

	test("points an unbounded place and a dead transition at their lines", () => {
		const report = checkNet(
			'(on) -> [tick] -> (on)\n[tick] -2 * ()-> (count)\n(off) -> [never]\nmarking initial (on) <- ()\ninvariant "none" (count) = 0\n',
			{ maxStates: 5 },
		);
		expect(lines(report)).toStrictEqual([
			"f.pnet:2:19: error[PA301]: place count is unbounded: a sequence of firings adds tokens to it and can repeat forever",
			"  path: nothing; the initial marking",
			"  repeat: reserve [tick]",
			"  repeat: complete [tick] done",
			"f.pnet:1:1: warning[PA302]: cannot decide whether the net stops only in a final marking: the search stopped at its limit of 5 states before it found every reachable marking; the net is unbounded, so a larger limit cannot complete it",
			"f.pnet:1:1: warning[PA303]: cannot decide whether a transition is dead: the search stopped at its limit of 5 states before it found every reachable marking; the net is unbounded, so a larger limit cannot complete it",
			'f.pnet:5:1: error[PA304]: invariant "none" does not hold: the sum is 2, not 0',
			"  play:",
			"    reserve [tick]",
			"    complete [tick] done",
			"    expect (on) == ()",
			"    expect (count) == 2 * ()",
			"f.pnet:1:1: note[PA305]: an invariant holds that no line declares; the line below declares it (proved structurally: each transition keeps the sum)",
			'  invariant "on + [tick]" (on) + [tick] = 1',
		]);
		const dead = checkNet(
			"(off) -> [never]\n(on) -> [go] -> (done)\nmarking initial (on) <- ()\nfinal (off), (done)\n",
			limits,
		);
		expect(lines(dead).filter((line) => line.includes("PA303"))).toStrictEqual([
			"f.pnet:1:11: error[PA303]: transition never is dead: no reachable marking enables it",
		]);
		expect(lines(dead).filter((line) => line.includes("PA302"))).toStrictEqual([
			"f.pnet:4:1: note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty (proved on the state space)",
		]);
	});

	test("a self-inhibiting source fails at its test arc before analysis", () => {
		const source = 'use worker = "worker.pnet"';
		const report = checkNet(source, {
			...limits,
			read: { file: "main.pnet", readFile: () => "handler [raise]\nvariant ok: -> (flag)\n(flag) ->0 [raise]" },
		});
		expect(report.passed).toBe(false);
		expect(lines(report)).toStrictEqual([
			"worker.pnet:3:8: error[PT222]: add a consuming input arc to [raise] to use read or inhibitor arcs",
		]);
	});

	test("PA301 names the inhibitor that stops a sequence from repeating", () => {
		const source = [
			"net flag",
			"(flag) ->0 [raise] -> (flag)",
			"(permit) -> [raise] -> (permit)",
			"(flag) ->? [log] -> (entry)",
			"(entry) ->0 [log]",
			"(permit) -> [log] -> (permit)",
			"marking initial (permit) <- ()",
			"final (flag) + (entry) + (permit)",
		].join("\n");
		const partial = checkNet(source, { maxStates: 3 });
		expect(partial.passed).toBe(true);
		expect(lines(partial)[0]).toBe(
			"f.pnet:1:1: warning[PA301]: cannot decide whether the net is bounded: the search stopped at its limit of 3 states before it found every reachable marking. The inhibitor arc from (flag) to [raise] prevents a sequence that adds tokens from repeating",
		);
		const complete = checkNet(source, { maxStates: 5 });
		expect(complete.passed).toBe(true);
		expect(lines(complete).slice(0, 6)).toStrictEqual([
			"f.pnet:1:1: note[PA301]: the net is bounded (proved on the state space)",
			"  (flag) holds at most 1",
			"  (permit) holds at most 1",
			"  (entry) holds at most 1",
			"  [raise] holds at most 1",
			"  [log] holds at most 1",
		]);
	});

	test("an invariant with weights near 2^53 is refuted by its exact sum, and weights beyond them are an error", () => {
		const places = "place (a): UNIT\nplace (d): UNIT\n(c) -> [t] -> (b)\n";
		const marked = ["a", "b", "c", "d"].map((place) => `marking initial (${place}) <- ()\n`).join("");
		const big = "9007199254740991";
		const report = checkNet(`${places}${marked}invariant "big" ${big} (a) + (b) - ${big} (d) = 1\n`, limits);
		expect(lines(report).filter((line) => line.includes("PA304"))).toStrictEqual([
			'f.pnet:8:1: error[PA304]: invariant "big" does not hold: the sum is 2, not 1',
		]);
		expect(lines(checkNet(`${places}invariant "x" ${big} (a) + ${big} (a) = 0\n`, limits))).toStrictEqual([
			`f.pnet:4:56: error[PT214]: the weights of place a add up to a number beyond ±${big}; write smaller weights`,
		]);
	});

	test("a check that cannot decide warns and still passes; an invariant it cannot decide says so", () => {
		// The dead transition ghost changes the sum of "one holder", so only the state space can prove it.
		const ghost = mutex('[leave] -"lock"-> (mutex)\n(nowhere) -> [ghost] -"p1"-> (busy)');
		const report = checkNet(ghost, { maxStates: 2 });
		expect(report.passed).toBe(true);
		expect(lines(report).filter((line) => line.includes("PA301") || line.includes("PA304"))).toStrictEqual([
			"f.pnet:1:1: warning[PA301]: cannot decide whether the net is bounded: the search stopped at its limit of 2 states before it found every reachable marking",
			'f.pnet:15:1: warning[PA304]: cannot decide invariant "one holder": the search stopped at its limit of 2 states before it found every reachable marking, and it is not structural: transition ghost completion changes the sum by 1',
		]);
		expect(lines(checkNet(ghost, limits)).filter((line) => line.includes("PA304"))).toStrictEqual([
			'f.pnet:15:1: note[PA304]: invariant "one holder" holds in every reachable marking (proved on the state space)',
		]);
	});

	test("proves an invariant of an unbounded net by its incidence, which no state space can, and says how in the JSON", () => {
		const report = checkNet(
			'(on) -> [tick] -> (on)\n[tick] -> (count)\nmarking initial (on) <- ()\ninvariant "on" (on) + [tick] = 1\n',
			{
				maxStates: 5,
			},
		);
		expect(
			report.diagnostics.map(({ code, severity, proof }) => `${code} ${severity} ${proof ?? "-"}`),
		).toStrictEqual(["PA301 error -", "PA302 warning -", "PA303 note state-space", "PA304 note structural"]);
	});

	test("lists each minimal invariant that the file does not declare as a line to paste, which then proves it", () => {
		const report = checkNet(mutex('[leave] -"lock"-> (mutex)'), limits);
		const notes = report.diagnostics.filter(({ code }) => code === "PA305");
		expect(notes.map(({ proof, details }) => ({ proof, details }))).toStrictEqual([
			{
				proof: "structural",
				details: [
					'invariant "waiting + busy + done + [enter] + [leave]" (waiting) + (busy) + (done) + [enter] + [leave] = 2',
				],
			},
		]);
		const pasted = checkNet(`${mutex('[leave] -"lock"-> (mutex)')}${notes[0]?.details[0] ?? ""}\n`, limits);
		expect(lines(pasted).filter((line) => line.includes("PA304") || line.includes("PA305"))).toStrictEqual([
			'f.pnet:14:1: note[PA304]: invariant "one holder" holds in every reachable marking (proved structurally: each transition keeps the sum)',
			'f.pnet:15:1: note[PA304]: invariant "waiting + busy + done + [enter] + [leave]" holds in every reachable marking (proved structurally: each transition keeps the sum)',
		]);
		// A declared invariant with the same places/transitions in the same ratios is the same invariant; others are not.
		const scaled = (weights: string, net = "(a) -2 * ()-> [t] -> (b)"): readonly string[] =>
			lines(
				checkNet(`${net}\n(c) -> [u]\nmarking initial (a) <- 4 * ()\ninvariant "i" ${weights}\n`, limits),
			).filter((line) => line.startsWith("  invariant") || line.includes("[PT"));
		expect(scaled("2 (a) + 4 [t] + 4 (b) = 8")).toStrictEqual([]);
		expect(scaled("(a) + 2 [t] + 2 (b) = 4")).toStrictEqual([]);
		expect(scaled("(a) + (b) = 4")).toStrictEqual(['  invariant "a + b + [t]" (a) + 2 (b) + 2 [t] = 4']);
		expect(scaled("(a) = 4")).toStrictEqual(['  invariant "a + b + [t]" (a) + 2 (b) + 2 [t] = 4']);
		expect(scaled("(a) + 2 [t] + 2 (b) + (c) = 4")).toStrictEqual([
			'  invariant "a + b + [t]" (a) + 2 (b) + 2 [t] = 4',
		]);
		expect(scaled("(a) + 2 [t] + 2 (b) + 0 (c) = 4")).toStrictEqual([]);
		expect(scaled("-(a) - 2 [t] - 2 (b) = -4")).toStrictEqual([]);
		const doubling = "(a) -> [t] -2 * ()-> (b)";
		expect(scaled("4 (a) + 4 [t] + 2 (b) = 16", doubling)).toStrictEqual([]);
		expect(scaled("(a) + 2 (b) = 4", doubling)).toStrictEqual(['  invariant "a + b + [t]" 2 (a) + (b) + 2 [t] = 8']);
	});

	test("cannot list the invariants past the row limit of Farkas' algorithm, and lists at most 10 just below it", () => {
		const sides = Array.from({ length: 32 }, (_, index) => String(index));
		const source = [...sides.map((index) => `(in${index}) -> [t]`), ...sides.map((index) => `[t] -> (out${index})`)];
		expect(lines(checkNet(source.join("\n"), limits)).filter((line) => line.includes("PA305"))).toStrictEqual([
			"f.pnet:1:1: note[PA305]: cannot list the invariants of the net: Farkas' algorithm needs more than 1000 rows at transition t completion",
		]);
		const fewer = source.filter((line) => !line.includes("31)"));
		const listed = lines(checkNet(fewer.join("\n"), limits)).filter((line) => line.includes("PA305"));
		expect(listed).toHaveLength(11);
		expect(listed.at(-1)).toBe(
			"f.pnet:1:1: note[PA305]: 951 more invariants hold that no line declares; add the lines above and check again to see them",
		);
		const eleven = ["(in) -> [t]", ...sides.slice(0, 11).map((index) => `[t] -> (out${index})`)];
		expect(lines(checkNet(eleven.join("\n"), limits)).at(-1)).toBe(
			"f.pnet:1:1: note[PA305]: 1 more invariant holds that no line declares; add the lines above and check again to see them",
		);
	});

	test("lists the suggestions on the fewest places first, each with a name that no invariant has", () => {
		const suggested = (source: string): readonly string[] =>
			lines(checkNet(source, limits)).filter((line) => line.startsWith("  invariant"));
		expect(suggested(philosophers)).toStrictEqual([
			'  invariant "think0 + left0 + eat0 + [take_left0] + [take_right0] + [release0]" (think0) + (left0) + (eat0) + [take_left0] + [take_right0] + [release0] = 1',
			'  invariant "think1 + left1 + eat1 + [take_left1] + [take_right1] + [release1]" (think1) + (left1) + (eat1) + [take_left1] + [take_right1] + [release1] = 1',
			'  invariant "left0 + eat0 + fork0 + eat1 + [take_left0] + [take_right0] + [release0] + [take_right1] + [release1]" (left0) + (eat0) + (fork0) + (eat1) + [take_left0] + [take_right0] + [release0] + [take_right1] + [release1] = 1',
			'  invariant "eat0 + fork1 + left1 + eat1 + [take_right0] + [release0] + [take_left1] + [take_right1] + [release1]" (eat0) + (fork1) + (left1) + (eat1) + [take_right0] + [release0] + [take_left1] + [take_right1] + [release1] = 1',
		]);
		const taken =
			'(a) -> [t] -> (b)\nmarking initial (a) <- ()\ninvariant "a + b + [t]" (a) = 1\ninvariant "a + b + [t] (2)" (b) = 0\n';
		expect(suggested(taken)).toStrictEqual(['  invariant "a + b + [t] (3)" (a) + (b) + [t] = 1']);
	});

	test("a final alternative needs a token on each of its places and none elsewhere; a path names each variable", () => {
		const report = checkNet(mutex("// the lock is never given back"), limits);
		expect(
			lines(report).filter((line) => line.startsWith("    reserve") || line.startsWith("    complete")),
		).toStrictEqual([
			'    reserve [enter] p = "p1", l = "lock"',
			'    complete [enter] done p = "p1", l = "lock"',
			'    reserve [leave] p = "p1"',
			'    complete [leave] done p = "p1"',
			'    reserve [enter] p = "p1", l = "lock"',
			'    complete [enter] done p = "p1", l = "lock"',
			'    reserve [leave] p = "p1"',
			'    complete [leave] done p = "p1"',
		]);
		const partial = checkNet(
			"(on) -> [go] -> (a)\n(b) -> [never]\nmarking initial (on) <- ()\nfinal (a) + (b)\n",
			limits,
		);
		expect(lines(partial).filter((line) => line.includes("PA302") || line.startsWith("    expect"))).toStrictEqual([
			"f.pnet:4:1: error[PA302]: the net stops in a marking that is not final",
			"    expect (a) == ()",
			"    expect (on) empty",
			"    expect (b) empty",
			"    expect quiescent",
		]);
		// The trial's case: a token left on a place outside the alternative is no longer final.
		const leftover = (final: string): readonly string[] =>
			lines(checkNet(`(on) -> [go] -> (a)\n[go] -> (left)\nmarking initial (on) <- ()\n${final}\n`, limits)).filter(
				(line) => line.includes("PA302") || line.startsWith("    expect"),
			);
		expect(leftover("final (a)")).toStrictEqual([
			"f.pnet:4:1: error[PA302]: the net stops in a marking that is not final",
			"    expect (a) == ()",
			"    expect (left) == ()",
			"    expect (on) empty",
			"    expect quiescent",
		]);
		expect(leftover("final (left), (a) + (left)")).toStrictEqual([
			"f.pnet:4:1: note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty (proved on the state space)",
		]);
		const ticking = checkNet("(on) -> [tick] -> (on)\nmarking initial (on) <- ()\n", limits);
		expect(lines(ticking).filter((line) => line.includes("PA302"))).toStrictEqual([
			"f.pnet:1:1: note[PA302]: the net never stops: every reachable marking enables a transition (proved on the state space)",
		]);
		const twice = checkNet("(go) -> [t] -> (p)\n[t] -> (p)\nmarking initial (go) <- ()\n", limits);
		expect(lines(twice).filter((line) => line.startsWith("    "))).toStrictEqual([
			"    reserve [t]",
			"    complete [t] done",
			"    expect (p) == 2 * ()",
			"    expect (go) empty",
			"    expect quiescent",
		]);
	});

	test("the play of a counterexample names the net file and passes with net-play", () => {
		const source = mutex("(mutex) -l-> [stuck]");
		const report = checkNet(source, { ...limits, netFile: "mutex.pnet" });
		const deadlock = report.diagnostics.find(({ code }) => code === "PA302");
		const play = (deadlock?.details ?? []).filter((line) => line.startsWith("  ")).map((line) => line.slice(2));
		expect(play[0]).toBe('net "mutex.pnet"');
		const net = readNet(source);
		const parsed = parsePlay(`${play.join("\n")}\n`);
		expect(net.ok && runPlay(parsed.document, net.value)).toStrictEqual({ passed: true, played: 7, diagnostics: [] });
	});

	test("checks a net whose guards and output expressions are CEL, and finds the transition a guard kills", () => {
		const counter = [
			"colour N = 0 | 1 | 2 | 3",
			"place (count): N",
			"place (done): N",
			"(count) -n-> [inc] -`n + 1`-> (count)",
			"guard [inc] `n < 3`",
			"(count) -n-> [stop] -n-> (done)",
			"guard [stop] `n == 3`",
			"(count) -n-> [skip] -n-> (done)",
			"guard [skip] `n > 3`",
			"marking initial (count) <- 0",
			"final (done)",
			'invariant "one counter" (count) + (done) + [inc] + [stop] + [skip] = 1',
		].join("\n");
		expect(lines(checkNet(counter, limits)).filter((line) => !line.startsWith("  "))).toStrictEqual([
			"f.pnet:1:1: note[PA301]: the net is bounded (proved on the state space)",
			"f.pnet:11:1: note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty (proved on the state space)",
			"f.pnet:8:15: error[PA303]: transition skip is dead: no reachable marking enables it",
			'f.pnet:12:1: note[PA304]: invariant "one counter" holds in every reachable marking (proved structurally: each transition keeps the sum)',
		]);
	});

	test("a file with errors gives only the errors of its text and fails", () => {
		const report = checkNet("(p) -x-> [t]\nplace (q) C\n", limits);
		expect(report).toStrictEqual({
			passed: false,
			diagnostics: [
				{
					code: "PT103",
					severity: "error",
					message: "expected `:` and the colour set of the place, found `C`",
					span: { start: 23, end: 24, line: 2, column: 11 },
					details: [],
				},
			],
		});
	});
});

describe("the command", () => {
	const files = new Map([
		["good.pnet", mutex('[leave] -"lock"-> (mutex)')],
		["bad.pnet", mutex("(mutex) -l-> [stuck]")],
		["nets/bad.pnet", mutex("(mutex) -l-> [stuck]")],
	]);
	const read = (file: string): string | undefined => files.get(file);

	test("prints the findings of each file and a summary line, and exits 1 when one file fails", () => {
		const { stdout, exitCode } = netCheckCommand(["good.pnet", "bad.pnet"], read);
		expect(exitCode).toBe(1);
		expect(stdout.split("\n").filter((line) => !line.startsWith(" ") && !line.includes("note["))).toStrictEqual([
			"good.pnet: passed (errors: 0, warnings: 0, notes: 5)",
			"bad.pnet:13:1: error[PA302]: the net stops in a marking that is not final",
			'bad.pnet:14:1: error[PA304]: invariant "one holder" does not hold: the sum is 0, not 1',
			"bad.pnet: failed (errors: 2, warnings: 0, notes: 3)",
			"",
		]);
		const good = netCheckCommand(["good.pnet"], read);
		expect({ stderr: good.stderr, exitCode: good.exitCode }).toStrictEqual({ stderr: "", exitCode: 0 });
		expect(stdout).toBe(good.stdout + netCheckCommand(["bad.pnet"], read).stdout);
	});

	test("the play of a counterexample names the net as a play next to it does", () => {
		const { stdout } = netCheckCommand(["nets/bad.pnet"], read);
		expect(stdout.split("\n").filter((line) => line.includes('net "'))).toStrictEqual([
			'    net "bad.pnet"',
			'    net "bad.pnet"',
		]);
	});

	test("says in the summary that a check did not decide, though the file passes", () => {
		const { stdout, exitCode } = netCheckCommand(["--max-states", "4", "good.pnet"], read);
		expect(exitCode).toBe(0);
		expect(stdout.trimEnd().split("\n").at(-1)).toBe(
			"good.pnet: passed, but a check did not decide; raise --max-states (errors: 0, warnings: 3, notes: 2)",
		);
	});

	test("prints one JSON object with --json and limits the search with --max-states", () => {
		const { stdout, exitCode } = netCheckCommand(["--max-states", "2", "good.pnet", "--json"], read);
		expect(exitCode).toBe(0);
		const parsed: unknown = JSON.parse(stdout);
		expect(parsed).toStrictEqual({
			passed: true,
			files: [{ file: "good.pnet", ...checkNet(files.get("good.pnet") ?? "", { maxStates: 2 }) }],
		});
	});

	test("prints the usage and exits 2 for wrong arguments, and names a file it cannot read", () => {
		const usage = { stdout: "", stderr: "usage: net-check [--json] [--max-states N] FILE...\n", exitCode: 2 };
		for (const args of [
			[],
			["--json"],
			["--max-states", "0", "good.pnet"],
			["--max-states"],
			["--verbose", "good.pnet"],
			["--max-states", "5", "--max-states", "6", "good.pnet"],
			["--max-states", "05", "good.pnet"],
			["--max-states", "5x", "good.pnet"],
			["--max-states", "9007199254740992", "good.pnet"],
			["--max-states", "5.0", "good.pnet"],
			["good.pnet", "--max-states"],
		]) {
			expect(netCheckCommand(args, read)).toStrictEqual(usage);
		}
		expect(netCheckCommand(["good.pnet", "missing.pnet", "gone.pnet"], read)).toStrictEqual({
			stdout: "",
			stderr: "missing.pnet: error: cannot read the file\ngone.pnet: error: cannot read the file\n",
			exitCode: 2,
		});
	});
});

const goodLines = mutex('[leave] -"lock"-> (mutex)').trimEnd().split("\n");

/** A file made from the lines of a good net: some lines left out, and maybe one character changed. */
const editedNetArbitrary = fc
	.tuple(
		fc.subarray(goodLines, { minLength: 12 }),
		fc.option(
			fc.tuple(
				fc.nat(),
				fc.constantFrom(
					...'()[]->< ,*|=:"pxl2'.split(""),
					"colour",
					"place",
					"final",
					"invariant",
					"marking initial",
				),
			),
			{ freq: 1 },
		),
	)
	.map(([lines, edit]) => {
		const text = `${lines.join("\n")}\n`;
		const offset = (edit?.[0] ?? 0) % text.length;
		return edit === null ? text : `${text.slice(0, offset)}${edit[1]}${text.slice(offset + 1)}`;
	});

const finalPlaces = ["p0", "p1", "p2", "p3"];

type FinalNet = {
	readonly transitions: readonly { readonly pre: readonly number[]; readonly post: readonly number[] }[];
	readonly initial: readonly number[];
	readonly finals: readonly (readonly string[])[] | null;
};

const countsArbitrary = fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 4, maxLength: 4 });

const sum = (counts: readonly number[]): number => counts.reduce((total, count) => total + count, 0);

/**
 * A place/transition net whose transitions each take at least one token and give no more than they take, so its
 * state space is finite, with final alternatives of its places, or no final line.
 */
const finalNetArbitrary: fc.Arbitrary<FinalNet> = fc.record({
	transitions: fc.array(
		fc
			.record({ pre: countsArbitrary, post: countsArbitrary })
			.filter(({ pre, post }) => sum(pre) > 0 && sum(post) <= sum(pre)),
		{ minLength: 1, maxLength: 3 },
	),
	initial: countsArbitrary,
	finals: fc.option(fc.array(fc.subarray(finalPlaces, { minLength: 1 }), { minLength: 1, maxLength: 2 })),
});

/** One line for each count above 0. */
function countLines(counts: readonly number[], line: (place: string, count: string) => string): readonly string[] {
	return counts.flatMap((count, place) => (count > 0 ? [line(`p${String(place)}`, String(count))] : []));
}

function finalNetText({ transitions, initial, finals }: FinalNet): string {
	const alternatives = (finals ?? []).map((alternative) => alternative.map((place) => `(${place})`).join(" + "));
	return [
		...finalPlaces.map((place) => `place (${place}): UNIT`),
		...transitions.flatMap(({ pre, post }, index) => [
			...countLines(pre, (place, count) => `(${place}) -${count} * ()-> [t${String(index)}]`),
			...countLines(post, (place, count) => `[t${String(index)}] -${count} * ()-> (${place})`),
		]),
		...countLines(initial, (place, count) => `marking initial (${place}) <- ${count} * ()`),
		...(finals === null ? [] : [`final ${alternatives.join(", ")}`]),
	].join("\n");
}

/** Whether a dead marking of the net is not final, by the definition: no alternative has exactly its places marked. */
function stopsOutsideFinal(model: FinalNet, source: string): boolean {
	const read = readNet(source);
	const space = read.ok ? exploreStateSpace(read.value.net, read.value.initial, { maxStates: 10_000 }) : undefined;
	expect(space?.complete).toBe(true);
	const final = (marking: Marking): boolean =>
		(model.finals ?? []).some((alternative) =>
			finalPlaces.every((place) => alternative.includes(place) === tokensAt(marking, placeId(place)).length > 0),
		);
	return (space?.markings ?? []).some((marking, state) => space?.successors[state]?.length === 0 && !final(marking));
}

/**
 * Names that suggestions on the places of `finalNetArbitrary` would take, with and without a suffix. Each declared
 * line weighs only (p0), so a semiflow on (p0) alone is declared and never suggested.
 */
const takenNames = ["p1", "p0 + p1", "p0 + p1 (2)", "p1 + p2", "p2 + p3", "p0 + p2 + p3", "p3", "p3 (2)"];

const namedNetArbitrary = fc
	.tuple(finalNetArbitrary, fc.subarray(takenNames))
	.map(
		([model, names]) =>
			`${finalNetText({ ...model, finals: null })}\n${names.map((name) => `invariant ${JSON.stringify(name)} (p0) = 0`).join("\n")}\n`,
	);

describe("properties", () => {
	test.prop([finalNetArbitrary])(
		"the net stops only in a final marking exactly when each dead marking has one alternative's places marked and the others empty",
		(model) => {
			const source = finalNetText(model);
			const finding = checkNet(source, { maxStates: 10_000 }).diagnostics.find(({ code }) => code === "PA302");
			expect(finding?.severity).toBe(stopsOutsideFinal(model, source) ? "error" : "note");
		},
	);

	test.prop([namedNetArbitrary])(
		"every suggested invariant has a name that no other invariant has, so the file reads with all of them pasted",
		(source) => {
			const suggestions = checkNet(source, { maxStates: 50 })
				.diagnostics.filter(({ code }) => code === "PA305")
				.flatMap(({ details }) => details);
			const pasted = `${source}${suggestions.map((line) => `${line}\n`).join("")}`;
			const read = readNet(pasted);
			expect(read.ok).toBe(true);
			const names = read.ok ? read.value.invariants.map(({ name }) => name) : [];
			expect(new Set(names).size).toBe(names.length);
		},
	);

	test.prop([editedNetArbitrary, fc.integer({ min: 1, max: 50 })])(
		"a file that reads gets one finding for each check and each invariant, each at a span of the file",
		(source, maxStates) => {
			const read = readNet(source);
			const report = checkNet(source, { maxStates });
			const codes = report.diagnostics.map(({ code }) => code);
			if (read.ok) {
				expect(codes.filter((code) => code === "PA301")).toHaveLength(1);
				expect(codes.filter((code) => code === "PA302")).toHaveLength(1);
				expect(codes.filter((code) => code === "PA303").length).toBeGreaterThanOrEqual(1);
				expect(codes.filter((code) => code === "PA304")).toHaveLength(read.value.invariants.length);
			} else {
				expect(report).toStrictEqual({ passed: false, diagnostics: read.error });
			}
			for (const { span } of report.diagnostics) {
				expect(span.end).toBeLessThanOrEqual(source.length);
			}
		},
	);

	test.prop([
		fc.string({
			unit: fc.oneof(
				fc.constantFrom(...Array.from('()[]->< ,*\n"abt012`')),
				fc.constantFrom("guard [t] ", "type", " + 1", " < 2", 'invariant "i" ', "9007199254740991"),
			),
		}),
		fc.integer({ min: 1, max: 50 }),
	])("any text gives a report, never a throw, with each finding inside the text", (source, maxStates) => {
		for (const { span } of checkNet(source, { maxStates }).diagnostics) {
			expect(span.end).toBeLessThanOrEqual(source.length);
		}
	});
});
