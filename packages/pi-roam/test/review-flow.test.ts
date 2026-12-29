import { readFileSync } from "node:fs";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { createModels } from "@earendil-works/pi-roam/v1/worker";
import type { AgentResult, PendingOp, ScriptedAgentPort } from "@petrus/drivers";
import {
	artifactId,
	attachDriverValidators,
	deliverAgentResult,
	deliverHumanDecision,
	listPendingOps,
	PendingOpsDoc,
	scriptedAgentPort,
} from "@petrus/drivers";
import { definitionOrder, reserveStep } from "@petrus/petri-net";
import type { NetInstance } from "@petrus/runtime";
import { createRuntime } from "@petrus/runtime";
import { expect, onTestFinished, test } from "vitest";
import { analyze, readCaptured } from "../src/analysis.ts";
import type { Bundle } from "../src/manifest.ts";
import { bindBundle, parseBundle } from "../src/manifest.ts";
import { repositoryDriver } from "../worker/repository.ts";

function file(name: string): string {
	return readFileSync(new URL(`../../../examples/roam-workflows/review/${name}`, import.meta.url), "utf8");
}

const startLimit = 10;
function capture(): Bundle {
	const bindings: unknown = JSON.parse(file("bindings.json"));
	return parseBundle({
		source: file("workflow.pnet"),
		modules: Object.fromEntries(["target.pnet", "lens.pnet", "ci.pnet"].map((name) => [name, file(name)])),
		plays: [file("investigation.play"), file("stale.play"), file("undetected.play")],
		bindings,
		startLimit,
	});
}

test("proves the closed review and plays a failed check, a stale approval and a repository that Pi did not detect", () => {
	const { report } = analyze(capture());
	expect(report).toMatchObject({
		passed: true,
		inconclusive: false,
		noArrivals: { passed: true },
		plays: [{ passed: true }, { passed: true }, { passed: true }],
	});
});

test("reserves the repository probe, both reviews and CI in one step", () => {
	const { net, initial } = readCaptured(capture());
	const { reserved } = reserveStep(net, initial, definitionOrder);
	expect(reserved.map((item) => item.transition).sort()).toEqual(["ci.check", "code.review", "probe", "qa.review"]);
});

// Each Harness closes its handle, but the test keeps the same in-memory disk for the next open.
class ReviewDisk extends MemoryStorage {
	override close(): Promise<void> {
		return Promise.resolve();
	}
}

type Run = { readonly harness: Harness; readonly id: ConversationId; readonly instance: NetInstance };
const clock = { now: () => 100 };

async function open(disk: ReviewDisk, agentPort: ScriptedAgentPort, previous?: ConversationId): Promise<Run> {
	const bundle = capture();
	const lowered = readCaptured(bundle);
	const { net, executions, extensions } = bindBundle(bundle, lowered, { clock, agentPort, namespace: lowered.name }, [
		repositoryDriver(() => Promise.resolve(true)),
	]);
	const runtime = createRuntime({
		name: lowered.name,
		nonce: previous === undefined ? "initial" : "reopen",
		clock,
		net,
		executions,
		policy: definitionOrder,
		startLimit,
	});
	const registry = createRegistry();
	registry.install(runtime.extension);
	for (const extension of extensions) registry.install(extension);
	const harness = await Harness.open(disk, { registry, models: createModels(), now: clock.now }, context);
	onTestFinished(() => harness.close(context));
	attachDriverValidators(harness, executions);
	const id = previous ?? (await harness.createConversation({ ownership: { kind: "ownerless" } }, context)).id;
	const instance = runtime.instance(harness, id);
	if (previous === undefined) await instance.initialize(lowered.initial, context);
	harness.resume();
	return { harness, id, instance };
}

async function pending({ harness, id }: Run, transition: string): Promise<PendingOp> {
	await expect.poll(() => harness.wake().active, { interval: 5, timeout: 5000 }).toBe(false);
	const ops = await listPendingOps(harness, id, context);
	const op = ops.find((item) => item.transition === transition);
	if (!op) throw new Error(`Expected ${transition}, found ${ops.map((item) => item.transition).join(", ")}`);
	return op;
}

async function report(run: Run, transition: string, result: AgentResult): Promise<PendingOp> {
	const op = await pending(run, transition);
	expect(await deliverAgentResult(run.harness, run.id, op.operationId, result, context)).toMatchObject({
		accepted: true,
	});
	return op;
}

async function decide(run: Run, transition: string, variant: string): Promise<void> {
	const op = await pending(run, transition);
	expect(
		await deliverHumanDecision(run.harness, run.id, op.operationId, { variant, actor: "reviewer" }, context),
	).toMatchObject({ accepted: true });
}

test("dismisses a finding before CI and investigates once after reopening the same run", async () => {
	const disk = new ReviewDisk();
	const agents = scriptedAgentPort();
	const run = await open(disk, agents);
	const ci = await pending(run, "ci.check");
	expect(
		Object.fromEntries(agents.dispatches.map(({ transition, conversationId }) => [transition, conversationId])),
	).toEqual({ "ci.check": "3", "code.review": "1", "qa.review": "2" });
	const finding = {
		variant: "finding",
		artifactId: artifactId("report:reading-map"),
		summary: "A route has no diagram.",
	};
	const code = await report(run, "code.review", finding);
	await pending(run, "code.triage");
	expect((await run.harness.snapshot(PendingOpsDoc, run.id, context))?.settledMeta?.[code.operationId]).toMatchObject(
		finding,
	);
	await decide(run, "code.triage", "dismiss");
	await report(run, "qa.review", { variant: "clean", artifactId: artifactId("report:evidence") });
	expect((await pending(run, "ci.check")).operationId).toBe(ci.operationId);
	expect((await run.instance.state(context)).marking).toEqual({
		"code.target.revision": ["c49de04e4583aabb814e92210ae3a8a28417a293"],
		"code.clear": [true],
		"qa.clear": [true],
		repository: [true],
	});
	await run.harness.close(context);
	const resumed = await open(disk, agents, run.id);
	expect((await report(resumed, "ci.check", { variant: "fail" })).operationId).toBe(ci.operationId);
	const failure = {
		variant: "finding",
		artifactId: artifactId("report:failure"),
		summary: "The layout test timed out.",
	};
	const investigation = await report(resumed, "ci.investigate", failure);
	expect((await pending(resumed, "respond")).allowedVariants).not.toContain("approve");
	const audit = await resumed.harness.snapshot(PendingOpsDoc, resumed.id, context);
	expect(audit?.settledMeta).toMatchObject({ [code.operationId]: finding, [investigation.operationId]: failure });
	await decide(resumed, "respond", "request_changes");
	await decide(resumed, "compare", "same");
	await resumed.harness.waitForIdle(context);
	expect((await resumed.instance.state(context)).marking).toEqual({ manual: ["request_changes"] });
	expect(agents.dispatches).toHaveLength(4);
});

test.each(["code", "qa"])("a retained %s finding blocks approval even when CI passes", async (lens) => {
	const run = await open(new ReviewDisk(), scriptedAgentPort());
	await report(run, "ci.check", { variant: "pass" });
	await report(run, lens === "code" ? "qa.review" : "code.review", { variant: "clean" });
	await report(run, `${lens}.review`, { variant: "finding" });
	await decide(run, `${lens}.triage`, "keep");
	expect((await pending(run, "respond")).allowedVariants).toEqual(["change", "comment", "request_changes"]);
});

test("a changed destination after approval leaves no manual action to publish", async () => {
	const run = await open(new ReviewDisk(), scriptedAgentPort());
	await report(run, "qa.review", { variant: "clean" });
	await report(run, "ci.check", { variant: "pass" });
	await report(run, "code.review", { variant: "clean" });
	await decide(run, "choose", "approve");
	expect((await pending(run, "compare")).prompt).toContain("c49de04");
	await decide(run, "compare", "changed");
	await run.harness.waitForIdle(context);
	expect((await run.instance.state(context)).marking).toEqual({ stale: ["approve"] });
});
