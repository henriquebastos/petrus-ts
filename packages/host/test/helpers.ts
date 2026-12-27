import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Schema } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";
import type { Clock } from "@petrus/runtime";
import type { TestScope } from "../../../test/test-scope.ts";
import { combineSignals, currentTestScope, readRetentionEnv } from "../../../test/test-scope.ts";
import type {
	CliEnv,
	NonceSource,
	OpenPetrusHostOptions,
	PetrusHost,
	PetrusServer,
	PetrusServerOptions,
	SetTimer,
} from "../src/index.ts";
import { defaultHostPaths, openPetrusHost, openPetrusServer } from "../src/index.ts";

export { readRetentionEnv };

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

/** Creates a temporary directory owned by the active test teardown scope (deleted last). */
export function makeTempDir(prefix = "petrus-host-"): string {
	return currentTestScope().makeTempDir(prefix);
}

/** Registers a spawned child process with the active test teardown scope so it exits before temp dirs are removed. */
export function registerTestChild(child: ChildProcess, options?: { readonly detached?: boolean }): void {
	currentTestScope().registerChild(child, options);
}

/** Registers a detached process group leader PID so teardown terminates it before temp dirs are removed. */
export function registerTestProcessGroup(pid: number): void {
	currentTestScope().registerProcessGroup(pid);
}

/** Registers a gate-release / subprocess-stop hook run before closing resources and removing temp dirs. */
export function onTestBeforeClose(fn: () => void | Promise<void>): void {
	currentTestScope().onBeforeClose(fn);
}

const trackedHosts = new WeakSet<PetrusHost>();

/** Opens a `PetrusHost` wired into the active test teardown scope, wait diagnostics, and `readRetentionEnv()`. */
export function openTestHost(
	options: OpenPetrusHostOptions,
	context: Context = ctx,
	scope: TestScope = currentTestScope(),
): Promise<PetrusHost> {
	const retentionMs = readRetentionEnv();
	const effectiveOptions: OpenPetrusHostOptions =
		options.documentRetentionMs === undefined && retentionMs !== undefined
			? { ...options, documentRetentionMs: retentionMs }
			: options;
	return scope.trackOpen(async () => {
		const host = await openPetrusHost(
			effectiveOptions,
			withAbortSignal(combineSignals(context.abortSignal, scope.signal), context),
		);
		scope.registerResource(() => host.close(BACKGROUND_CONTEXT));
		const wrapped: PetrusHost = {
			...host,
			waitUntilQuiescent: (waitContext = BACKGROUND_CONTEXT) =>
				scope.trackWait("host.waitUntilQuiescent", (signal) =>
					host.waitUntilQuiescent(withAbortSignal(combineSignals(waitContext.abortSignal, signal), waitContext)),
				),
			close: (closeContext = BACKGROUND_CONTEXT) =>
				scope.isTearingDown() ? (scope.teardownPromise() ?? host.close(closeContext)) : host.close(closeContext),
		};
		trackedHosts.add(wrapped);
		return wrapped;
	});
}

/** Opens a `PetrusServer` wired into the active test teardown scope (closed before hosts and temp dirs). */
export function openTestServer(
	options: PetrusServerOptions,
	scope: TestScope = currentTestScope(),
): Promise<PetrusServer> {
	return scope.trackOpen(async () => {
		const server = await openPetrusServer(options);
		scope.registerServer(() => server.close());
		return server;
	});
}

/** Waits for `host` to become quiescent under wait diagnostics and teardown abort cancellation. */
export function waitQuiescent(host: PetrusHost, context: Context = ctx): Promise<void> {
	if (trackedHosts.has(host)) {
		return host.waitUntilQuiescent(context);
	}
	return currentTestScope().trackWait("host.waitUntilQuiescent", (signal) =>
		host.waitUntilQuiescent(withAbortSignal(combineSignals(context.abortSignal, signal), context)),
	);
}

/** Builds a deterministic `CliEnv` whose `openHost` and `openServer` use the originating test scope and retention env. */
export function createTestCliEnv(
	cwd: string,
	overrides: Partial<CliEnv> = {},
	clock: TestClock = createTestClock(90_000),
): CliEnv {
	const scope = currentTestScope();
	const paths = defaultHostPaths(cwd);
	return {
		cwd,
		defaultDbPath: paths.dbPath,
		defaultSocketPath: paths.socketPath,
		readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
		fileExists: existsSync,
		clock,
		setTimer: clock.setTimer,
		nonce: createNonceSource("cli"),
		openHost: (opts) => openTestHost(opts, ctx, scope),
		openServer: (opts) => openTestServer(opts, scope),
		...overrides,
	};
}

/** Sample `.pnet` workflow with one human approval handler transition. */
export const humanGatePnet = `
net human_gate

colour Item = "ord-1" | "ord-2" | "ord-3"

place (pending): Item
place (published): Item
place (held): Item

handler [arrive]
  variant ok(x: Item): -x-> (pending)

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

handler [arrive]
  variant ok(x: Item): -x-> (incoming)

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

handler [arrive]
  variant ok(x: Item): -x-> (ready)

(ready) -x-> [finish] -x-> (done)

final (done)
`;
