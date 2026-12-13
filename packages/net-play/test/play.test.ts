import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { LoweredNet } from "@petrus/net-text";
import { formatDiagnostic, readNet } from "@petrus/net-text";
import type { BindingElement, Marking } from "@petrus/petri-net";
import { enabledElements, fireStep, placeId } from "@petrus/petri-net";
import type { PlayReport } from "../src/index.ts";
import { counterexamplePlay, netPlayCommand, parsePlay, printPlay, runPlay } from "../src/index.ts";

const mutex = `net mutex
colour Process = "p1" | "p2"
colour Lock = "lock"
place (waiting): Process
place (mutex): Lock
place (busy): Process
place (done): Process
(waiting) -p-> [enter] -p-> (busy) -p-> [leave] -p-> (done)
(mutex) -l-> [enter]
[leave] -"lock"-> (mutex)
marking initial (waiting) <- "p1", "p2"
marking initial (mutex) <- "lock"
final (done)
`;

function lowered(source: string): LoweredNet {
	const result = readNet(source);
	if (!result.ok) {
		throw new Error(result.error.map((diagnostic) => formatDiagnostic("net", diagnostic)).join("\n"));
	}
	return result.value;
}

const net = lowered(mutex);

function played(source: string): PlayReport {
	const { document, diagnostics } = parsePlay(source);
	expect(diagnostics).toStrictEqual([]);
	return runPlay(document, net);
}

function lines(report: PlayReport): readonly string[] {
	return report.diagnostics.flatMap((diagnostic) => formatDiagnostic("f.play", diagnostic).split("\n"));
}

describe("examples", () => {
	test("plays the mutual exclusion: each process takes the lock, gives it back, and the net stops", () => {
		const report = played(`play takes_turns "Each process takes the lock in turn"
net "mutex.pnet"
fire [enter] p = "p1"
expect (busy) == "p1"
expect (mutex) empty
expect not enabled [enter]
expect enabled [leave]
fire [leave]
expect (done) == "p1"
expect (mutex) count 1
fire [enter]
fire [leave]
expect (done) == "p1", "p2"
expect (waiting) empty
expect quiescent
`);
		expect(report).toStrictEqual({ passed: true, played: 13, diagnostics: [] });
	});

	test("an inject adds tokens, and a fire takes the one binding that has the given values", () => {
		const report = played(
			'inject (waiting) <- 2 * "p1"\nexpect (waiting) == 3 * "p1", "p2"\nfire [enter] p = "p2", l = "lock"\nexpect (busy) == "p2"\n',
		);
		expect(report).toStrictEqual({ passed: true, played: 4, diagnostics: [] });
	});

	test("a fire can name a read variable and an inhibitor blocks only the matching binding", () => {
		const jobs = lowered(`colour Job = "a" | "b"
place (jobs): Job
place (sent): Job
(jobs) -j->? [send] -j-> (sent)
(sent) -j->0 [send]
marking initial (jobs) <- "a", "b"
`);
		const { document, diagnostics } = parsePlay(`fire [send] j = "b"
expect (jobs) == "a", "b"
expect (sent) == "b"
expect enabled [send]
fire [send]
expect (sent) == "a", "b"
expect not enabled [send]
expect quiescent
`);
		expect(diagnostics).toStrictEqual([]);
		expect(runPlay(document, jobs)).toStrictEqual({ passed: true, played: 8, diagnostics: [] });
	});

	test("stops at a transition that is not enabled and lists what is", () => {
		const report = played("expect (mutex) count 1\nfire [leave]\nexpect quiescent\n");
		expect(report.played).toBe(1);
		expect(lines(report)).toStrictEqual([
			"f.play:2:1: error[PL301]: transition leave is not enabled",
			"  enabled now:",
			'    [enter] p = "p1", l = "lock"',
			'    [enter] p = "p2", l = "lock"',
		]);
	});

	test("a fire when nothing is enabled says so", () => {
		const report = played('fire [enter] p = "p1"\nfire [leave]\nfire [enter]\nfire [leave]\nfire [enter]\n');
		expect(lines(report)).toStrictEqual([
			"f.play:5:1: error[PL301]: transition enter is not enabled",
			"  enabled now: nothing",
		]);
	});

	test("printing a play gives its text, and each statement parses to what it says", () => {
		const text = [
			'play a "The title"',
			"play b",
			'net "n.pnet"',
			"fire [t]",
			'fire [t] x = 1, y = "a"',
			'fire [t] x = {"a": [1, null], "b": {}}',
			'inject (p) <- 2 * "a", ()',
			'inject (p) <- {"k": "v"}, [true, []]',
			'expect (p) == "a"',
			"expect (p) empty",
			"expect (p) count 2",
			"expect enabled [a] [b]",
			"expect not enabled [a]",
			"expect quiescent",
			"",
		].join("\n");
		const { document, diagnostics } = parsePlay(text);
		expect(diagnostics).toStrictEqual([]);
		expect(printPlay(document)).toBe(text);
		expect(
			parsePlay("play 1\nfire [t] 1 = 2\nexpect (p) count x\nexpect enabled\n").diagnostics.map((diagnostic) =>
				formatDiagnostic("f.play", diagnostic),
			),
		).toStrictEqual([
			"f.play:1:6: error[PT103]: expected the name of the play, found `1`",
			"f.play:2:10: error[PT103]: expected a variable of the transition, found `1`",
			"f.play:3:18: error[PT103]: expected a count of tokens, found `x`",
			"f.play:4:15: error[PT103]: expected `[` and the name of a transition, found the end of the line",
		]);
	});

	test("refuses to guess between two bindings, and names a binding that is not enabled", () => {
		expect(lines(played("fire [enter]\n"))).toStrictEqual([
			"f.play:1:1: error[PL302]: 2 enabled bindings of [enter] match; give the value of more variables",
			"  enabled bindings:",
			'    [enter] p = "p1", l = "lock"',
			'    [enter] p = "p2", l = "lock"',
		]);
		expect(lines(played('fire [enter] p = "p1"\nfire [leave] p = "p2"\n'))).toStrictEqual([
			'f.play:2:1: error[PL302]: no enabled binding of [leave] p = "p2" matches',
			"  enabled bindings:",
			'    [leave] p = "p1"',
		]);
	});

	test("reports each condition that does not hold with what the marking has", () => {
		const failures: readonly (readonly [string, string])[] = [
			['expect (busy) == "p1"', 'expected (busy) to hold "p1", but it holds nothing'],
			["expect (waiting) empty", 'expected (waiting) to hold nothing, but it holds "p1", "p2"'],
			["expect (mutex) count 2", 'expected (mutex) to hold 2 tokens, but it holds "lock"'],
			["expect enabled [enter] [leave]", "expected [enter] [leave] to be enabled; not enabled: [leave]"],
			["expect not enabled [enter]", "expected [enter] not to be enabled; enabled: [enter]"],
			["expect quiescent", "expected no transition to be enabled; enabled: [enter]"],
		];
		for (const [step, message] of failures.slice(0, 3)) {
			expect(lines(played(`${step}\n`))).toStrictEqual([`f.play:1:1: error[PL307]: ${message}`]);
		}
		for (const [step, message] of failures.slice(3)) {
			expect(lines(played(`${step}\n`))[0]).toBe(`f.play:1:1: error[PL307]: ${message}`);
		}
		expect(lines(played("expect quiescent\n")).slice(1)).toStrictEqual([
			"  enabled now:",
			'    [enter] p = "p1", l = "lock"',
			'    [enter] p = "p2", l = "lock"',
		]);
	});

	test("finds every name and token of the play in the net before it plays a step", () => {
		const report = played(
			[
				"play a",
				"fire [nowhere]",
				'fire [enter] q = "p1", p = "p3", l = "lock", l = "lock", p = "p1"',
				'inject (limbo) <- "x"',
				"inject (waiting) <- p, `p`",
				'expect (busy) == "lock"',
				"expect (gone) empty",
				"expect enabled [enter] [missing]",
				"expect not enabled [missing]",
				"expect (gone) count 1",
				"play b",
			].join("\n"),
		);
		expect(report.passed).toBe(false);
		expect(report.played).toBe(0);
		expect(lines(report)).toStrictEqual([
			"f.play:2:7: error[PL203]: transition nowhere is not in the net",
			"f.play:3:14: error[PL209]: enter has no variable q; its variables: p, l",
			'f.play:3:28: error[PL207]: token "p3" is not in Process, the colour set of variable p',
			"f.play:3:46: error[PL105]: variable l has a second value",
			"f.play:3:58: error[PL105]: variable p has a second value",
			"f.play:4:9: error[PL202]: place limbo is not in the net",
			'f.play:5:21: error[PL210]: p is a name; a play names tokens, such as "a", 1 or ()',
			'f.play:5:24: error[PL210]: an expression is not a token; a play names tokens, such as "a", 1 or ()',
			'f.play:6:18: error[PL207]: token "lock" is not in Process, the colour set of place busy',
			"f.play:7:9: error[PL202]: place gone is not in the net",
			"f.play:8:25: error[PL203]: transition missing is not in the net",
			"f.play:9:21: error[PL203]: transition missing is not in the net",
			"f.play:10:9: error[PL202]: place gone is not in the net",
			"f.play:11:1: error[PL104]: the file has a second play line",
		]);
	});

	test("plays a net of records, and a token with a wrong field names the field", () => {
		const orders = lowered(
			[
				"colour Id = 1 | 2",
				"colour Amount = 50 | 500",
				"colour Order = { id: Id, amount: Amount }",
				"place (p): Order",
				"place (big): Order",
				'(p) -o-> [raise] -`{"id": o.id, "amount": 500}`-> (big)',
				'marking initial (p) <- {"id": 1, "amount": 50}, {"id": 2, "amount": 50}',
			].join("\n"),
		);
		const play = (text: string): PlayReport => runPlay(parsePlay(text).document, orders);
		expect(play('fire [raise] o = {"amount": 50, "id": 2}\nexpect (big) == {"amount": 500, "id": 2}\n').passed).toBe(
			true,
		);
		expect(
			lines(play('inject (p) <- {"id": 1, "amount": 70}\nfire [raise] o = {"id": 3, "amount": 50}\n')),
		).toStrictEqual([
			'f.play:1:15: error[PL207]: token {"id": 1, "amount": 70} is not in Order, the colour set of place p: field amount holds 70, which is not in Amount',
			'f.play:2:18: error[PL207]: token {"id": 3, "amount": 50} is not in Order, the colour set of variable o: field id holds 3, which is not in Id',
		]);
	});

	test("a transition without variables names none, and a line that does not parse is a text error", () => {
		const unit = lowered("(p) -> [t]\nmarking initial (p) <- ()\n");
		const { document } = parsePlay("fire [t] x = 1\n");
		expect(lines(runPlay(document, unit))).toStrictEqual([
			"f.play:1:10: error[PL209]: t has no variable x; its variables: none",
		]);
		expect(
			parsePlay(
				'stop\nfire t\nnet file\nexpect (p) full\nexpect not [t]\nexpect [t]\nfire [t] x 1\ninject (p) "a"\n',
			).diagnostics.map((diagnostic) => formatDiagnostic("f.play", diagnostic)),
		).toStrictEqual([
			"f.play:1:1: error[PT103]: expected a statement: play, net, fire, inject or expect, found `stop`",
			"f.play:2:6: error[PT103]: expected `[` and the name of a transition, found `t`",
			"f.play:3:5: error[PT103]: expected the file of the net, a string, found `file`",
			"f.play:4:12: error[PT103]: expected `==` and tokens, `empty`, or `count` and a number, found `full`",
			"f.play:5:12: error[PT103]: expected `enabled`, found `[`",
			"f.play:6:8: error[PT103]: expected a place `(p)`, `enabled`, `not enabled` or `quiescent`, found `[`",
			"f.play:7:12: error[PT103]: expected `=` and the value of the variable, found `1`",
			'f.play:8:12: error[PT103]: expected `<-` and the tokens to add, found `"a"`',
		]);
	});
});

describe("counterexamples", () => {
	test("a counterexample play counts equal tokens and leaves out a place whose list of tokens is empty", () => {
		const marking = { [placeId("p")]: [], [placeId("q")]: ["a", "b", "a"] };
		expect(counterexamplePlay({ net: undefined, path: [], marking, quiescent: false, empty: [] })).toStrictEqual([
			'expect (q) == 2 * "a", "b"',
		]);
		expect(counterexamplePlay({ net: "n.pnet", path: [], marking: {}, quiescent: true, empty: [] })).toStrictEqual([
			'net "n.pnet"',
			"expect quiescent",
		]);
	});

	test("a counterexample play expects each place it is given that holds no token to be empty", () => {
		const marking = { [placeId("p")]: [], [placeId("q")]: ["a"] };
		const empty = ["p", "q", "r"].map(placeId);
		expect(counterexamplePlay({ net: undefined, path: [], marking, quiescent: true, empty })).toStrictEqual([
			'expect (q) == "a"',
			"expect (p) empty",
			"expect (r) empty",
			"expect quiescent",
		]);
	});
});

describe("command", () => {
	const files = new Map([
		["nets/mutex.pnet", mutex],
		["nets/broken.pnet", "(p) -> [t] -x-> (q)\n"],
		["nets/good.play", 'net "mutex.pnet"\nfire [enter] p = "p1"\n'],
		["nets/bad.play", 'net "mutex.pnet"\nfire [leave]\n'],
		["nets/lost.play", 'net "missing.pnet"\n'],
		["nets/broken.play", 'net "broken.pnet"\n'],
		["nets/headless.play", "expect quiescent\n"],
		["nets/typo.play", "fire leave\n"],
		["nets/two.play", 'net "mutex.pnet"\nexpect (a) empty\nexpect (b) empty\n'],
		["/abs.play", 'net "nets/mutex.pnet"\n'],
	]);
	const read = (file: string): string | undefined => files.get(file);

	test("reads the net that the play names, relative to the play, and prints each failure and a summary", () => {
		expect(netPlayCommand(["nets/good.play", "nets/bad.play"], read)).toStrictEqual({
			stdout: [
				"nets/good.play: passed (1 steps played)",
				"nets/bad.play:2:1: error[PL301]: transition leave is not enabled",
				"  enabled now:",
				'    [enter] p = "p1", l = "lock"',
				'    [enter] p = "p2", l = "lock"',
				"nets/bad.play: failed (0 steps played)",
				"",
			].join("\n"),
			stderr: "",
			exitCode: 1,
		});
		expect(netPlayCommand(["nets/good.play"], read).exitCode).toBe(0);
	});

	test("prints each problem of a play on its own line", () => {
		expect(netPlayCommand(["nets/two.play"], read).stdout).toBe(
			[
				"nets/two.play:2:9: error[PL202]: place a is not in the net",
				"nets/two.play:3:9: error[PL202]: place b is not in the net",
				"nets/two.play: failed (0 steps played)",
				"",
			].join("\n"),
		);
	});

	test("a play without a net, with a net it cannot read, or with a net that has errors does not run", () => {
		const { stdout } = netPlayCommand(
			["nets/lost.play", "nets/broken.play", "nets/headless.play", "nets/typo.play", "/abs.play"],
			(file) => (file === "/abs.play" ? 'net "/nets/none.pnet"\n' : read(file)),
		);
		expect(stdout.split("\n")).toStrictEqual([
			"nets/lost.play:1:1: error[PL201]: cannot read the net nets/missing.pnet",
			"nets/lost.play: failed (0 steps played)",
			"nets/broken.play:1:1: error[PL201]: the net nets/broken.pnet has errors",
			"  nets/broken.pnet:1:13: error[PT205]: variable x is on no input or read arc of t, so no binding gives it a value",
			"nets/broken.play: failed (0 steps played)",
			'nets/headless.play:1:1: error[PL201]: the play has no net line, such as net "file.pnet"',
			"nets/headless.play: failed (0 steps played)",
			"nets/typo.play:1:6: error[PT103]: expected `[` and the name of a transition, found `leave`",
			"nets/typo.play: failed (0 steps played)",
			"/abs.play:1:1: error[PL201]: cannot read the net /nets/none.pnet",
			"/abs.play: failed (0 steps played)",
			"",
		]);
	});

	test("prints one JSON object with --json, the usage for no file or an unknown option, and names an unread play", () => {
		const { stdout, exitCode } = netPlayCommand(["--json", "nets/good.play"], read);
		expect(exitCode).toBe(0);
		const parsed: unknown = JSON.parse(stdout);
		expect(parsed).toStrictEqual({
			passed: true,
			files: [{ file: "nets/good.play", passed: true, played: 1, diagnostics: [] }],
		});
		const usage = { stdout: "", stderr: "usage: net-play [--json] FILE...\n", exitCode: 2 };
		expect(netPlayCommand([], read)).toStrictEqual(usage);
		expect(netPlayCommand(["--json"], read)).toStrictEqual(usage);
		expect(netPlayCommand(["--verbose", "nets/good.play"], read)).toStrictEqual(usage);
		expect(netPlayCommand(["nets/good.play", "a.play", "b.play"], read)).toStrictEqual({
			stdout: "",
			stderr: "a.play: error: cannot read the file\nb.play: error: cannot read the file\n",
			exitCode: 2,
		});
	});
});

/** A walk that fires one binding element at a time, each chosen by an index into the enabled ones. */
function walk(choices: readonly number[]): { readonly path: readonly BindingElement[]; readonly marking: Marking } {
	return choices.reduce<{ readonly path: readonly BindingElement[]; readonly marking: Marking }>(
		({ path, marking }, choice) => {
			const step = fireStep(net.net, marking, (enabled) => enabled.slice(choice % (enabled.length + 1)).slice(0, 1));
			return { path: [...path, ...step.fired], marking: step.marking };
		},
		{ path: [], marking: net.initial },
	);
}

describe("properties", () => {
	test.prop([fc.array(fc.nat(), { maxLength: 8 }), fc.boolean()])(
		"the play of any walk of the net passes, and printing and parsing it gives the same play",
		(choices, withNet) => {
			const { path, marking } = walk(choices);
			const quiescent = enabledElements(net.net, marking).length === 0;
			const empty = quiescent ? net.net.places.map(({ id }) => id) : [];
			const play = counterexamplePlay({ net: withNet ? "mutex.pnet" : undefined, path, marking, quiescent, empty });
			const text = `${play.join("\n")}\n`;
			const { document, diagnostics } = parsePlay(text);
			expect(diagnostics).toStrictEqual([]);
			expect(printPlay(document)).toBe(text);
			const report = runPlay(document, net);
			expect(report.passed).toBe(true);
			expect(report.played).toBe(document.statements.filter(({ kind }) => kind !== "net").length);
		},
	);
});
