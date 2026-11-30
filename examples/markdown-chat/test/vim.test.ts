import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { TestContext } from "vitest";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { statePath } from "../src/command.ts";
import { askedIn } from "./desk.ts";
import { answerTo } from "./faux-model.ts";
import type { Running } from "./host-process.ts";
import { endOf, kept, killProcesses, patience, startHost, timeFor } from "./host-process.ts";
import { until } from "./waiting.ts";

/**
 * A person's editor against the host as a process: Vim writes the chat file, and the host answers in it. Vim runs
 * in silent Ex mode over a script, with no terminal. It still writes the file as a Vim on a terminal does: the swap
 * file, the test file `4913`, the old file renamed to `chat.md~`, a new `chat.md`. It loads a changed file with
 * `:checktime`, and before it writes over one it asks the same question, whose answer it reads from its input.
 * `-u NONE` keeps the person's own settings out, and the swap file and the backup stay at Vim's defaults.
 */

/** The editor of these tests: the Vim that the system finds, as a person's shell does. */
const vimProgram = "vim";

/** Why this machine cannot run the tests, or `undefined` when it has a Vim that runs scripts. */
function vimProblem(): string | undefined {
	const version = spawnSync(vimProgram, ["--version"], { encoding: "utf8", timeout: patience });
	if (version.status !== 0) {
		return "Vim is not installed";
	}
	return version.stdout.includes("+eval") ? undefined : "this Vim has no +eval, so it runs no script";
}

const missing = vimProblem();

// A reporter that shows no notes of skipped tests still prints this line.
if (missing !== undefined) {
	process.stderr.write(`The tests with Vim are skipped: ${missing}.\n`);
}

/** Skips the test on a machine with no such Vim. */
function withVim(skip: TestContext["skip"]): void {
	if (missing !== undefined) {
		skip(missing);
	}
}

const first = "What is the capital of France?";
const second = "And of Germany?";

/** What the scripts share. Each wait of Vim has a deadline; past it Vim says so in its stages and exits with 1. */
const preamble = `
function! Stage(name)
  call writefile([a:name], '../vim/stages', 'a')
endfunction
function! Buffer(name)
  call writefile(getline(1, '$'), '../vim/' . a:name)
endfunction
" A person takes a moment before a message. In it the host's own reads of the file end: the one after its start,
" and the one after each block. So the next block can only come from the host noticing what Vim writes.
function! Think()
  sleep 300m
endfunction
" Waits until the host has put block n into the file.
function! Block(n)
  let l:waits = 0
  while match(readfile('chat.md'), 'petrus:end ' . a:n) < 0
    if l:waits >= 320
      call Stage('no block ' . a:n . ' after 8 s')
      cquit
    endif
    sleep 25m
    let l:waits += 1
  endwhile
  call Stage('block ' . a:n)
endfunction
`;

function lines(...parts: readonly string[]): string {
	return parts.join("\n");
}

function block(n: number, written: string): readonly string[] {
	return [`<!-- petrus:assistant ${String(n)} -->`, written, `<!-- petrus:end ${String(n)} -->`];
}

let directory = "";
/** The directory of the chat file. Only Vim and the host put files in it. */
let chat = "";
let file = "";
/** Where the script of Vim is, and what Vim reports: its stages, its buffers, what it said. */
let reports = "";

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "markdown-chat-vim-"));
	chat = join(directory, "chat");
	reports = join(directory, "vim");
	file = join(chat, "chat.md");
	mkdirSync(chat);
	mkdirSync(reports);
});

afterEach(() => {
	killProcesses();
	rmSync(directory, { recursive: true, force: true });
});

function report(name: string): string {
	const path = join(reports, name);
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Runs Vim over the chat file with the script, to its end. `input` is what Vim reads when it asks a question. It
 * gives the exit code of Vim with the stages that the script reached, so a failure shows where Vim stopped.
 */
async function vim(
	script: string,
	input: string,
): Promise<{ readonly code: unknown; readonly stages: readonly string[] }> {
	writeFileSync(join(reports, "script.vim"), preamble + script);
	const editor = kept(
		spawn(vimProgram, ["-u", "NONE", "-N", "-es", "-S", "../vim/script.vim", "chat.md"], {
			cwd: chat,
			stdio: ["pipe", "ignore", "ignore"],
		}),
	);
	editor.stdin?.end(input);
	const code = await endOf(editor);
	return { code, stages: report("stages").split("\n").slice(0, -1) };
}

/** The host over the chat file, with a model that answers at once, once it has started. */
async function host(): Promise<Running> {
	const running = startHost(file, "answers", 50);
	await running.printed(`chat ${file}, state ${statePath(file)}, model faux/faux-1`);
	return running;
}

/** Ends the host, and gives the user's messages of its transcript. */
async function closed(running: Running): Promise<readonly string[]> {
	running.signal("SIGTERM");
	expect(await running.ended).toBe(0);
	return askedIn(await openNodeSqliteStorage(statePath(file)));
}

describe("Vim and the host", () => {
	test(
		"a Vim that loads the file again after each block has a chat of two turns",
		async ({ skip }) => {
			withVim(skip);
			const running = await host();
			const session = await vim(
				`
set autoread
call Think()
execute "normal! i${first}"
write
call Stage('wrote the first message')
call Block(1)
checktime
call Buffer('buffer-after-block-1')
call Think()
execute "normal! Go${second}"
write
call Stage('wrote the second message')
call Block(2)
qa!
`,
				"",
			);
			expect(session).toStrictEqual({
				code: 0,
				stages: ["wrote the first message", "block 1", "wrote the second message", "block 2"],
			});
			await running.printed("block 2 written");
			const withBlock1 = lines(first, "", ...block(1, answerTo(first)), "", "");
			// Vim held block 1 in its buffer before the second message was typed.
			expect(report("buffer-after-block-1")).toBe(withBlock1);
			expect(readFileSync(file, "utf8")).toBe(lines(withBlock1 + second, "", ...block(2, answerTo(second)), "", ""));
			// The model got the first turn with the second message.
			expect(running.lines().filter((line) => line.startsWith("model saw"))).toStrictEqual([
				"model saw 1 messages",
				"model saw 3 messages",
			]);
			expect(await closed(running)).toStrictEqual([first, second]);
			// Vim's swap file, its backup and the host's temporary file are gone.
			expect(readdirSync(chat).sort()).toStrictEqual([".chat.md.petrus.sqlite", "chat.md"]);
		},
		timeFor(4),
	);

	test(
		"a Vim that writes an old buffer over a block warns, and the message is asked again",
		async ({ skip }) => {
			withVim(skip);
			const running = await host();
			const session = await vim(
				`
call Think()
execute "normal! i${first}"
write
call Stage('wrote the first message')
call Block(1)
" The buffer is the one from before the block: Vim was not told to look at the file.
call Think()
execute "normal! Go\\<CR>${second}"
redir => g:said
write
redir END
call writefile(split(g:said, "\\n"), '../vim/said')
call Stage('wrote the old buffer over block 1')
call Block(1)
qa!
`,
				"y",
			);
			expect(session).toStrictEqual({
				code: 0,
				stages: ["wrote the first message", "block 1", "wrote the old buffer over block 1", "block 1"],
			});
			expect(report("said")).toContain("WARNING: The file has been changed since reading it!!!");
			expect(report("said")).toContain("Do you really want to write to it (y/n)?y");
			const both = lines(first, "", second);
			// The answer to the first message is gone from the file, and both paragraphs are one message under number 1.
			expect(readFileSync(file, "utf8")).toBe(lines(both, "", ...block(1, answerTo(both)), "", ""));
			const timesWritten = (): number => running.lines().filter((line) => line === "block 1 written").length;
			await until(() => timesWritten() === 2, "the second line about block 1", patience);
			expect(await closed(running)).toStrictEqual([first, both]);
		},
		timeFor(4),
	);
});
