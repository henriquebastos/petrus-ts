import fc from "fast-check";
import { expect, test } from "vitest";
import { analyze, readCaptured } from "../src/analysis.ts";

const source = 'use part = "parts/part.pnet"';

test("keeps imported diagnostic locations on admission and cold recovery", () => {
	const input = {
		source,
		modules: { "parts/part.pnet": 'use route = "../route.pnet"', "route.pnet": "net route\nplace (item): Missing" },
	};
	const { lowered, report } = analyze(input);
	expect(lowered).toBeUndefined();
	expect(report).toMatchObject({
		passed: false,
		inconclusive: false,
		noArrivals: null,
		plays: [],
		scenario: null,
		diagnostics: [{ code: "PT202", span: { line: 2, file: "route.pnet" } }],
	});
	expect(() => readCaptured(input)).toThrow(/route\.pnet:2:.*PT202/);
});

test("rejects missing, inherited and cyclic imports without a filesystem fallback", () => {
	const inherited = {};
	Object.setPrototypeOf(inherited, { "parts/part.pnet": "(inbox) -> [route] -> (done)" });
	for (const modules of [undefined, inherited, { "parts/part.pnet": 'use loop = "../workflow.pnet"' }]) {
		const { report } = analyze({ source, modules });
		expect(report.diagnostics[0]?.code).toBe("PT217");
		expect(report.passed).toBe(false);
	}
});

test("refuses aliases for the entry and paths outside the bundle", () => {
	for (const file of [
		"workflow.pnet",
		"scenario.pnet",
		"./nested.pnet",
		"../escape.pnet",
		"/other.pnet",
		"a/../other.pnet",
		"a\\b.pnet",
		"C:/net.pnet",
	]) {
		const input = { source: `use part = ${JSON.stringify(file)}`, modules: { [file]: "net part" } };
		expect(analyze(input).lowered).toBeUndefined();
		expect(() => readCaptured(input)).toThrow(/path/);
	}
});

test("bounds the count and text of captured modules, plays, scenarios and entry files", () => {
	const huge = " ".repeat(65_537);
	const files = Array.from({ length: 65 }, (_, index) => [`file${String(index)}.pnet`, "net part"] as const);
	for (const input of [
		{ source: huge },
		{ source, scenario: huge },
		{ source, plays: [huge] },
		{ source, modules: { "parts/part.pnet": huge } },
		{ source, modules: Object.fromEntries(files) },
		{ source, plays: files.map(() => "expect quiescent") },
	]) {
		const { report } = analyze(input);
		expect(report.passed).toBe(false);
		expect(report.diagnostics[0]?.message).toMatch(/limit/);
	}
});

test("counts each alias before composing a diamond of repeated imports", () => {
	const modules = Object.fromEntries(
		Array.from({ length: 10 }, (_, index) => [
			`part${String(index)}.pnet`,
			index === 0
				? "net leaf"
				: `use left = "part${String(index - 1)}.pnet"\nuse right = "part${String(index - 1)}.pnet"`,
		]),
	);
	const input = { source: 'use part = "part9.pnet"', modules };
	expect(() => readCaptured(input)).toThrow(/limit/);
	const repeated = ["first", "second", "third", "fourth"].map((name) => `use ${name} = "part.pnet"`).join("\n");
	expect(() => readCaptured({ source: repeated, modules: { "part.pnet": " ".repeat(65_536) } })).toThrow(/limit/);
});

test("counts repeated terms across aliases, markings, chained arcs and variant outputs before lowering", () => {
	const modules = {
		"part.pnet": `(request) -100 * ()-> [send]
handler [send]
  variant ok: -200 * ()-> (done)
marking initial (request) <- 212 * ()`,
	};
	const twice = 'use left = "part.pnet"\nuse right = "part.pnet"';
	expect(readCaptured({ source: twice, modules }).handlers).toHaveLength(2);
	const input = { source: `${twice}\nuse third = "part.pnet"`, modules };
	expect(analyze(input).report.diagnostics[0]).toMatchObject({ span: { file: "part.pnet", line: 1 } });
	expect(() => readCaptured(input)).toThrow(/1024/);
});

test("shares the marking limit with the scenario and bounds each play separately", () => {
	const input = {
		source: "[order] -10 * ()-> (inbox)",
		scenario: "marking initial (inbox) <- 1015 * ()\nfinal (inbox)",
		plays: ["fire [order]", "inject (inbox) <- 1000 * ()\nexpect (inbox) == 25 * ()"],
	};
	const { report } = analyze(input);
	expect(report.passed).toBe(false);
	expect(report.scenario?.diagnostics[0]?.message).toMatch(/1024/);
	expect(report.plays[1]).toMatchObject({ passed: false, played: 0, diagnostics: [{ span: { line: 2 } }] });
});

test("bounds products of input and read domains before any play or proof", () => {
	const names = Array.from({ length: 10 }, (_, index) => `item${String(index)}`);
	const module = `colour Flag = true | false
colour Pair = { left: Flag, right: Flag }
place (flags): Flag
place (pairs): Pair
(flags) -${names.join(", ")}-> [combine]
(pairs) -pair->? [combine]`;
	const base = { source, modules: { "parts/part.pnet": module } };
	expect(readCaptured(base).net.transitions).toHaveLength(1);
	const input = {
		source,
		modules: { "parts/part.pnet": `${module}\n(flags) -extra->? [combine]` },
		plays: ["expect quiescent"],
	};
	const { report } = analyze(input);
	expect(report).toMatchObject({
		passed: false,
		noArrivals: null,
		plays: [],
		diagnostics: [{ span: { file: "parts/part.pnet", line: 5 } }],
	});
	expect(() => readCaptured(input)).toThrow(/4096/);
});

function resultNet(fields: number, variants: number): string {
	const flags = Array.from({ length: fields }, (_, index) => `bit${String(index)}: Flag`);
	const outcomes = Array.from({ length: variants }, (_, index) => `variant result${String(index)}(bits: Flags):`);
	return `colour Flag = true | false | true
colour Flags = { ${flags.join(", ")} }
(ready) -> [run]
handler [run]
${outcomes.join("\n")}`;
}

test("bounds total result expansion across variants and imported aliases before analysis", () => {
	const modules = { "part.pnet": resultNet(6, 8) };
	const twice = 'use first = "part.pnet"\nuse second = "part.pnet"';
	expect(readCaptured({ source: twice, modules }).handlers).toHaveLength(2);
	const input = { source: `${twice}\nuse third = "part.pnet"`, modules };
	expect(() => readCaptured(input)).toThrow(/result.*1024/);
	const { report } = analyze(input);
	expect(report).toMatchObject({
		passed: false,
		noArrivals: null,
		diagnostics: [{ span: { file: "part.pnet", line: 5 } }],
	});
});

test("charges every result value, copied output arc and implicit plain result", () => {
	const atLimit = resultNet(10, 1);
	expect(readCaptured({ source: atLimit }).handlers).toHaveLength(1);
	for (const text of [
		resultNet(11, 1),
		`${atLimit}\nvariant other:`,
		`${atLimit}\n(queue) -> [route] -> (done)`,
		`${atLimit} -> (first), -> (second)`,
	]) {
		expect(() => readCaptured({ source: text })).toThrow(/result.*1024/);
	}
});

test("keeps implicit UNIT bindings and reports unknown record fields at their declarations", () => {
	const implicit = "(queue) -item-> [send] -item-> (done)\nmarking initial (queue) <- ()\nfinal (done)";
	expect(analyze({ source: implicit }).report.passed).toBe(true);
	const missing = "colour Record = { item: Missing }\nplace (queue): Record";
	expect(analyze({ source: missing }).report.diagnostics[0]).toMatchObject({ code: "PT202", span: { line: 1 } });
});

test("reports arbitrary text errors without losing their source lines", () => {
	fc.assert(
		fc.property(fc.string(), (text) => {
			const input = { source: `net demo\n@${text}` };
			const { report } = analyze(input);
			expect(report.diagnostics[0]?.span.line).toBe(2);
			expect(report.passed).toBe(false);
			expect(() => readCaptured(input)).toThrow(/workflow\.pnet:2:/);
		}),
	);
});
