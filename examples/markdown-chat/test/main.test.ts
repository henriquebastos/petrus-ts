import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { statePath, usage } from "../src/command.ts";
import { askedIn } from "./desk.ts";
import { answerTo } from "./faux-model.ts";
import type { Running } from "./host-process.ts";
import { killProcesses, patience, startHost, timeFor } from "./host-process.ts";

const main = join(import.meta.dirname, "..", "src", "main.ts");

let directory = "";
let file = "";

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "markdown-chat-main-"));
	file = join(directory, "chat.md");
});

afterEach(() => {
	killProcesses();
	rmSync(directory, { recursive: true, force: true });
});

function start(model: "answers" | "holds" | "ignores"): Running {
	return startHost(file, model, 10);
}

/** Kills a new process of the host while its model holds the request. */
async function killedDuringTheAnswer(): Promise<void> {
	const running = start("holds");
	await running.printed("model asked");
	running.signal("SIGKILL");
	expect(await running.ended).toBe("SIGKILL");
}

/** A new process whose model answers: it runs until the block is written, and ends at SIGTERM. */
async function answeredByANewStart(): Promise<readonly string[]> {
	const running = start("answers");
	await running.printed("block 1 written");
	running.signal("SIGTERM");
	expect(await running.ended).toBe(0);
	return running.lines();
}

/** The user's messages in the transcript of the chat file's state, oldest first. No process may hold the state. */
async function asked(): Promise<readonly string[]> {
	return askedIn(await openNodeSqliteStorage(statePath(file)));
}

const oneBlock = [
	"First?",
	"",
	"<!-- petrus:assistant 1 -->",
	answerTo("First?"),
	"<!-- petrus:end 1 -->",
	"",
	"",
].join("\n");

const interruptedBlock = [
	"First?",
	"",
	"<!-- petrus:assistant 1 -->",
	"The assistant did not answer this message (interrupted). Write the message again to ask again.",
	"<!-- petrus:end 1 -->",
	"",
	"",
].join("\n");

describe("the host as a process", () => {
	test(
		"a kill during an answer leaves one block and the message once in the transcript",
		async () => {
			writeFileSync(file, "First?\n");
			await killedDuringTheAnswer();
			await answeredByANewStart();
			expect(readFileSync(file, "utf8")).toBe(oneBlock);
			expect(await asked()).toStrictEqual(["First?"]);
		},
		timeFor(2),
	);

	test(
		"four kills during one answer give the note interrupted",
		async () => {
			writeFileSync(file, "First?\n");
			// Durable counts each request that a kill cut off as a failed attempt, and retries it three times.
			for (let kill = 1; kill <= 4; kill += 1) {
				await killedDuringTheAnswer();
			}
			const running = start("answers");
			await running.printed("block 1 written");
			running.signal("SIGTERM");
			expect(await running.ended).toBe(0);
			expect(running.lines().filter((line) => line.startsWith("model saw"))).toStrictEqual([]);
			expect(readFileSync(file, "utf8")).toBe(interruptedBlock);
			expect(await asked()).toStrictEqual(["First?"]);
		},
		timeFor(5),
	);

	test(
		"SIGINT during an answer exits with 0, and the next start gives the one block",
		async () => {
			writeFileSync(file, "First?\n");
			const running = start("holds");
			await running.printed("model asked");
			running.signal("SIGINT");
			expect(await running.ended).toBe(0);
			expect(running.lines().slice(-2)).toStrictEqual(["closing; a second signal exits at once", "closed"]);
			await answeredByANewStart();
			expect(readFileSync(file, "utf8")).toBe(oneBlock);
			expect(await asked()).toStrictEqual(["First?"]);
		},
		timeFor(2),
	);

	test(
		"a second signal exits at once with 1 when the close waits on a model that ignores its abort",
		async () => {
			writeFileSync(file, "First?\n");
			const running = start("ignores");
			await running.printed("model asked");
			running.signal("SIGINT");
			await running.printed("closing; a second signal exits at once");
			running.signal("SIGINT");
			expect(await running.ended).toBe(1);
			expect(running.lines()).not.toContain("closed");
		},
		timeFor(2),
	);
});

describe("main.ts", () => {
	test("a directory as the chat file prints one line and no stack, and exits with 2", () => {
		const notes = join(directory, "notes");
		mkdirSync(notes);
		const result = spawnSync(process.execPath, [main, notes], { encoding: "utf8", timeout: patience });
		expect({ status: result.status, stdout: result.stdout }).toStrictEqual({ status: 2, stdout: "" });
		expect(result.stderr).toBe(
			`${notes} cannot be the chat file: EISDIR: illegal operation on a directory, open '${notes}'; ${usage}\n`,
		);
		expect(readdirSync(directory)).toStrictEqual(["notes"]);
	});

	test.each([
		["no argument", [], "give one Markdown file"],
		["a model that is no <provider>/<id>", ["chat.md", "--model", "luna"], "--model takes <provider>/<id>, not luna"],
	])("%s prints the usage line and exits with 2", (_case, argv, problem) => {
		const result = spawnSync(process.execPath, [main, ...argv], { encoding: "utf8", cwd: directory });
		expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toStrictEqual({
			status: 2,
			stdout: "",
			stderr: `${problem}; ${usage}\n`,
		});
	});
});
