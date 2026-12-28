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
		expect(places).toStrictEqual(expected);
		expect(read.ok ? read.value.initial : undefined).toStrictEqual(initialMarking(3));
	});

	test("proves the mutual exclusion net of nets/mutual-exclusion.pnet bounded, free of deadlock and with one holder", () => {
		const report = checkNet(source, { maxStates: 10_000 });
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ severity, code, message }) => `${severity}[${code}]: ${message}`)).toStrictEqual(
			[
				"note[PA301]: the net is bounded (proved on the state space)",
				"note[PA302]: the net stops only in a final marking: one where each place of a final alternative holds a token and every other place is empty (proved on the state space)",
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

	test("an order net without auto_approve leaves the small order in (received), which is not final, and plays it", () => {
		// The trial's case: before `final` was exact, a token left in (received) still counted as final.
		const nets = join(import.meta.dirname, "..", "nets");
		const stuck = readFileSync(join(nets, "order.pnet"), "utf8")
			.split("\n")
			.filter((line) => !line.includes("auto_approve"))
			.join("\n");
		const report = checkNet(stuck, { maxStates: 10_000, netFile: "order.pnet" });
		const deadlock = report.diagnostics.find(({ code }) => code === "PA302");
		expect(report.passed).toBe(false);
		expect(deadlock?.severity).toBe("error");
		const play = (deadlock?.details ?? []).filter((line) => line.startsWith("  ")).map((line) => line.slice(2));
		expect(play.filter((line) => line.startsWith("expect"))).toStrictEqual([
			'expect (received) == {"id": 1, "amount": 50}',
			'expect (shipped) == {"id": 2, "total": 510}',
			"expect (in_review) empty",
			"expect (approved) empty",
			"expect quiescent",
		]);
		const files = new Map([
			[join(nets, "stuck.play"), `${play.join("\n")}\n`],
			[join(nets, "order.pnet"), stuck],
		]);
		expect(netPlayCommand([join(nets, "stuck.play")], (file) => files.get(file)).stdout).toBe(
			`${join(nets, "stuck.play")}: passed (11 steps played)\n`,
		);
	});

	test("proves and plays the watchdog net", () => {
		const nets = join(import.meta.dirname, "..", "nets");
		const text = readFileSync(join(nets, "watchdog.pnet"), "utf8");
		const read = readNet(text);
		expect(read.ok ? read.value.initial : undefined).toStrictEqual({
			clock: [0],
			running: [
				{ id: "a", deadline: 1 },
				{ id: "b", deadline: 2 },
			],
		});
		const report = checkNet(text, { maxStates: 10_000 });
		expect(report.passed).toBe(true);
		expect(report.diagnostics.map(({ code, proof }) => [code, proof])).toStrictEqual([
			["PA301", "state-space"],
			["PA302", "state-space"],
			["PA303", "state-space"],
			["PA304", "structural"],
			["PA304", "structural"],
		]);
		expect(report.diagnostics[0]?.details).toContain("(answered) holds at most 2");
		const play = join(nets, "watchdog.play");
		expect(netPlayCommand([play], (file) => readFileSync(file, "utf8")).stdout).toBe(
			`${play}: passed (22 steps played)\n`,
		);
	});

	test("without the answer inhibitor, the watchdog can accumulate answers forever", () => {
		const text = readFileSync(join(import.meta.dirname, "..", "nets", "watchdog.pnet"), "utf8");
		const repeated = text.replace("(answered) -`j.id`->0 [answer]", "");
		const report = checkNet(repeated, { maxStates: 200 });
		expect(report.passed).toBe(false);
		expect(report.diagnostics[0]?.message).toContain("place answered is unbounded");
		expect(report.diagnostics[0]).toMatchObject({
			code: "PA301",
			severity: "error",
			details: [
				"path: nothing; the initial marking",
				'repeat: reserve [answer] j = {"id": "a", "deadline": 1}',
				'repeat: complete [answer] received j = {"id": "a", "deadline": 1}',
			],
		});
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
