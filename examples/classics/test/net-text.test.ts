import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkNet } from "@petrus/net-check";
import { netPlayCommand } from "@petrus/net-play";
import { readNet } from "@petrus/net-text";
import { describe, expect, test } from "vitest";
import { initialMarking, mutualExclusion } from "../src/mutual-exclusion.ts";

const source = readFileSync(join(import.meta.dirname, "..", "nets", "mutual-exclusion.pnet"), "utf8");

describe("the classical nets as text", () => {
	test("the text of the mutual exclusion net has the places and the initial marking of src/mutual-exclusion.ts", () => {
		const read = readNet(source);
		expect(read.ok).toBe(true);
		const places = read.ok ? read.value.net.places.map(({ id, colourSet }) => [id, colourSet.name]) : [];
		const expected = mutualExclusion.places.map(({ id, colourSet }) => [id, colourSet.name]);
		expect(places.filter(([id]) => id !== "critical_busy")).toStrictEqual(expected);
		expect(read.ok ? read.value.initial : undefined).toStrictEqual(initialMarking(3));
	});

	test("proves the mutual exclusion net of nets/mutual-exclusion.pnet bounded, free of deadlock and with one holder", () => {
		const report = checkNet(source, { maxStates: 10_000 });
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ severity, code, message }) => `${severity}[${code}]: ${message}`)).toStrictEqual(
			[
				"note[PA301]: the net is bounded (proved on the state space)",
				"note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token, whatever the other places hold (proved on the state space)",
				"note[PA303]: every transition can occur (proved on the state space)",
				'note[PA304]: invariant "one holder" holds in every reachable marking (proved structurally: each transition keeps the sum)',
				'note[PA304]: invariant "each process in one stage" holds in every reachable marking (proved structurally: each transition keeps the sum)',
			],
		);
	});

	test("proves the order net of nets/order.pnet, whose tokens are records, bounded, free of deadlock and with its invariant", () => {
		const report = checkNet(readFileSync(join(import.meta.dirname, "..", "nets", "order.pnet"), "utf8"), {
			maxStates: 10_000,
		});
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ severity, code }) => `${severity}[${code}]`)).toStrictEqual([
			"note[PA301]",
			"note[PA302]",
			"note[PA303]",
			"note[PA304]",
		]);
	});

	test("plays the scenario of nets/order.play, which fires and expects record tokens", () => {
		const nets = join(import.meta.dirname, "..", "nets");
		const output = netPlayCommand([join(nets, "order.play")], (file) => readFileSync(file, "utf8"));
		expect(output.stdout).toBe(`${join(nets, "order.play")}: passed (10 steps played)\n`);
	});

	test("plays the scenario of nets/mutual-exclusion.play on the net it names", () => {
		const nets = join(import.meta.dirname, "..", "nets");
		const output = netPlayCommand([join(nets, "mutual-exclusion.play")], (file) => readFileSync(file, "utf8"));
		expect(output.stdout).toBe(`${join(nets, "mutual-exclusion.play")}: passed (14 steps played)\n`);
	});
});
