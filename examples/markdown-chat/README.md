# Example: Markdown chat

A chat with an assistant in one Markdown file. You write at the end of the file and save; the host puts the
answer below. A fixed Petri net coordinates the cycle, and Pi Durable keeps the conversation, so you can stop the
host and go on later.

```sh
export OPENAI_API_KEY=...
node examples/markdown-chat/src/main.ts notes/chat.md [--model <provider>/<id>] [--settle-ms <n>]
```

The host creates a missing file and waits while it is empty. The default model is `openai/gpt-6-luna`, with no
tools and no system prompt. `--settle-ms` (default 2000) is the quiet time after a change before the host reads
the file. The state is a hidden SQLite file next to the chat file, ending in `.petrus.sqlite`. The terminal shows
the start, each block written, each message not answered, and the Harness's reports, equal ones in a row once.

## 1 The file

```markdown
What is the capital of France?

<!-- petrus:assistant 1 -->
Paris.
<!-- petrus:end 1 -->

And of Germany?
```

Only `src/document.ts` knows the format. The host writes the markers.

- The text after the last block, trimmed, is the next message.
- A reply is only inserted. Test: `test/document.test.ts` "only inserts: the text before and after one place
  stays as it is".
- The block goes below its message. Text written below the message meanwhile stays below the block; a message
  changed meanwhile gets the block above it. Both are answered next. Tests:
  `test/net.test.ts` "text appended while the answer runs stays in the file and is answered next, in its own
  block, with no new save from the host" and "a question edited while the answer runs gets the block above it
  and is answered next".
- A block's number is one more than the highest in the file. Test: `test/document.test.ts` "is one more than the
  highest number of a block, in any order of the blocks".
- An answer line that is a marker gets a backslash, so it cannot end the block.

## 2 The net

`src/net.ts`. Places: `saves` (a token for each save), `idle` (the one token of the cycle), `messages` and
`replies`. Its handler transitions run as Durable tasks ([handlers.md](../../packages/runtime/docs/handlers.md)):

- `read` takes a save and the token of the cycle, and reads the file. Variant `message` puts the message and its
  block number on `messages`; `nothing` gives the token back.
- `answer` takes a message and asks the assistant. Variants `answered` and `unanswered` both put a reply on
  `replies`; for `unanswered` it is a note with the reason.
- `publish` takes a reply and writes its block. Variant `published` gives the token back and puts a token on
  `saves`, so the next cycle reads what you wrote meanwhile.

At every commit `idle + read:busy + messages + answer:busy + replies + publish:busy = 1`: one cycle runs at a
time, so the handlers' reads and writes of the file never overlap. Test: `test/net.test.ts` "each paragraph is
answered once and stays in the file, for any paragraphs written while answers run and a stop at any commit".

## 3 The parts

- `src/net.ts` has two seams: `ChatFile` reads the text with a version and writes only while the file is at
  that version; `Assistant` asks a message under a request id.
- `src/durable-assistant.ts` submits the message to a Durable conversation under the operation's id; Durable's
  tasks do the agent's work. It takes the conversation as a promise: a handler of `@petrus/runtime` gets its
  operation id and a signal, not its conversation, and the runtime takes the handlers before the Harness opens.
- `src/disk-file.ts`: the version is the text, and a write renames a temporary file over the file, so an editor
  never reads half a file.
- `src/save-reporter.ts`: a change notice restarts the quiet time; its end enqueues one save, and one more after
  an enqueue that still ran. Test: `test/save-reporter.test.ts` "gives one save for each run of notices that
  come closer than the quiet time, numbered from 1 in the boot".
- `src/directory-watch.ts` watches the directory: a save by rename ends a watch on the file.
- `src/host.ts` connects the parts.
  - `createRuntime` has no initial marking, so each start enqueues the token of the cycle under the request id
    `start`; the runtime adds it once. Test: `test/host.test.ts` "a second start over the same storage adds no
    second token of the cycle".
  - Each start reads the file, and again a quiet time later, as the system's watch misses its first moment.
    Test: `test/host.test.ts` "a change that the watch does not report, made right after the start, is answered
    one quiet time later".
  - A change counts when it has the file's name, in any case and Unicode form, or no name. Test:
    `test/host.test.ts` "passes a change whose name differs from the file's only in case or in Unicode form".
- `src/command.ts` gives the exit code; `src/main.ts` is the composition root.

## 4 Stops and crashes

A handler can run again: `answer` finds its submission under the operation's id, and `publish` finds its
block. So a stop loses no message and answers none twice:

- A stop of the storage at any commit. Test: `test/net.test.ts` "after a stop at any commit of one turn, a new
  Harness over the same storage leaves one block for the message and the message once in the transcript".
- Ctrl+C, also during an answer, closes the host; the exit code is 0. Test: `test/main.test.ts` "SIGINT while
  the model answers closes the host and exits with 0, and the next start gives the one block".
- A killed process. Test: `test/main.test.ts` "a process killed while the model answers leaves the message to
  the next start: one block, and the message once in the transcript".
- Durable parks a task cut off five times in a row. A start runs parked tasks again (`Harness.inspect`,
  `Harness.retryTask`). Test: `test/main.test.ts` "after five kills during one answer the sixth start runs the
  parked tasks again: one block, and the message once in the transcript".
- A new start continues the conversation. Test: `test/host.test.ts` "a new host over the same directory, after
  a message was written while none ran, continues the conversation".
- A save between the read and the write of `publish`: the write is refused, and `publish` reads again. Test:
  `test/net.test.ts` "a save by the user between the read and the write of publish survives, and the block is
  there".
- A model failure puts a note with the reason in the block and the detail on the terminal. Test:
  `test/net.test.ts` "a model error gives its error text to the host, and the block holds only the note with the
  reason".
- The exit code is 1 after a failed Harness, a failed close, a second Ctrl+C, or a watch that broke: the host
  logs the error and closes, as it would see no save. Tests: `test/command.test.ts` "is 1 when the host ended
  as failed"; `test/host.test.ts` "a watch that breaks is logged and ends the host as failed, with exit code 1".
- A wrong command line prints one line and exits with 2.

## 5 Limits

- Only one process may own a file's state, and nothing prevents a second host.
- A save between the version check of a write and its rename is lost; no lock closes that window.
- Load the file again in the editor after each block (Vim: `:set autoread`, then `:checktime`). An old buffer
  written over a block asks its message again; Vim warns before such a write.
- The quiet time is the only sign that you finished. With an editor that saves by itself, a pause longer than
  its autosave plus the quiet time sends what you typed so far. The read after a publish waits no quiet time.
- A whole block pasted below a typed question becomes the last block: that question is never answered.
- A block with the number of a running answer, written by hand meanwhile, drops that answer. The message is
  asked once more, under the next number.
- The backslash before an answer's marker line is not reversible: a line that had one looks the same.
- Durable asks the model again after an error that can pass, with waits of seconds; the note comes after.
- A block number has at most 15 digits. A file whose highest block has the last number gets no answer until you
  remove that block.
- The close waits until the request to the model ends.
- A block written just before a kill is in the file, not on the terminal.
- For a chat file that is a symbolic link, the first write puts a regular file in its place; the target keeps
  the old text.
- Each write replaces the file with a new one: on macOS its creation time and extended attributes are lost.
- The state grows with every save, also one with no message: the runtime keeps the log of a net instance
  (section 4 of [spec.md](../../packages/runtime/docs/spec.md)).
