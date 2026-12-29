// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { compile } from "@earendil-works/pi-schema";
import { SessionId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ProjectSection, canShare, ShareForm, InspectionRow } from "../web/share-controls.tsx";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

test("an open shared run loses its action and then its preview when access changes", async () => {
	vi.useFakeTimers();
	const status = { owner: "maintenance", run: "42", status: "idle", used: 0, limit: 100 };
	let text = JSON.stringify({ ...status, arrival: { sourceRun: "23", transition: "inspection.report" } });
	const row = render(
		createElement(InspectionRow, {
			name: "Window",
			pending: false,
			run: "23",
			read: () => Promise.resolve(text),
			send: () => Promise.resolve("applied"),
		}),
	);
	fireEvent.click(row.getByRole("button"));
	const refresh = async (): Promise<void> =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
	await refresh();
	expect(row.getByRole("button", { name: /Send/ }).textContent).toContain("inspection.report");
	text = JSON.stringify({ ...status, arrival: null });
	await refresh();
	expect(row.queryByRole("button", { name: /Send/ })).toBeNull();
	expect(row.container.textContent).toContain("maintenance");
	text = "null";
	await refresh();
	expect(row.container.textContent).not.toContain("maintenance");
	expect(row.container.textContent).toContain("unavailable");
});

function peer(value: unknown): { workspace: SessionId; kind: string; name: string; presence: { kind: string } } {
	if (!compile(SessionId).check(value)) throw new Error("Invalid session");
	return { workspace: value, name: value, kind: SessionWorkspace.name, presence: { kind: "present" } };
}

test.each([true, false])("a project reference allows reporting only with explicit opt-in: %s", async (allow) => {
	const owner = peer("Maintenance");
	const requests: unknown[] = [];
	const form = render(
		createElement(ShareForm, {
			session: owner.workspace,
			run: "42",
			rows: [
				owner,
				peer("Inspection"),
				{ ...peer("Old"), presence: { kind: "archived" } },
				{ ...peer("Nested"), kind: "project" },
			],
			publish: (name, input) => {
				requests.push({ name, input });
				return Promise.resolve(true);
			},
			pending: false,
			error: null,
		}),
	);
	expect(form.getAllByRole("option")).toHaveLength(2);
	fireEvent.change(form.getByLabelText("Project label"), { target: { value: "Server" } });
	fireEvent.change(form.getByLabelText("Collaborating session"), { target: { value: "Inspection" } });
	if (allow) {
		fireEvent.click(form.getByRole("checkbox"));
		fireEvent.change(form.getByLabelText("Other run ID"), { target: { value: "23" } });
		fireEvent.change(form.getByLabelText("Source transition"), { target: { value: "inspection.report" } });
	}
	fireEvent.click(form.getByRole("button"));
	await form.findByText(/Shared run 42/);
	expect(requests).toEqual([
		{
			name: "Server",
			input: {
				owner: "Maintenance",
				origin: "Inspection",
				run: "42",
				arrival: allow ? { sourceRun: "23", transition: "inspection.report" } : null,
			},
		},
	]);
});

test("only an open project section mounts the shared run controls", async () => {
	const children = createElement("span", null, "Inspection");
	const page = render(createElement(ProjectSection, { kind: "session", children }));
	expect(page.container.textContent).toBe("");
	page.rerender(createElement(ProjectSection, { kind: Project.name, children }));
	expect(page.queryByText("Inspection")).toBeNull();
	fireEvent.click(page.getByText("Project runs"));
	await page.findByText("Inspection");
	expect(canShare("23", true)).toBe(true);
	expect(canShare(undefined, true)).toBe(false);
	expect(canShare("23", false)).toBe(false);
});

test("reporting drops the preview and shows the receipt for the selected source only", async () => {
	const arrival = { sourceRun: "23", transition: "inspection.report" };
	const data = { owner: "maintenance", run: "42", status: "idle", used: 0, limit: 100, arrival };
	const sent: unknown[] = [];
	const page = render(
		createElement(InspectionRow, {
			name: "Window",
			run: "23",
			pending: false,
			read: () => Promise.resolve(JSON.stringify(data)),
			send: (input) => {
				sent.push(input);
				return Promise.resolve("applied");
			},
		}),
	);
	fireEvent.click(page.getByRole("button"));
	fireEvent.click(await page.findByRole("button", { name: /Send/ }));
	await page.findByText("applied");
	expect(page.queryByText(/maintenance/)).toBeNull();
	expect(sent).toEqual([arrival]);
});
