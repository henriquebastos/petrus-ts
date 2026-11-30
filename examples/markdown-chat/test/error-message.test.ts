import { describe, expect, test } from "vitest";
import { messageOf } from "../src/error-message.ts";

describe("messageOf", () => {
	test("is the message of an Error, without its name", () => {
		expect(messageOf(new TypeError("the disk is full"))).toBe("the disk is full");
	});

	test("is the string of a thrown value that is no Error", () => {
		expect(messageOf("the disk is full")).toBe("the disk is full");
		expect(messageOf(undefined)).toBe("undefined");
	});
});
