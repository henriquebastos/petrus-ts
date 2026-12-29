import { expect, test } from "vitest";
import { analyze, readCaptured } from "../src/analysis.ts";

const closed = `(queue) -> [send] -> (done)
marking initial (queue) <- ()
final (done)`;
const open = `[arrive] -> (queue) -> [send] -> (done)`;
const scenario = `marking initial (queue) <- ()
final (done)`;
const arrival = `net "workflow.pnet"
fire [arrive]
fire [send]
expect (done) count 1`;
const workflow = { source: open, scenario, plays: [arrival] };

test("checks the captured graph and plays without running handler bindings", () => {
	const source = `(ready) -> [review]
handler [review]
  variant approved: -> (done)
  variant blocked: -> (failed)
marking initial (ready) <- ()
final (done), (failed)
invariant "one review" (ready) + [review] + (done) + (failed) = 1`;
	const plays = ["reserve [review]\ncomplete [review] blocked\nexpect (failed) count 1"];
	const { lowered, report } = analyze({ source, plays });
	expect(lowered?.handlers.map(({ id }) => id)).toEqual(["review"]);
	expect(report).toMatchObject({
		passed: true,
		inconclusive: false,
		diagnostics: [],
		scenario: null,
		noArrivals: { passed: true },
		plays: [{ passed: true, played: 3, arrival: false }],
	});
	expect(report.noArrivals?.diagnostics).toContainEqual(
		expect.objectContaining({ code: "PA304", proof: "structural" }),
	);
	expect(JSON.parse(JSON.stringify(report))).toEqual(report);
});

test("retains lines and replayable counterexamples when a closed workflow stops outside its final marking", () => {
	const { report } = analyze({ source: closed.replace("final (done)", "final (queue)") });
	expect(report.passed).toBe(false);
	const deadlock = report.noArrivals?.diagnostics.find(({ code }) => code === "PA302");
	expect(deadlock).toMatchObject({ severity: "error", span: { line: 3, column: 1 } });
	expect(deadlock?.details.join("\n")).toContain('net "workflow.pnet"');
	expect(deadlock?.details.join("\n")).toContain("reserve [send]");
	expect(JSON.parse(JSON.stringify(report))).toEqual(report);
});

test("checks a finite scenario separately from an arrival play and restores only the deployed marking", () => {
	const { report, lowered } = analyze(workflow);
	expect(report).toMatchObject({
		passed: true,
		inconclusive: false,
		noArrivals: { passed: false },
		scenario: { passed: true },
		plays: [{ arrival: true, played: 3 }],
	});
	expect(
		report.noArrivals?.diagnostics.filter(({ severity }) => severity === "error").map(({ code }) => code),
	).toEqual(["PA302", "PA303"]);
	expect(lowered?.initial).toEqual({});
	expect(lowered?.finals).toBeUndefined();
	expect(readCaptured(workflow).initial).toEqual({});
});

test("checks qualified typed arrivals and fused places using only captured files", () => {
	const source = `use input = "./parts/input.pnet"
use output = "./send.pnet"
fuse input.queue = output.queue`;
	const modules = {
		"parts/input.pnet": `colour Order = "a" | "b"
place (queue): Order
handler [arrive]
  variant ok(o: Order): -o-> (queue)`,
		"send.pnet": `colour Order = "b" | "a"
place (queue): Order
place (done): Order
(queue) -o-> [send] -o-> (done)`,
	};
	const input = {
		source,
		modules,
		scenario: 'marking initial (output.queue) <- "b"\nfinal (output.done)',
		plays: [
			'net "./workflow.pnet"\ncomplete [input.arrive] ok <- "a"\nfire [output.send]\nexpect (output.done) == "a"',
		],
	};
	expect(analyze(input).report).toMatchObject({ passed: true, plays: [{ arrival: true }] });
	expect(readCaptured(input).net.transitions.map(({ id }) => id)).toEqual(["input.arrive", "output.send"]);
});

test("replays a scenario counterexample using only the scenario marking", () => {
	const input = { ...workflow, scenario: "marking initial (queue) <- ()\nfinal (queue)" };
	const deadlock = analyze(input).report.scenario?.diagnostics.find(({ code }) => code === "PA302");
	const counterexample = deadlock?.details.filter((line) => line.startsWith("  ")).join("\n") ?? "";
	expect(counterexample).toContain('net "scenario.pnet"');
	const { report } = analyze({ ...input, plays: [counterexample] });
	expect(report.plays[0]).toMatchObject({ passed: true, arrival: false });
	expect(report.passed).toBe(false);
});

test("only an arrival on the deployed marking can satisfy admission", () => {
	const play = 'net "./scenario.pnet"\nfire [arrive]\nexpect (queue) count 2';
	const { report } = analyze({ ...workflow, plays: [play] });
	expect(report.plays[0]).toMatchObject({ passed: true, arrival: false });
	expect(report.passed).toBe(false);
	expect(analyze({ ...workflow, plays: [play, arrival] }).report.passed).toBe(true);
	expect(analyze({ source: open, plays: [play] }).report.plays[0]?.passed).toBe(false);
});

test("requires an explicit source firing, not an injection or an enabled source", () => {
	for (const plays of [[], ["inject (queue) <- ()\nfire [send]"], ["expect enabled [arrive]"]]) {
		const { report } = analyze({ ...workflow, plays });
		expect(report.passed).toBe(false);
		expect(report.diagnostics[0]?.message).toMatch(/source/);
	}
});

test("requires all plays to parse, name the captured entry and pass on the base marking", () => {
	const plays = [arrival, "fire [arrive]\nbad step", 'net "elsewhere.pnet"\nfire [arrive]', "expect (queue) count 1"];
	const { report } = analyze({ ...workflow, plays });
	expect(report.passed).toBe(false);
	expect(report.plays).toMatchObject([
		{ passed: true, arrival: true },
		{ passed: false, played: 0, diagnostics: [{ span: { line: 2 } }] },
		{ passed: false, played: 0, diagnostics: [{ code: "PL201", span: { line: 1 } }] },
		{ passed: false, played: 0, diagnostics: [{ code: "PL307" }] },
	]);
});

test("requires a scenario with an initial marking exactly when the graph has sources", () => {
	const missing = analyze({ source: open, plays: [arrival] }).report;
	expect(missing).toMatchObject({ passed: false, scenario: null });
	expect(missing.diagnostics[0]?.message).toMatch(/scenario/);
	const extra = analyze({ source: closed, scenario }).report;
	expect(extra.passed).toBe(false);
	expect(extra.diagnostics[0]?.message).toMatch(/scenario/);
	const empty = analyze({ ...workflow, scenario: "final (done)" }).report;
	expect(empty.passed).toBe(false);
	expect(empty.scenario?.diagnostics[0]?.message).toMatch(/marking initial/);
});

test("rejects any scenario statement that changes the captured graph or its invariants", () => {
	for (const extra of [
		"(done) -> [undo] -> (queue)",
		"guard [send] `false`",
		'use x = "x.pnet"',
		'invariant "none" (done) = 0',
	]) {
		const { report } = analyze({ ...workflow, scenario: `${scenario}\n${extra}` });
		expect(report.passed).toBe(false);
		expect(report.scenario?.diagnostics[0]).toMatchObject({
			span: { file: "scenario.pnet", line: 3 },
			severity: "error",
		});
	}
});

test("reports syntax, token, and deadlock errors at the suffix line", () => {
	for (const [suffix, code] of [
		["bad statement", "PT103"],
		["marking initial (queue) <- 1", "PT207"],
		["final (queue)", "PA302"],
	] as const) {
		const { report } = analyze({ ...workflow, scenario: `marking initial (queue) <- ()\n${suffix}` });
		expect(report.passed).toBe(false);
		expect(report.scenario?.diagnostics.find((finding) => finding.code === code)?.span).toMatchObject({
			file: "scenario.pnet",
			line: 2,
		});
	}
});

test("a passing scenario cannot excuse a broken invariant without arrivals", () => {
	const source = `${open}\ninvariant "one order" (queue) + [send] + (done) = 1`;
	const { report } = analyze({ ...workflow, source });
	expect(report).toMatchObject({ passed: false, scenario: { passed: true } });
	expect(report.noArrivals?.diagnostics).toContainEqual(expect.objectContaining({ code: "PA304", severity: "error" }));
});

test("a finite scenario cannot excuse unbounded growth without arrivals", () => {
	const source = `colour Mode = "go" | "stop"
place (ready): Mode
place (halt): Mode
[stop] -"go"-> (halt)
[stop] -"stop"-> (ready)
(ready) -mode-> [repeat] -mode-> (ready)
[repeat] -"stop"-> (halt)
(halt) -mode->0 [repeat]
marking initial (ready) <- "go"`;
	const stopped = `marking initial (halt) <- "go"
marking initial (ready) <- "stop"
final (ready) + (halt)`;
	const { report } = analyze({ source, scenario: stopped, plays: ["fire [stop]"] });
	expect(report).toMatchObject({ passed: false, scenario: { passed: true }, plays: [{ arrival: true }] });
	expect(report.noArrivals?.diagnostics).toContainEqual(expect.objectContaining({ code: "PA301", severity: "error" }));
});

function routes(length: number): string {
	const chain = Array.from(
		{ length },
		(_, index) => `(stage${String(index)}) -> [move${String(index)}] -> (stage${String(index + 1)})`,
	);
	return ["marking initial (stage0) <- ()", ...chain].join("\n");
}

test("a token growth budget can stop a search before 10000 states without claiming proof", () => {
	const source = `${routes(35)}\n(stage35) -> [split] -901 * ()-> (done)\nfinal (done)`;
	const { report } = analyze({ source });
	expect(report).toMatchObject({ passed: true, inconclusive: true });
	const bound = report.noArrivals?.diagnostics.find(({ code }) => code === "PA301");
	expect(bound?.severity).toBe("warning");
	expect(bound?.message).not.toContain("10000");
});

test("finds repeatable growth after 33 routes without retaining 10000 growing markings", () => {
	const source = `${routes(33)}\n(stage33) -> [copy] -> (stage33)\n[copy] -100 * ()-> (copies)`;
	const { report } = analyze({ source });
	expect(report.passed).toBe(false);
	const bound = report.noArrivals?.diagnostics.find(({ code }) => code === "PA301");
	expect(bound?.severity).toBe("error");
	expect(bound?.details.join("\n")).toContain("repeat");
});

test("reports an incomplete search at 10000 states as inconclusive, not proved", () => {
	const source = Array.from(
		{ length: 9 },
		(_, index) =>
			`(ready${String(index)}) -> [send${String(index)}] -> (done)\nmarking initial (ready${String(index)}) <- ()`,
	).join("\n");
	const { report } = analyze({ source: `${source}\nfinal (done)` });
	expect(report).toMatchObject({ passed: true, inconclusive: true });
	const bound = report.noArrivals?.diagnostics.find(({ code }) => code === "PA301");
	expect(bound?.severity).toBe("warning");
	expect(bound?.message).toContain("10000");
});
