import { expect, test } from "vitest";
import { sessionAccess } from "../worker/restoration.ts";

test("restore failures reach every reader and a later registry notification can retry", async () => {
	const active = {};
	const access = sessionAccess<object, string>(() => active);
	const failing = Promise.withResolvers<string>();
	const restored = access.restore(active, () => failing.promise);
	const first = access.read(),
		second = access.read();
	failing.reject(new Error("restore failed"));
	for (const waiting of [restored, first, second, access.read()])
		await expect(waiting).rejects.toThrow("restore failed");
	await access.restore(active, () => Promise.resolve("recovered"));
	await expect(access.read()).resolves.toBe("recovered");
});

test("a replacement harness cannot use handles or registrations from the retired generation", async () => {
	let active: object | undefined = {};
	const access = sessionAccess<object, string>(() => active);
	const former = active;
	const pending = Promise.withResolvers<string>();
	const previous = access.restore(former, () => pending.promise);
	const reader = access.read();
	active = {};
	await expect(access.read()).rejects.toThrow(/unavailable/);
	await access.restore(active, () => Promise.resolve("new"));
	pending.resolve("retired");
	await previous;
	await expect(reader).rejects.toThrow(/unavailable/);
	expect(await access.read()).toBe("new");
	active = undefined;
	await expect(access.read()).rejects.toThrow(/unavailable/);
});
