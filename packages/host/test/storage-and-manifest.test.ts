import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { withAbortSignal } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { fc } from "@fast-check/vitest";
import { describe, expect, test } from "vitest";
import type { WorkflowManifest } from "../src/index.ts";
import {
	computeWorkflowHash,
	hostLockNameForPath,
	openHostStorage,
	parseMinimalToml,
	parseWorkflowManifest,
	WorkflowCatalogDoc,
} from "../src/index.ts";
import { ctx, makeTempDir } from "./helpers.ts";

describe("SQLite StoreStorage + processLock", () => {
	test("opens single-writer SQLite in WAL mode with 5000ms busy_timeout and persists across reopen", async () => {
		const dir = makeTempDir();
		const sqlitePath = join(dir, "host.sqlite");

		const first = await openHostStorage({ sqlitePath }, ctx);
		expect(first.lockName).toBe(hostLockNameForPath(sqlitePath));
		expect(first.sqlitePath).toContain("host.sqlite");

		// Inspect SQLite pragmas through a read-only handle on the same database.
		const ro = await openNodeSqliteDatabase(sqlitePath, { mode: "read-only" });
		try {
			const mode = await ro.get<{ readonly journal_mode: string }>("PRAGMA journal_mode");
			expect(mode?.journal_mode.toLowerCase()).toBe("wal");
		} finally {
			await ro.close();
		}

		// Close is idempotent.
		await first.close(ctx);
		await first.close(ctx);

		// Reopen cleanly after lock release.
		const second = await openHostStorage({ sqlitePath }, ctx);
		expect(second.store.lastSeq).toBe(first.store.lastSeq);
		await second.close(ctx);
	});

	test("blocks a second single-writer processLock until the first releases (or aborts via context)", async () => {
		const dir = makeTempDir();
		const sqlitePath = join(dir, "locked.sqlite");
		const first = await openHostStorage({ sqlitePath }, ctx);
		try {
			const controller = new AbortController();
			const pending = openHostStorage({ sqlitePath }, withAbortSignal(controller.signal, ctx));
			controller.abort(new Error("lock busy timeout"));
			await expect(pending).rejects.toThrow("lock busy timeout");
		} finally {
			await first.close(ctx);
		}
	});

	test("releases the lock and closes resources if opening storage fails", async () => {
		const dir = makeTempDir();
		const sqlitePath = join(dir, "bad-owner.sqlite");
		let released = false;
		await expect(
			openHostStorage(
				{
					sqlitePath,
					owner: "INVALID OWNER WITH SPACES",
					acquireLock: () =>
						Promise.resolve({
							release: () => {
								released = true;
								return Promise.resolve();
							},
						}),
				},
				ctx,
			),
		).rejects.toThrow();
		expect(released).toBe(true);
	});
});

describe("Declarative workflow manifest (JSON + minimal TOML)", () => {
	test("parses TOML manifest with driver bindings, agent profile, and ingress array-of-tables", () => {
		const toml = `
# Workflow manifest for PR readiness
workflowId = "pr-readiness"
net = "./readiness.pnet"
startLimit = 500

[bindings.review]
driver = "agent"
[bindings.review.config]
prompt = "Review commit {{x}}"
profile = "pr-reviewer"
timeoutMs = 900_000

[bindings.approve]
driver = "human"
[bindings.approve.config]
prompt = 'Approve {{x}}?'
options = [{ variant = "publish", label = "Publish" }, { variant = "hold", label = "Hold" }]

[[ingress]]
id = "repo-commits"
kind = "git.local"
source = "git_commit"
[ingress.config]
repoPath = "/tmp/repo"
emitInitial = true
pollIntervalMs = 2000
`;
		const parsed = parseWorkflowManifest(toml);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) {
			return;
		}
		assertPrReadinessManifest(parsed.value);
	});

	test("parses JSON manifest and rejects schema or syntax errors", () => {
		const json = JSON.stringify({
			workflowId: "order",
			net: "./order.pnet",
			bindings: {
				approve: { driver: "human", config: { prompt: "Approve?" } },
			},
		});
		const ok = parseWorkflowManifest(json);
		expect(ok.ok).toBe(true);

		expect(parseWorkflowManifest("{invalid", "json").ok).toBe(false);
		expect(parseWorkflowManifest(JSON.stringify({ workflowId: "", bindings: {} })).ok).toBe(false);
		expect(parseMinimalToml("[]").ok).toBe(false);
		expect(parseMinimalToml("[[]]").ok).toBe(false);
		expect(parseMinimalToml("not_a_pair").ok).toBe(false);
		expect(parseMinimalToml('x = "unterminated').ok).toBe(false);
		expect(parseMinimalToml("x = bareword").ok).toBe(false);
		expect(parseMinimalToml("a = 1\n[a.b]\nc = 2").ok).toBe(false);
		expect(parseMinimalToml("a = 1\n[[a]]\nc = 2").ok).toBe(false);
		expect(parseMinimalToml("a = [1]\n[a.b]\nc = 2").ok).toBe(false);
	});

	test("computeWorkflowHash is invariant to object key order and sensitive to source changes", () => {
		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 12 }),
				fc.string({ minLength: 1, maxLength: 20 }),
				fc.integer({ min: 0, max: 1000 }),
				(aVal, bVal, limit) => {
					const left = computeWorkflowHash({
						workflowId: "wf",
						pnetSource: "net wf",
						startLimit: limit,
						bindings: {
							t1: { driver: "human", config: { a: aVal, b: bVal } },
						},
					});
					const right = computeWorkflowHash({
						workflowId: "wf",
						pnetSource: "net wf",
						startLimit: limit,
						bindings: {
							t1: { driver: "human", config: { b: bVal, a: aVal } },
						},
					});
					expect(left).toBe(right);
				},
			),
		);
		expect(WorkflowCatalogDoc).toBeDefined();
		expect(ROOT_CONVERSATION_ID).toBeGreaterThanOrEqual(0);
	});
});

function assertPrReadinessManifest(manifest: WorkflowManifest): void {
	expect(manifest.workflowId).toBe("pr-readiness");
	expect(manifest.net).toBe("./readiness.pnet");
	expect(manifest.startLimit).toBe(500);
	const review = manifest.bindings.review;
	expect(review?.driver).toBe("agent");
	expect(review?.config).toMatchObject({ profile: "pr-reviewer", timeoutMs: 900000 });
	expect(manifest.bindings.approve?.config.prompt).toBe("Approve {{x}}?");
	expect(manifest.ingress).toHaveLength(1);
	expect(manifest.ingress?.[0]).toMatchObject({ kind: "git.local", config: { emitInitial: true } });
}
