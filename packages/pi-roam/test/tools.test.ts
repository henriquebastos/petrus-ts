import { expect, test } from "vitest";
import { workflowTools } from "../worker/tools.ts";

function unexpected(): never {
	throw new Error("Registration must not call the harness.");
}

test("only check and play can replay an interrupted authoring call after an upgrade", () => {
	const tools = workflowTools(unexpected, unexpected, unexpected);
	expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.replay]))).toMatchObject({
		petrus__check: "safe",
		petrus__play: "safe",
		petrus__define: "unsafe",
	});
});
