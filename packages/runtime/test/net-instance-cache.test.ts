import type { ConversationId } from "@earendil-works/pi-durable";
import { indexMarking } from "@petrus/petri-net";
import { describe, expect, test } from "vitest";
import { createNetInstanceCache } from "../src/net-instance-cache.ts";
import { contested, ready } from "./properties.ts";

// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- opaque branded numeric id for cache unit tests.
const conv = (n: number): ConversationId => n as ConversationId;

describe("createNetInstanceCache", () => {
	test("takes and transfers ownership, generates monotonic unique stamps, and evicts oldest entries past capacity", () => {
		const cache = createNetInstanceCache("nonce-a", 2);
		const s1 = cache.nextStamp();
		const s2 = cache.nextStamp();
		expect(s1).not.toBe(s2);

		const idx1 = indexMarking(contested, { [ready.id]: ["j1"] });
		const idx2 = indexMarking(contested, { [ready.id]: ["j2"] });
		const idx3 = indexMarking(contested, {});

		cache.put(conv(1), { stamp: s1, indexed: idx1 });
		cache.put(conv(2), { stamp: s2, indexed: idx2 });
		// Putting a third entry evicts conv(1).
		cache.put(conv(3), { stamp: cache.nextStamp(), indexed: idx3 });

		expect(cache.take(conv(1))).toBeUndefined();
		const taken = cache.take(conv(2));
		expect(taken?.stamp).toBe(s2);
		expect(taken?.indexed).toBe(idx2);
		// Second take returns undefined because ownership was transferred.
		expect(cache.take(conv(2))).toBeUndefined();
	});

	test("replacing an entry makes it newer than its neighbors", () => {
		const cache = createNetInstanceCache("worker", 2);
		const indexed = indexMarking(contested, {});
		const put = (id: number): void => {
			cache.put(conv(id), { stamp: cache.nextStamp(), indexed });
		};
		put(1);
		put(2);
		put(1);
		put(3);
		expect(cache.take(conv(2))).toBeUndefined();
		expect(cache.take(conv(1))?.stamp).toBe("worker-0000000000000003");
	});

	test("zero capacity drops entries immediately", () => {
		const cache = createNetInstanceCache("nonce-zero", 0);
		cache.put(conv(1), { stamp: cache.nextStamp(), indexed: indexMarking(contested, {}) });
		expect(cache.take(conv(1))).toBeUndefined();
	});
});
