import { double } from "@petrus/runtime";
import { expect, test } from "vitest";

test("double of three is six", () => {
	expect(double(3)).toBe(6);
});
