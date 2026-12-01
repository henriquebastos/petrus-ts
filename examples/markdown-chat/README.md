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
change and the read. The state is a hidden SQLite file beside the chat file, ending in
`.petrus.sqlite`. The terminal shows each block written, unanswered message and report, equal ones
in a row once.

## 1 The file

```markdown
Capital of France?

<!-- petrus:assistant 1 -->
Paris.
<!-- petrus:end 1 -->

And Germany?
```

Only `src/document.ts` knows the format. The host writes the markers.

- The text after the last block, trimmed, is the next message.
- A reply is only inserted. Test: `test/document.test.ts` "only inserts: the text before and after one place
  stays as it is".
- The block goes below its message. Text written below it meanwhile stays below; a message changed
  meanwhile gets the block above it. Both are answered next. Tests:
  `test/net.test.ts` "text appended during an answer stays and is answered next, with no new save from the host" and "a question edited while the answer runs gets the block above it
  and is answered next".
- A block's number is one more than the highest in the file. Test: `test/document.test.ts` "is one more than the
  highest number of a block, in any order of the blocks".
- An answer line that is a marker gets a backslash: it cannot end the block.

## 2 The net

`src/net.ts`. Places: `saves` (a token per save), `idle` (the cycle's one token), `messages` and
`replies`. Each handler transition runs a native Durable task, retrying failed work after two
seconds ([handlers.md](../../packages/runtime/docs/handlers.md)):

- `read` takes a save and the cycle's token, and reads the file. Variant `message` puts the message and its
  block number on `messages`; `nothing` returns the token.
- `answer` takes a message and asks the assistant. Variants `answered` and `unanswered` both put a reply on
  `replies`; for `unanswered` a note with the reason.
- `publish` takes a reply and writes its block. Variant `published` returns the token and puts a save on
  `saves`: the next cycle reads what you wrote meanwhile.

At every commit `idle + read:busy + messages + answer:busy + replies + publish:busy = 1`: one cycle runs at a
time, so file reads and writes never overlap. Test: `test/net.test.ts` "each paragraph is answered once and stays in the file, under any writes during answers and a stop at any commit".

## 3 The parts

- `src/net.ts` has two seams: `ChatFile` reads the text with a version and writes only at that version;
  `Assistant` asks a message under a request id.
- `src/durable-assistant.ts` submits the message to a Durable conversation under the operation's id; Durable's
  tasks do the agent's work. The conversation is a promise: the runtime takes the executions before the
  Harness opens.
- `src/disk-file.ts`: the version is the text; a write renames a temporary file over it, so no editor
  reads half of one.
- `src/save-reporter.ts`: a change restarts the quiet time; its end enqueues one save, and one more after an
  enqueue that still ran.
- `src/directory-watch.ts` watches the directory: a rename ends a file's watch.
- `src/host.ts` connects the parts; `src/command.ts` gives the exit code.
  - `createRuntime` has no initial marking, so each start enqueues the cycle's token under request id
    `start`; the runtime adds it once. Test: `test/host.test.ts` "a second start over the same storage adds no
    second token of the cycle".
  - A start reads the file, and again a quiet time later: the system's watch misses its first moment.
  - A change counts when it has the file's name, in any case and Unicode form, or none. Test:
    `test/host.test.ts` "passes a change whose name differs from the file's only in case or in Unicode form".

## 4 Stops and crashes

Work can run again: `answer` finds its submission under the operation's id, `publish` its block. No stop
loses a message or answers one twice:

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
- A model failure puts a note in the block and the detail on the terminal. Test:
  `test/net.test.ts` "a model error gives its error text to the host, and the block holds only the note with the
  reason".
- Exit code 1: a failed Harness, close or start (one line), a second Ctrl+C, a broken watch, or 10,000
  transition starts in one run, about 2,000 turns. Tests: `test/host.test.ts` "a watch that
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
`Host` header. Frames are replay positions, not committed snapshots; none sent disagrees with the committed marking.
An old tab reconnects after a restart. LOG shows every `--view` run's lines, start-up ones at `f0`: each is a
conversation entry outside the model's context, costing a commit; a `--view` start reads the whole
conversation. Lines from the close on (`closed`) are not stored. Runs are unbounded: each commit copies the whole
log; host and page keep all frames.
Tests: `test/command.test.ts` "--view serves the app and feeds the running net and the terminal's lines";
`test/host.test.ts` "a view shows earlier runs' lines; the model sees none";
`test/view-server.test.ts` "answers 403 to a Host header that does not name its own address",
"a malformed request target gets 400", "listens on 127.0.0.1 only".

## 6 Limits

- One process may own a state; nothing prevents a second.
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
- An answer's backslash before a marker line is not reversible: a line that had one looks the same.
- Durable retries a transient model error for seconds; then comes the note.
- A block number has at most 15 digits; a file with the last one gets no answer until that block goes.
- The close waits for the model request.
- A block written just before a kill misses the terminal.
- A symbolic link as chat file becomes a regular file at the first write; its target keeps its text.
- Each write replaces the file: macOS loses creation time and extended attributes.
- The state grows with every save, also an empty one: the runtime keeps the log (section 1e of
  [spec.md](../../packages/runtime/docs/spec.md)).
- A state from before the native-task runtime is refused: remove its file.
