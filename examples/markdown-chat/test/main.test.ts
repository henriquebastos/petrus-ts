import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { statePath, usage } from "../src/command.ts";
import { context } from "./desk.ts";
import { fauxChat, fauxModelName } from "./faux-chat.ts";
import { answerTo, textOf } from "./faux-model.ts";
import { until } from "./waiting.ts";

const main = join(import.meta.dirname, "..", "src", "main.ts");

/** A child process has to start Node and load Durable before it prints, so a wait on one of its lines may take this long. */
const patience = 10_000;

/**
 * The time for a test that waits this many times on a line of a child process: longer than all its waits, so a
 * wait that fails ends the test by its own error, and the test still cleans up.
 */
function timeFor(waits: number): number {
	return waits * patience + 5_000;
}

let directory = "";
let file = "";
let children: ChildProcess[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "markdown-chat-main-"));
	file = join(directory, "chat.md");
	children = [];
});

afterEach(() => {
	for (const child of children) {
		child.kill("SIGKILL");
	}
	rmSync(directory, { recursive: true, force: true });
});

/** A process of the host over the chat file of the test, with a faux model that behaves as `model` says. */
type Running = {
	/** Waits until the process printed this line. */
	readonly printed: (line: string) => Promise<void>;
	readonly lines: () => readonly string[];
	readonly signal: (signal: "SIGINT" | "SIGTERM" | "SIGKILL") => void;
	/** The exit code of the process, or the signal that ended it. */
	readonly ended: Promise<number | string | null>;
};

function start(model: "answers" | "holds" | "ignores"): Running {
	const child = spawn(process.execPath, [fauxChat, file, "--model", fauxModelName, "--settle-ms", "10"], {
		env: { ...process.env, FAUX_MODEL: model },
		stdio: ["ignore", "pipe", "inherit"],
	});
	children.push(child);
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (text: string) => {
		output += text;
	});
	const lines = (): readonly string[] => output.split("\n").slice(0, -1);
	// `close` comes after the last text of the output; `exit` can come before it.
	const ended = new Promise<number | string | null>((resolve) => {
		child.on("close", (code, signal) => {
			resolve(code ?? signal);
		});
	});
	return {
		printed: (line) =>
			until(() => lines().includes(line), `the line "${line}" after ${JSON.stringify(lines())}`, patience),
		lines,
		signal: (signal) => child.kill(signal),
		ended,
	};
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
	const storage = await openNodeSqliteStorage(statePath(file));
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	try {
		const view = await (await harness.root(context)).context(context);
		return view.messages.flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
	} finally {
		await harness.close(context);
	}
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

describe("the host as a process", () => {
	test(
		"a process killed while the model answers leaves the message to the next start: one block, and the message once in the transcript",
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
		"after five kills during one answer the sixth start runs the parked tasks again: one block, and the message once in the transcript",
		async () => {
			writeFileSync(file, "First?\n");
			for (let kill = 1; kill <= 5; kill += 1) {
				await killedDuringTheAnswer();
			}
			const lines = await answeredByANewStart();
			expect(lines.filter((line) => line.endsWith("was parked and runs again"))).toHaveLength(2);
			expect(readFileSync(file, "utf8")).toBe(oneBlock);
			expect(await asked()).toStrictEqual(["First?"]);
		},
		timeFor(6),
	);

	test(
		"SIGINT while the model answers closes the host and exits with 0, and the next start gives the one block",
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
