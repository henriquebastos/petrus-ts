// @vitest-environment jsdom
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { Action } from "@earendil-works/pi-roam/v1/web";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { Connection, ConsoleView, runPort } from "../web/session.tsx";

afterEach(() => {
	cleanup();
});

const reads: Pick<Action, "overlap"> = {
	overlap: async (call) => ({ kind: "done", value: await call(BACKGROUND_CONTEXT) }),
};
const writes: Pick<Action, "run"> = {
	run: async (call) => ({ kind: "done", value: await call(BACKGROUND_CONTEXT) }),
};
const read = {
	list: () => Promise.resolve("[]"),
	inspect: () => Promise.resolve("{}"),
};

test("disconnecting removes the session console until Pi reconnects", () => {
	const { container, rerender } = render(
		<Connection state="connected">
			<p>Console</p>
		</Connection>,
	);
	expect(container.textContent).toBe("Console");
	for (const state of ["waiting", "connecting"] as const) {
		rerender(
			<Connection state={state}>
				<p>Console</p>
			</Connection>,
		);
		expect(container.textContent).toContain("Waiting for Pi to reconnect");
	}
	rerender(
		<Connection state="connected">
			<p>Console</p>
		</Connection>,
	);
	expect(container.textContent).toBe("Console");
});

test("only a ready console with Read can show a run list", async () => {
	const props = {
		reads,
		writes,
		unavailable: <p>Unavailable</p>,
		failed: (error: string) => <p role="alert">{error}</p>,
		sharing: () => <p>Project runs</p>,
	};
	const ui = render(<ConsoleView {...props} hold={{ kind: "loading" }} />);
	expect(ui.container.textContent).toContain("Opening Petrus");
	ui.rerender(<ConsoleView {...props} hold={{ kind: "unavailable", why: undefined }} />);
	expect(ui.container.textContent).toBe("Unavailable");
	ui.rerender(<ConsoleView {...props} hold={{ kind: "failed", error: "Worker stopped" }} />);
	expect(ui.getByRole("alert").textContent).toBe("Worker stopped");
	ui.rerender(<ConsoleView {...props} hold={{ kind: "ready", held: { can: {} } }} />);
	expect(ui.container.textContent).toBe("Unavailable");
	ui.rerender(<ConsoleView {...props} hold={{ kind: "ready", held: { can: { read } } }} />);
	const pane = ui.container.querySelector("[data-petrus-pane]")?.shadowRoot;
	await expect.poll(() => pane?.textContent).toContain("Project runs");
	ui.rerender(<ConsoleView {...props} hold={{ kind: "unavailable", why: "Revoked" }} />);
	expect(ui.container.querySelector("[data-petrus-pane]")).toBeNull();
});

test("each poll forwards its cancellation signal and Send alone enables writes", async () => {
	const signals: (AbortSignal | undefined)[] = [];
	const port = runPort(
		{
			list: (_args, ctx) => {
				signals.push(ctx.abortSignal);
				return Promise.resolve("[]");
			},
			inspect: ({ run }, ctx) => {
				signals.push(ctx.abortSignal);
				return Promise.resolve(run);
			},
		},
		undefined,
		reads,
		writes,
	);
	const list = new AbortController();
	const inspect = new AbortController();
	expect(await port.list(list.signal)).toBe("[]");
	expect(await port.inspect("review", inspect.signal)).toBe("review");
	inspect.abort();
	expect(signals.map((signal) => signal?.aborted)).toStrictEqual([false, true]);
	expect(port.send).toBeUndefined();
	const operator = runPort(read, { act: (payload) => Promise.resolve(JSON.stringify(payload)) }, reads, writes);
	const request = { run: "review", operation: "approve", action: "abort" } as const;
	expect(await operator.send?.(request)).toBe(JSON.stringify(request));
});

test("a refused read and a busy write surface their own errors", async () => {
	const port = runPort(
		read,
		{ act: () => Promise.resolve("accepted") },
		{
			overlap: () => Promise.resolve({ kind: "failed", error: "Read denied" }),
		},
		{ run: () => Promise.resolve({ kind: "busy" }) },
	);
	await expect(port.list(new AbortController().signal)).rejects.toThrow("Read denied");
	await expect(port.send?.({ run: "review", operation: "inspect", action: "grant" })).rejects.toThrow(
		"Another request is still pending",
	);
});
