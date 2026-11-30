import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createIfMissing, diskFile, temporaryPath } from "../src/disk-file.ts";

let directory = "";
let path = "";

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "markdown-chat-file-"));
	path = join(directory, "chat.md");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("diskFile", () => {
	test("reads a missing file as the empty text", async () => {
		expect((await diskFile(path).read()).text).toBe("");
	});

	test("reads the text of the file", async () => {
		writeFileSync(path, "First?\n");
		expect((await diskFile(path).read()).text).toBe("First?\n");
	});

	test("refuses to read a file that is not valid UTF-8, and names it", async () => {
		// "Qu\u00e9?" as Latin-1: the byte E9 with 3F after it is no character of UTF-8.
		writeFileSync(path, Buffer.from([0x51, 0x75, 0xe9, 0x3f, 0x0a]));
		await expect(diskFile(path).read()).rejects.toThrow(`${path} is not valid UTF-8; save it as UTF-8 to go on`);
	});

	test("keeps a byte order mark in the text, so a write puts it back", async () => {
		writeFileSync(path, "\uFEFFFirst?\n");
		expect((await diskFile(path).read()).text).toBe("\uFEFFFirst?\n");
	});

	test("writes the text when the file holds what the read saw, and leaves no temporary file", async () => {
		writeFileSync(path, "First?\n");
		const file = diskFile(path);
		const { version } = await file.read();
		expect(await file.write("First?\n\nOne.\n", version)).toBe("written");
		expect(readFileSync(path, "utf8")).toBe("First?\n\nOne.\n");
		expect(readdirSync(directory)).toStrictEqual(["chat.md"]);
	});

	test("answers changed, writes nothing and leaves no temporary file when the file holds another text than the read saw", async () => {
		writeFileSync(path, "First?\n");
		const file = diskFile(path);
		const { version } = await file.read();
		writeFileSync(path, "First? And more.\n");
		expect(await file.write("First?\n\nOne.\n", version)).toBe("changed");
		expect(readFileSync(path, "utf8")).toBe("First? And more.\n");
		expect(readdirSync(directory)).toStrictEqual(["chat.md"]);
	});

	test("throws and writes nothing when the file is no longer valid UTF-8 at the write", async () => {
		writeFileSync(path, "First?\n");
		const file = diskFile(path);
		const { version } = await file.read();
		const latin1 = Buffer.from([0x51, 0x75, 0xe9, 0x3f, 0x0a]);
		writeFileSync(path, latin1);
		await expect(file.write("First?\n\nOne.\n", version)).rejects.toThrow("is not valid UTF-8");
		expect(readFileSync(path)).toStrictEqual(latin1);
	});

	test("leaves no temporary file when the check of the version throws", async () => {
		writeFileSync(path, "First?\n");
		const file = diskFile(path);
		const { version } = await file.read();
		writeFileSync(path, Buffer.from([0x51, 0x75, 0xe9, 0x3f, 0x0a]));
		await expect(file.write("First?\n\nOne.\n", version)).rejects.toThrow("is not valid UTF-8");
		expect(readdirSync(directory)).toStrictEqual(["chat.md"]);
	});

	test("writes when the user saved the same text again since the read", async () => {
		writeFileSync(path, "First?\n");
		const file = diskFile(path);
		const { version } = await file.read();
		writeFileSync(path, "First?\n");
		expect(await file.write("First?\n\nOne.\n", version)).toBe("written");
	});

	test("creates a file that was missing at the read", async () => {
		const file = diskFile(path);
		const { version } = await file.read();
		expect(await file.write("One.\n", version)).toBe("written");
		expect(readFileSync(path, "utf8")).toBe("One.\n");
	});

	test("writes over the temporary file that a dead process left", async () => {
		writeFileSync(path, "First?\n");
		writeFileSync(temporaryPath(path), "half a rep");
		const file = diskFile(path);
		const { version } = await file.read();
		expect(await file.write("First?\n\nOne.\n", version)).toBe("written");
		expect(readFileSync(path, "utf8")).toBe("First?\n\nOne.\n");
		expect(readdirSync(directory)).toStrictEqual(["chat.md"]);
	});

	test("puts a new file in the place of the old one, with the permissions of the old one", async () => {
		writeFileSync(path, "First?\n");
		chmodSync(path, 0o600);
		const before = statSync(path);
		const file = diskFile(path);
		const { version } = await file.read();
		await file.write("First?\n\nOne.\n", version);
		const after = statSync(path);
		expect(after.ino).not.toBe(before.ino);
		expect(after.mode).toBe(before.mode);
	});

	test("throws for a path that cannot be read as a file", async () => {
		mkdirSync(path);
		await expect(diskFile(path).read()).rejects.toThrow("EISDIR");
	});
});

describe("createIfMissing", () => {
	test("creates a missing file with no text", async () => {
		await createIfMissing(path);
		expect(readFileSync(path, "utf8")).toBe("");
	});

	test("leaves a file that is there as it is", async () => {
		writeFileSync(path, "First?\n");
		await createIfMissing(path);
		expect(readFileSync(path, "utf8")).toBe("First?\n");
	});
});
