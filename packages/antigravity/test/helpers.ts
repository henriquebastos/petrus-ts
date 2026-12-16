import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, compile, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { CommandRunner, CommandRunResult, NonceSource, SetTimer } from "@petrus/host";
import type { Clock } from "@petrus/runtime";
import { onTestFinished } from "vitest";
import type { HttpFetch } from "../src/index.ts";

/** Asserts that `value` is defined, returning it narrowed without adding branch complexity in tests. */
export function requireDefined<T>(value: T | undefined, label: string): T {
	if (value === undefined) {
		throw new Error(`expected ${label} to be defined`);
	}
	return value;
}

/** Validates an unknown value with a schema, so tests read answers without `as` casts. */
export function parseWith<T>(schema: Schema<T>, value: unknown): T {
	const checked = compile(schema).validate(value);
	if (!checked.ok) {
		throw new Error(`schema validation failed: ${checked.errors.map((error) => error.message).join("; ")}`);
	}
	return checked.value;
}

/** A temporary folder that is deleted when the test ends. */
export function makeTempDir(prefix = "petrus-antigravity-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	onTestFinished(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

/** A clock and timer queue that only move when the test says so. */
export type TestClock = Clock & {
	readonly setTimer: SetTimer;
	readonly advance: (ms: number) => void;
	readonly armed: () => number;
};

/** Creates a deterministic clock with a timer queue. */
export function createTestClock(start = 1_000): TestClock {
	let now = start;
	const timers: { dueAt: number; fire: () => void; live: boolean }[] = [];
	return {
		now: () => now,
		setTimer: (callback, delayMs) => {
			const timer = { dueAt: now + delayMs, fire: callback, live: true };
			timers.push(timer);
			return () => {
				timer.live = false;
			};
		},
		advance: (ms) => {
			now += ms;
			for (const timer of timers.filter((entry) => entry.live && entry.dueAt <= now)) {
				timer.live = false;
				timer.fire();
			}
		},
		armed: () => timers.filter((timer) => timer.live).length,
	};
}

/** A timer that never fires, for code whose timeout a test does not reach. */
export const idleTimer: SetTimer = () => () => undefined;

/** Creates sequential nonces. */
export function createNonceSource(prefix = "n"): NonceSource {
	let count = 0;
	return () => {
		count += 1;
		return `${prefix}-${String(count)}`;
	};
}

/** One call that a fake command runner received. */
export type CommandCall = { readonly command: string; readonly args: readonly string[]; readonly cwd?: string };

/** A command runner that records calls and answers from a script of results, the last one repeating. */
export function fakeCommandRunner(results: readonly Partial<CommandRunResult>[] = [{}]): {
	readonly run: CommandRunner;
	readonly calls: readonly CommandCall[];
} {
	const calls: CommandCall[] = [];
	const run: CommandRunner = (command, args, options) => {
		calls.push({ command, args, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) });
		const result = results[Math.min(calls.length - 1, results.length - 1)] ?? {};
		return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", ...result });
	};
	return { run, calls };
}

const createBody = obj(
	{
		title: str(),
		tags: arr(str()),
		prompt: arr(obj({ text: str() })),
		projectId: opt(str()),
		model: opt(str()),
	},
	{ open: true },
);
const listBody = obj({ tags: opt(arr(str())), projectId: opt(str()), pageSize: unknown(), includeArchived: unknown() });

/** A conversation that the fake language server holds. */
export type FakeConversation = {
	readonly id: string;
	readonly title: string;
	readonly tags: readonly string[];
	readonly prompt: string;
	readonly projectId: string | undefined;
	readonly model: string | undefined;
};

function jsonAnswer(status: number, body: unknown): ReturnType<HttpFetch> {
	return Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });
}

function handleCreateConversation(conversations: FakeConversation[], raw: unknown): ReturnType<HttpFetch> {
	const body = parseWith(createBody, raw);
	const id = `conv-${String(conversations.length + 1)}`;
	conversations.unshift({
		id,
		title: body.title,
		tags: body.tags,
		prompt: body.prompt[0]?.text ?? "",
		projectId: body.projectId,
		model: body.model,
	});
	return jsonAnswer(200, { conversation: { id, metadata: { tags: body.tags } } });
}

function handleListConversations(conversations: readonly FakeConversation[], raw: unknown): ReturnType<HttpFetch> {
	const body = parseWith(listBody, raw);
	const wanted = body.tags ?? [];
	const found = conversations.filter((conversation) => wanted.every((tag) => conversation.tags.includes(tag)));
	return jsonAnswer(200, found.length === 0 ? {} : { conversations: found.map(listing) });
}

/** A fake Antigravity language server: it serves `CreateConversation` and `ListConversations` over `HttpFetch`. */
export function fakeLanguageServer(options: { readonly csrfToken?: string } = {}): {
	readonly fetch: HttpFetch;
	readonly conversations: FakeConversation[];
	readonly requests: { readonly url: string; readonly headers: Readonly<Record<string, string>> }[];
	/** Adds a conversation as if `agentapi` had created it, with a title and no tags. */
	readonly addTitled: (id: string, title: string) => void;
} {
	const conversations: FakeConversation[] = [];
	const requests: { readonly url: string; readonly headers: Readonly<Record<string, string>> }[] = [];
	const fetch: HttpFetch = (url, init) => {
		requests.push({ url, headers: init.headers });
		if (options.csrfToken !== undefined && init.headers["x-antigravity-csrf-token"] !== options.csrfToken) {
			return jsonAnswer(403, { error: "bad csrf" });
		}
		const raw: unknown = JSON.parse(init.body);
		return url.endsWith("/CreateConversation")
			? handleCreateConversation(conversations, raw)
			: handleListConversations(conversations, raw);
	};
	return {
		fetch,
		conversations,
		requests,
		addTitled: (id, title) => {
			conversations.unshift({ id, title, tags: [], prompt: "", projectId: undefined, model: undefined });
		},
	};
}

function listing(conversation: FakeConversation): unknown {
	return { id: conversation.id, annotations: { title: conversation.title } };
}
