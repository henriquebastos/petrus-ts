import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { until, watchedDirectory } from "./waiting.ts";

test("names a file of the directory that was written, and a file that a rename put a new file over", async () => {
	const directory = mkdtempSync(join(tmpdir(), "markdown-chat-watch-"));
	// This file is there before the watch starts, and only the rename below touches it after that.
	writeFileSync(join(directory, "other.md"), "Old.\n");
	const watched = watchedDirectory();
	const errors: unknown[] = [];
	const end = watched.watch(
		directory,
		() => undefined,
		(error) => errors.push(error),
	);
	const timesNamed = (name: string): number => watched.names().filter((named) => named === name).length;
	try {
		await watched.armed();
		// The system can still report the write from before the watch; what it reported by now does not count.
		const before = timesNamed("other.md");
		writeFileSync(join(directory, "chat.md"), "First?\n");
		await until(() => timesNamed("chat.md") > 0, "the change of chat.md");
		writeFileSync(join(directory, "new"), "New.\n");
		renameSync(join(directory, "new"), join(directory, "other.md"));
		await until(() => timesNamed("other.md") > before, "the rename over other.md");
		expect(errors).toStrictEqual([]);
	} finally {
		end();
		rmSync(directory, { recursive: true, force: true });
	}
});
