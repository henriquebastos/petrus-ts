import { expect, test } from "vitest";
import { label } from "../worker/branch.ts";

test("leaves the worker group below its coverage thresholds", () => {
	expect(label(0)).toBe("empty");
});
