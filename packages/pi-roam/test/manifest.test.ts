import { readCaptured } from "../src/analysis.ts";
import { test, expect } from "vitest";
import { readNet } from "@petrus/net-text";
import { scriptedAgentPort } from "@petrus/drivers";
import { parseBundle, bindBundle, scriptOf, targetsOf } from "../src/manifest.ts";
const source = `net review
place (ready): UNIT
(ready) -> [read]
handler [read]
  variant ok: -> (done)
marking initial (ready) <- ()
final (done)`;
const config = { target: "1", code: 'return {variant:"ok",value:null}', allowedTools: ["read"], timeoutMs: 5000 };
const script = { driver: "script", config } as const;
function bind(read: unknown): ReturnType<typeof bindBundle> {
	const lowered = readNet(source);
	if (!lowered.ok) throw Error("fixture");
	const bundle = parseBundle({ source, bindings: { read } });
	return bindBundle(
		bundle,
		lowered.value,
		{ clock: { now: () => 0 }, agentPort: scriptedAgentPort(), namespace: "test" },
		[],
	);
}

test("pins scripts to a concrete target and refuses implicit or executable bindings", () => {
	expect(bind(script).executions).toHaveLength(1);
	expect(scriptOf(script)).toEqual(config);
	expect(scriptOf(undefined)).toBeUndefined();
	expect(scriptOf({ driver: "human", config: { prompt: "go" } })).toBeUndefined();
	expect(bind({ driver: "agent", config: { conversationId: "1", prompt: "review" } }).executions).toHaveLength(1);
	expect(bind({ driver: "human", config: { prompt: "review" } }).executions).toHaveLength(1);
	expect(bind({ driver: "delay", config: { delayMs: 10, variant: "ok" } }).executions).toHaveLength(1);
	expect(() => bind({ driver: "agent", config: { prompt: "review" } })).toThrow(/conversationId/);
	expect(() => bind({ driver: "script", config: { ...config, replay: "safe" } })).toThrow(/script/);
	expect(() => bind({ driver: "shell", config: {} })).toThrow(/bundle/);
	expect(() => parseBundle({ source, extra: 1 })).toThrow(/bundle/);
	expect(() => parseBundle({ source: "a".repeat(300000) })).toThrow(/size/);
	expect(parseBundle({ source }).bindings).toBeUndefined();
});

test("captures nested binding data and requires a binding for exactly each consuming handler", () => {
	const original = structuredClone(script);
	const bundle = parseBundle({ source, bindings: { read: original } });
	original.config.allowedTools.push("bash");
	expect(scriptOf(bundle.bindings?.read)?.allowedTools).toEqual(["read"]);
	const env = { clock: { now: () => 0 }, namespace: "pin" };
	function check(text: string, bindings: unknown): ReturnType<typeof bindBundle> {
		const input = parseBundle({ source: text, modules: { "review.pnet": source }, bindings });
		return bindBundle(input, readCaptured(input), env, []);
	}
	expect(() => check(source, {})).toThrow(/unbound/);
	expect(() => check("(ready) -> [read] -> (done)", { read: script })).toThrow(/unknown handler/);
	expect(() => check("handler [read]\n  variant ok: -> (done)", { read: script })).toThrow(/source transition/);
	expect(check('use lens = "review.pnet"', { "lens.read": script }).executions).toHaveLength(1);
});

test("refuses a human choice whose result requires a non-null value", () => {
	const bundle = parseBundle({
		source: `colour Verdict = "ok" | "bad"
place (done): Verdict
(ready) -> [gate]
handler [gate]
  variant selected(v: Verdict): -v-> (done)`,
		bindings: { gate: { driver: "human", config: { prompt: "Which verdict?" } } },
	});
	expect(() => bindBundle(bundle, readCaptured(bundle), { namespace: "pin", clock: { now: () => 0 } }, [])).toThrow(
		/null/,
	);
});

test("pins one target per distinct conversation, never a workflow default", () => {
	expect(targetsOf(parseBundle({ source }))).toEqual(new Set());
	const agent = { driver: "agent", config: { conversationId: "2", prompt: "review" } };
	const human = { driver: "human", config: { prompt: "OK?" } };
	expect(
		targetsOf(parseBundle({ source, bindings: { read: script, review: agent, qa: agent, approve: human } })),
	).toEqual(new Set(["1", "2"]));
});
