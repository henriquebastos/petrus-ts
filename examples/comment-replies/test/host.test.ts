import { MemoryStorage } from "@earendil-works/pi-durable";
import { definitionOrder, fireStep } from "@petrus/petri-net";
import { describe, expect, onTestFinished, test } from "vitest";
import type { Delivery } from "../src/deliveries.ts";
import { toBatch } from "../src/deliveries.ts";
import { handleDelivery } from "../src/host.ts";
import { free, net, replies } from "../src/net.ts";
import { context, openInstance } from "./harness.ts";
import type { Opened } from "./harness.ts";

/** The net instance of a new Harness over memory storage; the test closes the Harness. */
async function memoryInstance(): Promise<Opened> {
	const opened = await openInstance(new MemoryStorage());
	onTestFinished(opened.close);
	return opened;
}

const repo = 4001;

const opened = (id: string, pr: number, repository = repo): Delivery => ({
	id,
	event: "pull_request",
	payload: { action: "opened", repository: { id: repository }, pull_request: { number: pr } },
});

type Commented = {
	readonly pr: number;
	readonly comment: number;
	readonly login?: string;
	readonly repository?: number;
};

const commented = (id: string, { pr, comment, login = "ana", repository = repo }: Commented): Delivery => ({
	id,
	event: "issue_comment",
	payload: {
		action: "created",
		repository: { id: repository },
		issue: { number: pr, pull_request: { url: "https://api.github.com/repos/o/r/pulls/7" } },
		comment: { id: comment, body: "Why?", user: { id: 91, login } },
	},
});

describe("handleDelivery", () => {
	test("answers a comment on an opened pull request and gives the resource token back", async () => {
		const host = await memoryInstance();
		const { instance } = host;
		await handleDelivery(host, opened("d1", 7), context);
		const handled = await handleDelivery(host, commented("d2", { pr: 7, comment: 501 }), context);
		expect(handled).toMatchObject({ kind: "handled", requestId: "comment:501", status: "applied" });
		await host.settle();
		expect((await instance.state(context)).marking).toStrictEqual({
			[free.id]: [{ repo, pr: 7 }],
			[replies.id]: [{ repo, pr: 7, comment: 501 }],
		});
	});

	test("answers queued comments one step at a time per pull request when the resource token arrives", async () => {
		const host = await memoryInstance();
		const { instance } = host;
		await handleDelivery(host, commented("d1", { pr: 7, comment: 501 }), context);
		await handleDelivery(host, commented("d2", { pr: 7, comment: 502 }), context);
		const waiting = (await instance.state(context)).marking;
		const pull = { repo, pr: 7 };
		expect(fireStep(net, { ...waiting, [free.id]: [pull] }, definitionOrder).fired).toStrictEqual([
			{ transition: "answer", binding: { c: { repo, pr: 7, comment: 501, author: 91 }, p: pull } },
		]);
		await handleDelivery(host, opened("d3", 7), context);
		await host.settle();
		expect((await instance.state(context)).marking).toStrictEqual({
			[free.id]: [pull],
			[replies.id]: [
				{ repo, pr: 7, comment: 501 },
				{ repo, pr: 7, comment: 502 },
			],
		});
	});

	test("rejects a changed author for a previously received comment", async () => {
		const host = await memoryInstance();
		await handleDelivery(host, commented("first", { pr: 7, comment: 501 }), context);
		const changed = commented("changed", { pr: 7, comment: 501 });
		await expect(
			handleDelivery(
				host,
				{
					...changed,
					payload: {
						action: "created",
						repository: { id: repo },
						issue: { number: 7, pull_request: {} },
						comment: { id: 501, user: { id: 92 } },
					},
				},
				context,
			),
		).rejects.toThrow(/different|conflict/u);
	});

	test("keeps pull requests with one number in two repositories apart", async () => {
		const host = await memoryInstance();
		const { instance } = host;
		await handleDelivery(host, opened("d1", 7, 4001), context);
		await handleDelivery(host, opened("d2", 7, 4002), context);
		await handleDelivery(host, commented("d3", { pr: 7, comment: 501, repository: 4002 }), context);
		await host.settle();
		const { marking } = await instance.state(context);
		expect(marking[replies.id]).toStrictEqual([{ repo: 4002, pr: 7, comment: 501 }]);
		expect(marking[free.id]).toStrictEqual([
			{ repo: 4001, pr: 7 },
			{ repo: 4002, pr: 7 },
		]);
	});

	test("commits nothing for a delivery the app ignores", async () => {
		const host = await memoryInstance();
		const { instance } = host;
		const handled = await handleDelivery(host, { id: "d1", event: "push", payload: {} }, context);
		expect(handled.kind).toBe("ignored");
		expect(await instance.state(context)).toMatchObject({ marking: {}, initialized: false });
	});

	test("adds a fact once, whether it comes again as a redelivery or as a new delivery", async () => {
		const host = await memoryInstance();
		const { instance } = host;
		await handleDelivery(host, opened("d1", 7), context);
		await handleDelivery(host, commented("d2", { pr: 7, comment: 501 }), context);
		const redelivered = await handleDelivery(host, commented("d2", { pr: 7, comment: 501 }), context);
		const polledAfterRename = await handleDelivery(
			host,
			commented("poll-9", { pr: 7, comment: 501, login: "ana2" }),
			context,
		);
		expect([redelivered, polledAfterRename]).toStrictEqual([
			{ kind: "handled", requestId: "comment:501", status: "repeated" },
			{ kind: "handled", requestId: "comment:501", status: "repeated" },
		]);
		await host.settle();
		const { budget, marking } = await instance.state(context);
		expect(budget.used).toBe(1);
		expect(marking[replies.id]).toStrictEqual([{ repo, pr: 7, comment: 501 }]);
	});
});

describe("toBatch", () => {
	test("names a batch by the fact's own ids, not by the delivery id, and keeps only ids in its tokens", () => {
		expect(toBatch(opened("d1", 7))).toStrictEqual({
			kind: "batch",
			batch: {
				requestId: "pull-request:4001/7",
				events: [{ transition: "opened", result: { variant: "ok", value: { repo, pr: 7 } } }],
			},
		});
		expect(toBatch(commented("d2", { pr: 7, comment: 501 }))).toStrictEqual({
			kind: "batch",
			batch: {
				requestId: "comment:501",
				events: [
					{ transition: "commented", result: { variant: "ok", value: { repo, pr: 7, comment: 501, author: 91 } } },
				],
			},
		});
	});

	test("reads only its fields of a payload that holds the other fields GitHub sends", () => {
		const repository = { id: repo, full_name: "o/r" };
		const pullRequest = { url: "https://api.github.com/repos/o/r/pulls/7" };
		const deliveries = [
			{
				id: "d1",
				event: "pull_request",
				payload: { action: "opened", number: 7, repository, pull_request: { number: 7, title: "Fix" } },
			},
			{
				id: "d2",
				event: "issue_comment",
				payload: {
					action: "created",
					sender: { id: 91 },
					repository,
					issue: { number: 7, title: "Fix", pull_request: pullRequest },
					comment: { id: 501, body: "Why?", user: { id: 91, login: "ana" } },
				},
			},
		];
		expect(deliveries.map(toBatch)).toStrictEqual([
			toBatch(opened("d1", 7)),
			toBatch(commented("d2", { pr: 7, comment: 501 })),
		]);
	});

	test("ignores a comment on an issue, another event, and a payload that does not match", () => {
		const comment = { id: 503, user: { id: 93 } };
		const repository = { id: repo };
		const onIssue = { action: "created", repository, issue: { number: 8 }, comment };
		const closed = { action: "closed", repository, pull_request: { number: 7 } };
		const malformed = { action: "opened", repository, pull_request: { number: "7" } };
		const reason = (event: string): string => `${event} is not an opened pull request or a new pull request comment`;
		const deliveries = [
			{ id: "d1", event: "issue_comment", payload: onIssue },
			{ id: "d2", event: "pull_request", payload: closed },
			{ id: "d3", event: "pull_request", payload: malformed },
			{ id: "d4", event: "push", payload: {} },
		];
		expect(deliveries.map(toBatch)).toStrictEqual([
			{ kind: "ignored", reason: reason("issue_comment") },
			{ kind: "ignored", reason: reason("pull_request") },
			{ kind: "ignored", reason: reason("pull_request") },
			{ kind: "ignored", reason: reason("push") },
		]);
	});
});
