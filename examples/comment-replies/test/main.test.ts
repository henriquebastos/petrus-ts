import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const main = join(import.meta.dirname, "..", "src", "main.ts");
const sample = (name: string): string => join(import.meta.dirname, "..", "sample", name);

function run(state: string, deliveries: readonly string[]): readonly string[] {
	const result = spawnSync(process.execPath, [main, state, ...deliveries.map(sample)], { encoding: "utf8" });
	expect({ status: result.status, stderr: result.stderr }).toStrictEqual({ status: 0, stderr: "" });
	return result.stdout.trim().split("\n");
}

test("runs the sample deliveries, and a second run of the same deliveries adds nothing", () => {
	const state = join(mkdtempSync(join(tmpdir(), "comment-replies-")), "state");
	const deliveries = ["1-opened.json", "2-comment.json", "3-comment.json", "3-comment.json", "4-issue-comment.json"];
	const marking =
		'{"replies":[{"repo":4001,"pr":7,"comment":501},{"repo":4001,"pr":7,"comment":502}],"free":[{"repo":4001,"pr":7}]}';
	const ignored = "d4 ignored: issue_comment is not an opened pull request or a new pull request comment";
	expect(run(state, deliveries)).toStrictEqual([
		"d1 applied",
		"d2 applied",
		"d3 applied",
		"d3 repeated",
		ignored,
		marking,
	]);
	expect(run(state, deliveries)).toStrictEqual([
		"d1 repeated",
		"d2 repeated",
		"d3 repeated",
		"d3 repeated",
		ignored,
		marking,
	]);
});

test("a delivery file with a field more stops the run with an error that names the file", () => {
	const directory = mkdtempSync(join(tmpdir(), "comment-replies-"));
	// The app defines the format of a delivery file, so its schema stays closed: a field more is a wrong file.
	const delivery = join(directory, "extra.json");
	writeFileSync(delivery, readFileSync(sample("1-opened.json"), "utf8").replace("{", '{"signature":"sha256=0",'));
	const result = spawnSync(process.execPath, [main, join(directory, "state"), delivery], { encoding: "utf8" });
	expect({ status: result.status, stdout: result.stdout }).toStrictEqual({ status: 1, stdout: "" });
	expect(result.stderr).toContain(
		`TypeError: ${delivery} holds no delivery: [{"path":"/signature","keyword":"additionalProperties","message":"unknown field"}]`,
	);
});
