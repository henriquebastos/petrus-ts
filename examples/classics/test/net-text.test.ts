import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkNet } from "@petrus/net-check";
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
				"note[PA301]: the net is bounded",
				"note[PA302]: the net stops only in a final marking",
				"note[PA303]: every transition can occur",
				'note[PA304]: invariant "one holder" holds in every reachable marking',
				'note[PA304]: invariant "each process in one stage" holds in every reachable marking',
			],
		);
	});
});
