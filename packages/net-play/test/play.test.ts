import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { LoweredNet } from "@petrus/net-text";
import { formatDiagnostic, readNet } from "@petrus/net-text";
import type { BindingElement, Marking, Token } from "@petrus/petri-net";
import { enabledElements, fireStep, placeId, transitionId } from "@petrus/petri-net";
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

	test("a play rejects a source with a read arc before running any step", () => {
		const files = new Map([
			["send.play", 'net "send.pnet"\ninject (mode) <- ()\nfire [send]'],
			["send.pnet", "(mode) ->? [send] -> (sent)"],
		]);
		const report = netPlayCommand(["send.play"], (file) => files.get(file));
		expect(report.exitCode).toBe(1);
		expect(report.stdout.split("\n")).toStrictEqual([
			"send.play:1:1: error[PL201]: the net send.pnet has errors",
			"  send.pnet:1:8: error[PT222]: add a consuming input arc to [send] to use read or inhibitor arcs",
			"send.play: failed (0 steps played)",
			"",
		]);
	});

	test("a fire can name a read variable and an inhibitor blocks only the matching binding", () => {
		const jobs = lowered(`colour Job = "a" | "b"
place (jobs): Job
place (sent): Job
(jobs) -j->? [send] -j-> (sent)
(sent) -j->0 [send]
[request] -> (pending) -> [send]
marking initial (jobs) <- "a", "b"
`);
		const { document, diagnostics } = parsePlay(`expect quiescent
fire [request]
fire [request]
fire [send] j = "b"
expect (jobs) == "a", "b"
expect (sent) == "b"
expect enabled [send]
fire [send]
expect (sent) == "a", "b"
fire [request]
expect (pending) == ()
expect not enabled [send]
expect quiescent
`);
		expect(diagnostics).toStrictEqual([]);
		expect(runPlay(document, jobs)).toStrictEqual({ passed: true, played: 13, diagnostics: [] });
	});

	test("completion keeps the original read binding after the read leaves and a blocker arrives", () => {
		const net = lowered(`colour Mode = "ok" | "hold"
place (mode): Mode
place (sent): Mode
(ticket) -> [send] -m-> (sent)
(mode) -m->? [send]
(stop) ->0 [send]
(mode) -m-> [clear]
marking initial (ticket) <- ()
marking initial (mode) <- "ok"
`);
		const { document, diagnostics } = parsePlay(`reserve [send] m = "ok"
fire [clear]
inject (stop) <- ()
complete [send] done m = "ok"
expect (sent) == "ok"
expect quiescent
`);
		expect(diagnostics).toStrictEqual([]);
		expect(runPlay(document, net)).toStrictEqual({ passed: true, played: 6, diagnostics: [] });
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
				'stop\nfire t\nnet file\nexpect (p) full\nexpect not [t]\nexpect [t]\nfire [t] x 1\ninject (p) "a"\nexpect foo\n',
			).diagnostics.map((diagnostic) => formatDiagnostic("f.play", diagnostic)),
		).toStrictEqual([
			"f.play:1:1: error[PT103]: expected a statement: play, net, fire, reserve, complete, inject or expect, found `stop`",
			"f.play:2:6: error[PT103]: expected `[` and the name of a transition, found `t`",
			"f.play:3:5: error[PT103]: expected the file of the net, a string, found `file`",
			"f.play:4:12: error[PT103]: expected `==` and tokens, `empty`, or `count` and a number, found `full`",
			"f.play:5:12: error[PT103]: expected `enabled`, found `[`",
			"f.play:6:11: error[PT103]: expected `empty` or `count` and a number, found the end of the line",
			"f.play:7:12: error[PT103]: expected `=` and the value of the variable, found `1`",
			'f.play:8:12: error[PT103]: expected `<-` and the tokens to add, found `"a"`',
			"f.play:9:8: error[PT103]: expected `(place)`, `[handler]`, `enabled`, `not enabled` or `quiescent`, found `foo`",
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

	test("plays a net with declarative handlers and a composed net using use and fuse", () => {
		const subA = [
			'colour Item = "x" | "y"',
			"place (in): Item",
			"place (out): Item",
			"(in) -i-> [work]",
			"handler [work]",
			"  variant ok: -i-> (out)",
			"  variant err: -i-> (in)",
			'marking initial (in) <- "x"',
		].join("\n");
		const subB = [
			'colour Item = "x" | "y"',
			"place (ready): Item",
			"place (done): Item",
			"(ready) -i-> [finish] -i-> (done)",
		].join("\n");
		const main = ['use a = "./a.pnet"', 'use b = "./b.pnet"', "fuse a.out = b.ready"].join("\n");
		const play = [
			'net "../nets/main.pnet"',
			'reserve [a.work] i = "x"',
			"expect [a.work] count 1",
			'complete [a.work] ok i = "x"',
			"expect [a.work] empty",
			'expect (a.out) == "x"',
			'expect (b.ready) == "x"',
			'fire [b.finish] i = "x"',
			'expect (b.done) == "x"',
			"expect quiescent",
		].join("\n");
		const files: Readonly<Record<string, string>> = {
			"nets/a.pnet": subA,
			"nets/b.pnet": subB,
			"nets/main.pnet": main,
			"plays/run.play": play,
		};
		expect(netPlayCommand(["plays/run.play"], (file) => files[file])).toStrictEqual({
			stdout: "plays/run.play: passed (9 steps played)\n",
			stderr: "",
			exitCode: 0,
		});
	});

	test("rejects reserving a guard-violating binding on a handler and rejects legacy :busy places", () => {
		const guarded = lowered(
			[
				"colour Num = 0 | 1 | 2",
				"place (in_n): Num",
				"place (out_n): Num",
				"(in_n) -x-> [div]",
				"guard [div] `x != 0`",
				"handler [div]",
				"  variant ok: -`2 / x`-> (out_n)",
				"marking initial (in_n) <- 0",
			].join("\n"),
		);
		const legacy = parsePlay('inject (div:busy) <- {"x": 0}\nfire [div:ok]\n');
		const legacyReport = runPlay(legacy.document, guarded);
		expect(legacyReport.passed).toBe(false);
		expect(legacyReport.diagnostics.map((d) => formatDiagnostic("f.play", d))).toStrictEqual([
			"f.play:1:9: error[PL202]: place div:busy is not in the net",
			"f.play:2:7: error[PL203]: transition div:ok is not in the net",
		]);

		const badGuard = parsePlay("reserve [div] x = 0\n");
		const badGuardReport = runPlay(badGuard.document, guarded);
		expect(badGuardReport.passed).toBe(false);
		expect(badGuardReport.diagnostics.map((d) => formatDiagnostic("f.play", d))).toStrictEqual([
			"f.play:1:1: error[PL301]: transition div is not enabled\n  enabled now: nothing",
		]);
	});

	test("counterexample plays split counts above 10,000 and round-trip 32-deep handler busy bindings", () => {
		const bigNet = lowered("(p) -> [t] -> (q)\n");
		const many = Array.from({ length: 10_001 }, () => null);
		const bigLines = counterexamplePlay({
			net: undefined,
			path: [],
			marking: { [placeId("p")]: many },
			quiescent: false,
			empty: [],
		});
		expect(bigLines).toStrictEqual(["expect (p) == 10000 * (), ()"]);
		const parsedBig = parsePlay(`${bigLines.join("\n")}\n`);
		expect(parsedBig.diagnostics).toStrictEqual([]);
		expect(runPlay(parsedBig.document, { ...bigNet, initial: { [placeId("p")]: many } }).passed).toBe(true);

		const exact = Array.from({ length: 10_000 }, () => null);
		expect(
			counterexamplePlay({
				net: undefined,
				path: [],
				marking: { [placeId("p")]: exact },
				quiescent: false,
				empty: [],
			}),
		).toStrictEqual(["expect (p) == 10000 * ()"]);

		const two = Array.from({ length: 10_002 }, () => null);
		expect(
			counterexamplePlay({
				net: undefined,
				path: [],
				marking: { [placeId("p")]: two },
				quiescent: false,
				empty: [],
			}),
		).toStrictEqual(["expect (p) == 10000 * (), 2 * ()"]);

		const deep = `${"[".repeat(32)}1${"]".repeat(32)}`;
		const deepNet = lowered(
			[
				`colour Deep = ${deep}`,
				"place (in_d): Deep",
				"place (out_d): Deep",
				"(in_d) -d-> [h]",
				"handler [h]",
				"  variant ok: -d-> (out_d)",
				`marking initial (in_d) <- ${deep}`,
			].join("\n"),
		);
		const deepToken = Array.from({ length: 32 }).reduce<Token>((inner) => [inner], 1);
		const busyLines = counterexamplePlay({
			net: undefined,
			path: [
				{ kind: "reserve", transition: transitionId("h"), binding: { d: deepToken } },
				{ kind: "complete", transition: transitionId("h"), binding: { d: deepToken }, variant: "ok", value: null },
			],
			marking: { [placeId("out_d")]: [deepToken] },
			inFlight: [],
			quiescent: true,
			empty: [placeId("in_d")],
		});
		const parsedDeep = parsePlay(`${busyLines.join("\n")}\n`);
		expect(parsedDeep.diagnostics).toStrictEqual([]);
		expect(runPlay(parsedDeep.document, deepNet).passed).toBe(true);

		const midLines = counterexamplePlay({
			net: undefined,
			path: [{ kind: "reserve", transition: transitionId("h"), binding: { d: deepToken } }],
			marking: {},
			inFlight: [{ transition: transitionId("h"), binding: { d: deepToken } }],
			quiescent: false,
			empty: [],
		});
		expect(midLines.at(-1)).toBe("expect [h] count 1");
		const parsedMid = parsePlay(`${midLines.join("\n")}\n`);
		expect(parsedMid.diagnostics).toStrictEqual([]);
		expect(runPlay(parsedMid.document, deepNet).passed).toBe(true);

		const deep31 = `${"[".repeat(31)}1${"]".repeat(31)}`;
		const deepRecordNet = lowered(
			[
				`colour A = ${deep31}`,
				"colour R = { v: A }",
				"place (in_a): A",
				"place (in_r): R",
				"place (out_r): R",
				'(in_a) -x-> [wrap] -`{"v": x}`-> (in_r)',
				"(in_r) -r-> [h]",
				"handler [h]",
				"  variant ok: -r-> (out_r)",
				`marking initial (in_a) <- ${deep31}`,
			].join("\n"),
		);
		const deep31Token = Array.from({ length: 31 }).reduce<Token>((inner) => [inner], 1);
		const recordLines = counterexamplePlay({
			net: undefined,
			path: [
				{ kind: "fire", transition: transitionId("wrap"), binding: { x: deep31Token } },
				{ kind: "reserve", transition: transitionId("h"), binding: { r: { v: deep31Token } } },
			],
			marking: {},
			inFlight: [{ transition: transitionId("h"), binding: { r: { v: deep31Token } } }],
			quiescent: false,
			empty: [],
		});
		const parsedRecord = parsePlay(`${recordLines.join("\n")}\n`);
		expect(parsedRecord.diagnostics).toStrictEqual([]);
		expect(runPlay(parsedRecord.document, deepRecordNet).passed).toBe(true);

		const tooDeep = parsePlay(`expect (p) == ${"[".repeat(33)}1${"]".repeat(33)}\n`);
		expect(tooDeep.diagnostics.map((d) => formatDiagnostic("f.play", d))).toStrictEqual([
			"f.play:1:47: error[PT103]: expected a token that nests objects and arrays at most 32 deep, found `[`",
		]);
	});

	test("plays reserve, complete, and in-flight handler expectations with clear diagnostics", () => {
		const handlerNet = lowered(
			[
				'colour Item = "a" | "b"',
				'colour Tag = "t1" | "t2"',
				"place (in_p): Item",
				"place (tag_p): Tag",
				"place (other_p): Item",
				"place (out_p): Item",
				"(in_p) -x-> [work]",
				"(tag_p) -y-> [work]",
				"handler [work]",
				"  variant ok: -x-> (out_p)",
				"  variant drop:",
				"(other_p) -x-> [other]",
				"handler [other]",
				"  variant done: -x-> (out_p)",
				'marking initial (in_p) <- "a", "b"',
				'marking initial (tag_p) <- "t1", "t2"',
				'marking initial (other_p) <- "a"',
			].join("\n"),
		);
		const script = [
			"expect [work] empty",
			"expect enabled [work] [other]",
			'reserve [work] x = "a", y = "t1"',
			'reserve [other] x = "a"',
			"expect not enabled [other]",
			"expect [work] count 1",
			"expect [other] count 1",
			'reserve [work] x = "b", y = "t2"',
			"expect [work] count 2",
			'complete [other] done x = "a"',
			"expect [other] empty",
			'complete [work] ok x = "a", y = "t1" <- ()',
			"expect [work] count 1",
			"complete [work] drop",
			"expect [work] empty",
			'expect (out_p) == 2 * "a"',
			"expect quiescent",
		].join("\n");
		const parsed = parsePlay(`${script}\n`);
		expect(parsed.diagnostics).toStrictEqual([]);
		expect(printPlay(parsed.document)).toBe(`${script}\n`);
		expect(runPlay(parsed.document, handlerNet)).toStrictEqual({ passed: true, played: 17, diagnostics: [] });

		// Empty-binding complete with explicit value round-trips parse, print, and playStepText.
		const noBindVal = parsePlay("complete [work] ok <- ()\n");
		expect(noBindVal.diagnostics).toStrictEqual([]);
		expect(printPlay(noBindVal.document)).toBe("complete [work] ok <- ()\n");
		expect(
			counterexamplePlay({
				net: undefined,
				path: [
					{
						kind: "complete",
						transition: transitionId("work"),
						binding: { x: "a", y: "t1" },
						variant: "ok",
						value: "ok",
					},
					{ kind: "complete", transition: transitionId("work"), binding: {}, variant: "drop", value: null },
				],
				marking: {},
				quiescent: false,
				empty: [],
			}),
		).toStrictEqual(['complete [work] ok x = "a", y = "t1" <- "ok"', "complete [work] drop"]);

		// Parse errors on malformed complete and handler expect statements.
		expect(parsePlay("complete [work]\n").diagnostics.map((d) => d.message)).toStrictEqual([
			"expected the name of the variant, found the end of the line",
		]);
		expect(parsePlay("expect [work] count bad\n").diagnostics.map((d) => d.message)).toStrictEqual([
			"expected a count of in-flight activations, found `bad`",
		]);

		const diagSummary = (
			text: string,
		): readonly { readonly code: string; readonly message: string; readonly details: readonly string[] }[] =>
			runPlay(parsePlay(text).document, handlerNet).diagnostics.map(({ code, message, details }) => ({
				code,
				message,
				details,
			}));

		// Fire on handler, unknown variant, wrong variant value colour, unknown handler, unknown transition in enabled.
		expect(diagSummary('fire [work] x = "a"\n')).toStrictEqual([
			{
				code: "PL203",
				message: "work is a handler; use reserve [work] and complete [work] <variant>",
				details: [],
			},
		]);
		expect(diagSummary("complete [work] missing\n")).toStrictEqual([
			{ code: "PL203", message: "transition work has no variant missing; its variants: ok, drop", details: [] },
		]);
		expect(diagSummary('complete [work] ok <- "bad"\n')).toStrictEqual([
			{ code: "PL207", message: 'token "bad" is not in UNIT, the colour set of variant ok of work', details: [] },
		]);
		expect(diagSummary("reserve [ghost]\nexpect [ghost] empty\nexpect enabled [ghost]\n")).toStrictEqual([
			{ code: "PL203", message: "transition ghost is not in the net", details: [] },
			{ code: "PL203", message: "transition ghost is not in the net", details: [] },
			{ code: "PL203", message: "transition ghost is not in the net", details: [] },
		]);

		// Runtime diagnostics: missing in-flight, ambiguous match, no match, quiescent with in-flight, handler counts.
		expect(diagSummary("complete [work] ok\n")).toStrictEqual([
			{ code: "PL301", message: "handler work has no in-flight activation to complete", details: [] },
		]);
		expect(
			diagSummary('reserve [work] x = "a", y = "t1"\nreserve [work] x = "b", y = "t2"\ncomplete [work] ok\n'),
		).toStrictEqual([
			{
				code: "PL302",
				message: "2 in-flight activations of [work] match; give the value of more variables",
				details: ["in-flight activations:", '  [work] x = "a", y = "t1"', '  [work] x = "b", y = "t2"'],
			},
		]);
		expect(diagSummary('reserve [work] x = "a", y = "t1"\ncomplete [work] ok x = "b"\n')).toStrictEqual([
			{
				code: "PL302",
				message: 'no in-flight activation of [work] x = "b" matches',
				details: ["in-flight activations:", '  [work] x = "a", y = "t1"'],
			},
		]);
		expect(
			diagSummary(
				'reserve [work] x = "a", y = "t1"\nreserve [work] x = "b", y = "t2"\nreserve [other] x = "a"\nexpect quiescent\n',
			),
		).toStrictEqual([
			{
				code: "PL307",
				message: "expected no transition to be enabled and no handler in flight; in flight: [work] [other]",
				details: [],
			},
		]);
		expect(diagSummary('reserve [work] x = "a", y = "t1"\nexpect [work] empty\n')).toStrictEqual([
			{ code: "PL307", message: "expected [work] to have no in-flight, but it has 1", details: [] },
		]);
		expect(diagSummary('reserve [work] x = "a", y = "t1"\nexpect [work] count 2\n')).toStrictEqual([
			{ code: "PL307", message: "expected [work] to have 2 in-flight, but it has 1", details: [] },
		]);

		// Multiple identical in-flight reservations are interchangeable and can complete one by one.
		const unitHandlerNet = lowered("(p) -> [h]\nhandler [h]\n  variant ok: -> (q)\nmarking initial (p) <- 2 * ()\n");
		const dupReserve = parsePlay(
			"reserve [h]\nreserve [h]\nexpect [h] count 2\ncomplete [h] ok\nexpect [h] count 1\ncomplete [h] ok\nexpect [h] empty\nexpect (q) == 2 * ()\nexpect quiescent\n",
		);
		expect(runPlay(dupReserve.document, unitHandlerNet)).toStrictEqual({ passed: true, played: 9, diagnostics: [] });
	});

	test("supports two-phase reserve/complete on plain consuming transitions, typed sources, and source-aware quiescence", () => {
		const sourceNet = lowered(
			[
				'colour Order = "a" | "b"',
				"place (paid): Order",
				"place (done): Order",
				"handler [arrive]",
				"  variant ok(o: Order): -o-> (paid)",
				"(paid) -o-> [route] -o-> (done)",
			].join("\n"),
		);

		const scenario = [
			"expect enabled [arrive]",
			"expect quiescent",
			'complete [arrive] ok <- "a"',
			'expect (paid) == "a"',
			'reserve [route] o = "a"',
			"expect (paid) empty",
			"expect [route] count 1",
			'complete [route] done o = "a"',
			"expect [route] empty",
			'expect (done) == "a"',
			"expect quiescent",
		].join("\n");
		const parsed = parsePlay(`${scenario}\n`);
		expect(parsed.diagnostics).toStrictEqual([]);
		expect(runPlay(parsed.document, sourceNet)).toStrictEqual({ passed: true, played: 11, diagnostics: [] });

		const badSourceSteps = runPlay(
			parsePlay("fire [arrive]\nreserve [arrive]\nexpect [arrive] count 0\n").document,
			sourceNet,
		);
		expect(badSourceSteps.passed).toBe(false);
		expect(badSourceSteps.diagnostics.map(({ code, message }) => ({ code, message }))).toStrictEqual([
			{ code: "PL203", message: "arrive is a typed source; use complete [arrive] <variant>" },
			{ code: "PL203", message: "source arrive has no in-flight activations; fire or complete it directly" },
			{ code: "PL203", message: "source arrive has no in-flight activations; fire or complete it directly" },
		]);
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
			const play = counterexamplePlay({
				net: withNet ? "mutex.pnet" : undefined,
				path: path.map((element) => ({ kind: "fire", ...element })),
				marking,
				quiescent,
				empty,
			});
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
