import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import type { SaveReporter } from "../src/save-reporter.ts";
import { createSaveReporter } from "../src/save-reporter.ts";
import type { Timers } from "./timers.ts";
import { createTimers } from "./timers.ts";

/** Lets the promises of the deliveries that ended run their continuations. */
async function flush(): Promise<void> {
	for (let turn = 0; turn < 10; turn += 1) {
		await Promise.resolve();
	}
}

const settleMs = 100;

/** A reporter over fake timers. `deliver` is the host's delivery callback; by default it lands at once. */
function reporterOver(
	timers: Timers,
	deliver: (requestId: string) => Promise<unknown>,
): { readonly reporter: SaveReporter; readonly reports: unknown[] } {
	const reports: unknown[] = [];
	const report = (error: unknown): void => {
		reports.push(error);
	};
	const reporter = createSaveReporter({
		bootId: "boot",
		settleMs,
		setTimer: timers.setTimer,
		deliver,
		deliveryFailed: report,
	});
	return { reporter, reports };
}

describe("createSaveReporter", () => {
	test("delivers nothing before the quiet time ends, and one save when it ends", async () => {
		const timers = createTimers();
		const saves: string[] = [];
		const { reporter } = reporterOver(timers, (requestId) => Promise.resolve(saves.push(requestId)));
		reporter.fileChanged();
		timers.pass(settleMs - 1);
		expect(saves).toStrictEqual([]);
		timers.pass(1);
		await flush();
		expect(saves).toStrictEqual(["save:boot:1"]);
		expect(timers.armed()).toStrictEqual([]);
	});

	test.prop([fc.array(fc.integer({ min: 0, max: 2 * settleMs }), { maxLength: 12 })])(
		"gives one save for each run of notices that come closer than the quiet time, numbered from 1 in the boot",
		async (gaps) => {
			const timers = createTimers();
			const saves: string[] = [];
			const { reporter } = reporterOver(timers, (requestId) => Promise.resolve(saves.push(requestId)));
			reporter.fileChanged();
			for (const gap of gaps) {
				timers.pass(gap);
				await flush();
				reporter.fileChanged();
			}
			timers.pass(settleMs);
			await flush();
			const runs = gaps.filter((gap) => gap >= settleMs).length + 1;
			expect(saves).toStrictEqual(Array.from({ length: runs }, (_, index) => `save:boot:${String(index + 1)}`));
		},
	);

	test("a quiet time that ends while a delivery runs gives a second save when that delivery ended", async () => {
		const timers = createTimers();
		const saves: string[] = [];
		const first = Promise.withResolvers<undefined>();
		const { reporter } = reporterOver(timers, (requestId) => {
			saves.push(requestId);
			return saves.length === 1 ? first.promise : Promise.resolve();
		});
		reporter.fileChanged();
		timers.pass(settleMs);
		reporter.fileChanged();
		reporter.fileChanged();
		timers.pass(settleMs);
		await flush();
		expect(saves).toStrictEqual(["save:boot:1"]);
		first.resolve(undefined);
		await flush();
		expect(saves).toStrictEqual(["save:boot:1", "save:boot:2"]);
	});

	test("a delivery that fails is reported, and a later notice still gives a save", async () => {
		const timers = createTimers();
		const saves: string[] = [];
		const outage = new Error("the storage is away");
		const { reporter, reports } = reporterOver(timers, (requestId) => {
			saves.push(requestId);
			return saves.length === 1 ? Promise.reject(outage) : Promise.resolve();
		});
		reporter.fileChanged();
		timers.pass(settleMs);
		await flush();
		expect(reports).toStrictEqual([outage]);
		reporter.fileChanged();
		timers.pass(settleMs);
		await flush();
		expect(saves).toStrictEqual(["save:boot:1", "save:boot:2"]);
		expect(reports).toStrictEqual([outage]);
	});

	test("stop ends the quiet time with no save, waits for the current delivery, and later notices do nothing", async () => {
		const timers = createTimers();
		const saves: string[] = [];
		const first = Promise.withResolvers<undefined>();
		const { reporter } = reporterOver(timers, (requestId) => {
			saves.push(requestId);
			return first.promise;
		});
		reporter.fileChanged();
		timers.pass(settleMs);
		reporter.fileChanged();
		let stopped = false;
		const stopping = reporter.stop().then(() => {
			stopped = true;
		});
		await flush();
		expect({ stopped, armed: timers.armed() }).toStrictEqual({ stopped: false, armed: [] });
		first.resolve(undefined);
		await stopping;
		reporter.fileChanged();
		timers.pass(settleMs);
		await flush();
		expect(saves).toStrictEqual(["save:boot:1"]);
		expect(timers.armed()).toStrictEqual([]);
	});

	test("a quiet time that ended while a delivery ran gives no save after a stop", async () => {
		const timers = createTimers();
		const saves: string[] = [];
		const first = Promise.withResolvers<undefined>();
		const { reporter } = reporterOver(timers, (requestId) => {
			saves.push(requestId);
			return first.promise;
		});
		reporter.fileChanged();
		timers.pass(settleMs);
		reporter.fileChanged();
		timers.pass(settleMs);
		const stopping = reporter.stop();
		first.resolve(undefined);
		await stopping;
		await flush();
		expect(saves).toStrictEqual(["save:boot:1"]);
	});
});
