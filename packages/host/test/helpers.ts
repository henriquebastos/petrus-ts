import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Schema } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";
import type { Clock } from "@petrus/runtime";
import { onTestFinished } from "vitest";
import type { NonceSource, SetTimer } from "../src/index.ts";

/** Validates an unknown value with a `pi-schema` schema in tests without unsafe `as` casts. */
export function parseWith<T>(schema: Schema<T>, value: unknown): T {
	const checked = compile(schema).validate(value);
	if (!checked.ok) {
		throw new Error(`schema validation failed: ${checked.errors.map((e) => e.message).join("; ")}`);
	}
	return checked.value;
}

/** Shared background context for host tests. */
export const ctx: Context = BACKGROUND_CONTEXT;

type ArmedTimer = {
	readonly dueAt: number;
	readonly fire: () => void;
	cancelled: boolean;
};

/** Deterministic clock + timer seam for host, follower, and sensor tests. */
export type TestClock = Clock & {
	readonly setTimer: SetTimer;
	readonly advance: (ms: number) => void;
	readonly moveTo: (at: number) => void;
	readonly pendingCount: () => number;
};

/** Creates a deterministic clock and timer queue. */
export function createTestClock(initialMs = 1_000): TestClock {
	let nowMs = initialMs;
	const timers: ArmedTimer[] = [];

	const flushDue = (): void => {
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const entry of [...timers]) {
				if (!entry.cancelled && entry.dueAt <= nowMs) {
					entry.cancelled = true;
					progressed = true;
					entry.fire();
				}
			}
		}
	};

	return {
		now: () => nowMs,
		setTimer: (callback, delayMs) => {
			const entry: ArmedTimer = { dueAt: nowMs + Math.max(0, delayMs), fire: callback, cancelled: false };
			timers.push(entry);
			return () => {
				entry.cancelled = true;
			};
		},
		advance: (ms) => {
			nowMs += ms;
			flushDue();
		},
		moveTo: (at) => {
			if (at > nowMs) {
				nowMs = at;
			}
			flushDue();
		},
		pendingCount: () => timers.filter((t) => !t.cancelled).length,
	};
}

/** Creates a deterministic sequential nonce generator. */
export function createNonceSource(prefix = "nonce"): NonceSource {
	let seq = 0;
	return () => {
		seq += 1;
		return `${prefix}-${String(seq)}`;
	};
}

/** Creates a temporary directory automatically deleted when the current Vitest test ends. */
export function makeTempDir(prefix = "petrus-host-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	onTestFinished(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

/** Sample `.pnet` workflow with one human approval handler transition. */
export const humanGatePnet = `
net human_gate

colour Item = "ord-1" | "ord-2" | "ord-3"

place (pending): Item
place (published): Item
place (held): Item

(pending) -x-> [approve]
handler [approve]
  variant publish: -x-> (published)
  variant hold: -x-> (held)
`;

/** Sample `.pnet` workflow with an agent review followed by a human approval gate. */
export const agentThenHumanPnet = `
net review_flow

colour Item = "pr-1" | "pr-2"

place (incoming): Item
place (reviewed): Item
place (done): Item
place (rejected): Item

(incoming) -x-> [review]
handler [review]
  variant ok: -x-> (reviewed)
  variant err: -x-> (rejected)

(reviewed) -x-> [approve]
handler [approve]
  variant publish: -x-> (done)
  variant hold: -x-> (rejected)
`;

/** Sample pure `.pnet` workflow with an initial marking and no external handlers. */
export const pureOrderPnet = `
net pure_order

colour Item = "a" | "b"

place (ready): Item
place (done): Item

marking initial (ready) <- "a"

(ready) -x-> [finish] -x-> (done)

final (done)
`;
