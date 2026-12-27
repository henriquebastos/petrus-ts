# Example: Markdown chat

A chat with an assistant in one Markdown file. You write at the end and save; the host puts the
answer below. A fixed Petri net coordinates the cycle; Pi Durable keeps the conversation over
restarts.

```sh
export OPENAI_API_KEY=...
node examples/markdown-chat/src/main.ts notes/chat.md [--model <provider>/<id>] [--settle-ms <n>]
```

The host creates a missing file and waits while it is empty. The default model is
`openai/gpt-6-luna`, without tools or system prompt. `--settle-ms` (default 2000) is the quiet time between a
change and the host's read. The state is a hidden SQLite file beside the chat file, ending in
`.petrus.sqlite`. The terminal shows each block written, each unanswered message and each report, a repeat in a row once.

## 1 The file

```markdown
Capital of France?

<!-- petrus:assistant 1 -->
Paris.
<!-- petrus:end 1 -->

And Germany?
```

The host writes the markers (`src/document.ts`).

- The text after the last block, trimmed, is the next message.
- A reply is only inserted. Test: `test/document.test.ts` "only inserts: the text before and after one place
  stays as it is".
- The block goes below its message. Text written below it meanwhile stays below; a message changed
  meanwhile gets the block above it. Both are answered next. Tests:
  `test/net.test.ts` "text appended during an answer stays and is answered next, with no new save from the host" and "a question edited while the answer runs gets the block above it
  and is answered next".
- A block's number is one more than the highest in the file. Test: `test/document.test.ts` "is one more than the
  highest number of a block, in any order of the blocks".
- An answer line that is a marker gets a backslash, so it cannot end the block; a line that had one looks the same.

## 2 The net

`src/net.ts` defines four transitions. Only `save` has no inputs. The host fires this source at startup and
after a file change. It commits the save token and the delivery receipt together. The host cannot start `answer`
directly. Test: `test/net.test.ts` "the host cannot fire answer directly to bypass the message place".

The scheduler reserves inputs in a later commit. Each worker retries failed work after two seconds.
After the worker ends, its coordinator commits the outputs and requests selection again.

- `read` takes a save and the `idle` token. `message` puts the text and block number on `messages`.
  `nothing` returns the token to `idle`.
- `answer` asks the assistant. It puts the answer or an `unanswered` note on `replies`.
- `publish` writes the block. Completion returns the `idle` token and adds a save to read edits made meanwhile.

One cycle runs at a time. Counting tokens in parentheses and active firings in brackets, each committed snapshot
satisfies `(idle) + [read] + (messages) + [answer] + (replies) + [publish] = 1`.
Test: `test/net.test.ts` "each paragraph is answered once and stays in the file, under any writes during answers and a stop at any commit".

## 3 The parts

- `src/net.ts` has two seams: `ChatFile` reads the text with a version and writes only at that version;
  `Assistant` asks a message under a request id.
- `src/durable-assistant.ts` asks a Durable conversation under the operation's id.
- `src/disk-file.ts` writes by renaming a temporary file over the file, so no editor reads half of one.
- `src/save-reporter.ts` turns changes into saves; `src/directory-watch.ts` watches the directory.
- `src/host.ts` connects the parts. `src/command.ts` gives the exit code. Initialization puts one token on
  `idle`. Reopening preserves the cycle's current state. Test: `test/host.test.ts` "a second start over the same
  storage adds no second token of the cycle". A change counts when it has the file's name, in any case and
  Unicode form, or none. Test: `test/host.test.ts` "passes a change whose name differs from the file's only in
  case or in Unicode form".

## 4 Stops and crashes

After a restart, `answer` reuses its firing id and `publish` checks for an existing block before writing:

- A stop at any commit. Test: `test/net.test.ts` "a stop at any commit of a turn leaves one block and the message once in the transcript".
- Ctrl+C closes the host: exit code 0. Test: `test/main.test.ts` "SIGINT during an answer exits with 0, and the next start gives the one block".
- A killed process. Test: `test/main.test.ts` "a kill during an answer leaves one block and the message once in the transcript".
- Durable retries a model request cut off by a kill three times, then the note says `interrupted`. Tests:
  `test/main.test.ts` "four kills during one answer give the note interrupted", `test/host.test.ts` "five deaths in a
  row lose no message".
- A new start continues the conversation. Test: `test/host.test.ts` "a new host over the same directory continues the conversation".
- A save between `publish`'s read and write refuses the write; `publish` reads again. Test:
  `test/net.test.ts` "a save by the user between the read and the write of publish survives, and the block is
  there".
- After Durable's retries of a transient model error, a failure puts a note in the block and the detail on the
  terminal. Test: `test/net.test.ts` "a model error gives its error text to the host, and the block
  holds only the note with the reason".
- Exit code 1: a failed Harness, close or start, a second Ctrl+C, a broken watch, or a pause for lack of credit.
  Each run grants 10,000 internal starts, about 2,000 turns. The `save` source spends no credit.
  Tests: `test/host.test.ts` "a watch that
  breaks is logged and ends the host as failed, with exit code 1", "a host that reached the start limit of one
  run ends as failed, and a new start goes on" and "a pause at the end of a transition ends the host".
- Exit code 2, with one line: a wrong command line, or a path that cannot be the chat file. Test:
  `test/main.test.ts` "a directory as the chat file prints one line and no stack, and exits with 2".

## 5 The live view

```sh
pnpm --filter @petrus/example-markdown-chat build
node examples/markdown-chat/src/main.ts notes/chat.md --view 5311
```

The host prints `view http://127.0.0.1:5311/`: that page follows the net and the
terminal's lines. `src/view-server.ts` listens only on 127.0.0.1, answers only GET and refuses a foreign
`Host` header. An old tab reconnects after a restart.

The host reads SQLite revisions in pages of 100. [runtime-replay](../../packages/runtime-replay/README.md)
builds each frame from one committed snapshot. The live view keeps at most 500 frames. LOG shows terminal
lines from `--view` runs, stored separately as conversation entries outside the model's context.
A line follows its revision number even after the frame leaves the window. Storage stops when the Harness starts to close.
Tests: `test/command.test.ts` "--view serves the app and feeds the running net and the terminal's lines";
`test/host.test.ts` "a view shows earlier runs' lines; the model sees none";
`test/view-server.test.ts` "answers 403 to a Host header that does not name its own address",
"a malformed request target gets 400", "listens on 127.0.0.1 only".

## 6 Limits

- The host locks the SQLite state for one process at a time. This lock does not cover the Markdown file.
- A file of invalid UTF-8 is reported and never written. Test: `test/host.test.ts` "a file that is not
  valid UTF-8 is reported and not written, and is answered once saved as UTF-8".
- A save between a write's version check and its rename is lost: there is no lock.
- Reload the file after each block (Vim: `:set autoread`, then `:checktime`). An old buffer
  written over a block asks its message again; Vim warns first. Test: `test/vim.test.ts` "a Vim
  that loads the file again after each block has a chat of two turns".
- Only the quiet time shows you finished: an autosaving editor sends what you typed before a long
  pause. The read after a publish does not wait.
- A block pasted below a typed question becomes the last: no answer comes.
- A hand-written block with a running answer's number drops that answer; the message is asked again
  under the next number.
- A block number has at most 15 digits; a file with the last one gets no answer until that block is removed.
- The close waits for the model request.
- A persistent file error keeps the worker retrying and the cycle occupied. An abort without a result
  also holds the cycle.
- A block written just before a kill misses the terminal.
- Each write replaces the file: a symbolic link becomes a regular file, its target unchanged; macOS loses
  creation time and extended attributes.
- SQLite retains past revisions, including saves with no message. A `--view` start reads the whole
  conversation to restore terminal notes. The frame limit does not bound note history or disk usage.
- Use fresh storage for this execution model. The host does not migrate older state files.
