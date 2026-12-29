import { BACKGROUND_CONTEXT as ctx, constant, untilAborted } from "@earendil-works/pi-roam/v1";
import type { Watchable } from "@earendil-works/pi-roam/v1";
import { expect, test } from "vitest";
import type { Access } from "../src/sharing-policy.ts";
import { onWorker, isCurrent, atOrigin, authorized, matches, publisher, rights } from "../src/sharing-policy.ts";
const location = { project: "lab", isProject: true, visible: true, depth: 0 };
const writer = { parent: "lab", ticks: ["read", "send"] };
const full = { read: true, send: true, publish: true };
const none = { read: false, send: false, publish: false };

test("only a person can link two different sessions in the same direct project", () => {
	expect(publisher({ kind: "person" }, "inspection", "window")).toBe(true);
	expect(publisher({ kind: "person" }, "window", "window")).toBe(false);
	expect(publisher({ kind: "agent" }, "inspection", "window")).toBe(false);
	expect(rights(location, writer, writer)).toEqual(full);
	expect(rights({ ...location, isProject: false }, writer, writer)).toEqual(none);
	expect(rights({ ...location, visible: false }, writer, writer)).toEqual(none);
	expect(rights({ ...location, depth: undefined }, writer, writer)).toEqual({ ...none, publish: true });
	expect(rights({ ...location, depth: 1 }, writer, writer)).toEqual({ ...none, publish: true });
	for (const peer of [
		{ parent: "nested", ticks: writer.ticks },
		{ parent: "lab", ticks: null },
	]) {
		expect(rights(location, writer, peer)).toEqual(none);
		expect(rights(location, peer, writer)).toEqual(none);
	}
	const reader = { ...writer, ticks: ["read"] };
	expect(rights(location, reader, writer)).toEqual({ ...none, read: true });
	expect(rights(location, writer, reader)).toEqual({ ...none, read: true });
});

test("a report must match both the published source run and the exact transition", () => {
	const report = { sourceRun: "12", transition: "inspection.report" };
	expect(matches(report, report)).toBe(true);
	expect(matches(null, report)).toBe(false);
	expect(matches(report, { ...report, sourceRun: "13" })).toBe(false);
	expect(matches(report, { ...report, transition: "window.record" })).toBe(false);
});

test("a denied call never reaches the worker and a later loss of access suppresses a result", async () => {
	const call = (): Promise<string> => Promise.resolve("inspection");
	expect(
		await authorized(constant(none), "read", ctx, () => {
			throw new Error("Unexpected call");
		}),
	).toBeNull();
	expect(await authorized(constant(full), "read", ctx, call)).toBe("inspection");
	const access: Watchable<Access> & { value: Access } = {
		value: full,
		watch: (context) => constant(full).watch(context),
	};
	expect(
		await authorized(access, "read", ctx, () => {
			access.value = none;
			return call();
		}),
	).toBeNull();
});

test("a failed access watch or a withdrawn right cancels an in-flight report", async () => {
	for (const kind of ["lost", "failed"]) {
		const access: Watchable<Access> = {
			value: full,
			async watch(context) {
				const handle = await constant(full).watch(context);
				return {
					value: full,
					closed: handle.closed,
					stop: () => handle.stop(),
					start(listener) {
						void listener({ kind: "value", value: full, ops: [], retired: false }, context).then(() =>
							listener(
								kind === "failed"
									? { kind: "failed", error: new Error("Disconnected") }
									: { kind: "value", value: none, ops: [], retired: false },
								context,
							),
						);
					},
				};
			},
		};
		await expect(authorized(access, "send", ctx, untilAborted)).rejects.toBeDefined();
	}
});

test("only the original worker and the named person session can use an inspection link", () => {
	const worker = { session: "maintenance", host: { incarnation: "current" }, ending: false };
	expect(isCurrent(worker, "maintenance", "current")).toBe(true);
	expect(isCurrent({ ...worker, ending: true }, "maintenance", "current")).toBe(false);
	expect(isCurrent(worker, "maintenance", "retired")).toBe(false);
	expect(isCurrent(worker, "other", "current")).toBe(false);
	const ref = { link: { origin: "inspection" } };
	expect(atOrigin(ref, "inspection", "person")).toEqual({ ref, person: "person" });
	expect(atOrigin(ref, "inspection", undefined)).toBeUndefined();
	expect(atOrigin(ref, "maintenance", "person")).toBeUndefined();
	expect(atOrigin(null, "inspection", "person")).toBeUndefined();
});

test("a replacement before or during acquisition cannot receive the pinned report", async () => {
	let worker: string | undefined = "original";
	const current = (): string | undefined => worker;
	const acquisitions: string[] = [];
	const reports: string[] = [];
	const deliver = (identity: string): Promise<string> => {
		reports.push(identity);
		return Promise.resolve("applied");
	};
	const acquire = (): Promise<string> => {
		acquisitions.push("get");
		return Promise.resolve("replacement");
	};
	worker = "replacement";
	await expect(onWorker("original", current, acquire, deliver)).rejects.toThrow("Run unavailable");
	worker = undefined;
	await expect(onWorker("original", current, acquire, deliver)).rejects.toThrow("Run unavailable");
	expect(acquisitions).toEqual([]);
	worker = "original";
	await expect(
		onWorker(
			"original",
			current,
			() => {
				worker = "replacement";
				return acquire();
			},
			deliver,
		),
	).rejects.toThrow("Run unavailable");
	expect(reports).toEqual([]);
	expect(await onWorker("replacement", current, acquire, deliver)).toBe("applied");
	expect(reports).toEqual(["replacement"]);
});

test("a reply after link loss cannot confirm a report", async () => {
	let worker: string | undefined = "original";
	const result = onWorker(
		"original",
		() => worker,
		() => Promise.resolve("original"),
		() => {
			worker = undefined;
			return Promise.resolve("applied");
		},
	);
	await expect(result).rejects.toThrow("Run unavailable");
});
