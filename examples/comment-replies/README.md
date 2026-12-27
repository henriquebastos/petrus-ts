# Example: comment replies

This host reads GitHub webhook deliveries from files. Each new fact fires one source, a transition
with no inputs. The scheduler later starts `answer` for each comment on an opened pull request.
Replies stay in the net as tokens. The example needs no GitHub access.

```sh
node examples/comment-replies/src/main.ts /tmp/comment-replies-state examples/comment-replies/sample/*.json
```

Pi Durable keeps JSONL files in the directory you give as the first argument. Each output line names the
delivery and reports `applied`, `repeated`, or `ignored` with a reason. The last line shows the marking.
If the run stops on a bad file, fix it and repeat the command. Earlier deliveries add nothing the second time.

## 1 The parts

- `src/net.ts` defines all three transitions in one graph. The `opened` source puts a resource token on `free`.
  The `commented` source puts a comment on `comments`. The `answer` guard matches both repository and pull request.
  Each colour set uses `compile(schema).check` from pi-schema.
- `src/deliveries.ts` checks the payload fields it reads. `toBatch` returns a request id and one source event
  with an `ok` result, or a reason to ignore the delivery.
- `src/host.ts` passes the batch to `deliverScopedInTx`. The host commits the GitHub receipt, source firing and
  selection request together. `handleDelivery` reports acceptance, not completion of `answer`.
- `src/main.ts` reads the clock and arguments, installs the runtime extension and opens a Harness on JSONL
  storage. The runtime and Harness share a clock. The command uses the root conversation and waits for the
  Harness to become idle after each file.

## 2 Choosing the request id

The host uses the request id as a delivery key within this instance and the `github` integration.
The key must name the fact, not the attempt to send it.

- GitHub keeps the `X-GitHub-Delivery` id on a redelivery
  (<https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks>). So the delivery id is
  enough when redelivery is the only repeat.
- A poll that finds the same comment, or a second event about it, has another delivery id. So this app builds the id
  from the fact's own ids: `comment:<id>` and `pull-request:<repository id>/<number>`. A redelivery, a second
  delivery and a poll then make one batch.
  Test: `test/host.test.ts` "adds a fact once, whether it comes again as a redelivery or as a new delivery".
- An id must be unique where the app runs. A comment id is unique on GitHub, but a pull request number only in its
  repository, so the id and the token hold the repository id.
  Test: `test/host.test.ts` "keeps pull requests with one number in two repositories apart".
- The host rejects a different event under the same key. A login can change, so the comment carries the author's
  user id instead. Tests: `test/host.test.ts` "names a batch by the fact's own ids, not by the delivery id, and keeps only ids in its tokens"
  and "rejects a changed author for a previously received comment".

## 3 What the example shows

- Two comments can arrive before `opened`. Once the resource token arrives, a separate commit reserves it and
  the first comment for `answer`. After the default worker ends, the coordinator commits a token on `replies`
  and returns the resource token. Only then can a later step reserve the second comment.
  Test: `test/host.test.ts` "answers queued comments one step at a time per pull request when the resource token arrives".
- The edge ignores what it does not read: a comment on an issue, another event, a payload that does not match.
  Test: `test/host.test.ts` "ignores a comment on an issue, another event, and a payload that does not match".
- If the host stops after accepting a comment but before answering, reopening resumes the scheduled reply.
  The stored receipt prevents a repeat from adding a second token or spending another credit.
  Tests: `test/jsonl-storage.test.ts` "reopen preserves a scheduled reply and a duplicate delivery does not spend more credit",
  "a new Harness over the same JSONL directory reads what the last commit wrote" and
  "the same delivery sent again on the new Harness adds nothing".
- The command above, run twice, adds nothing the second time.
  Test: `test/main.test.ts` "runs the sample deliveries, and a second run of the same deliveries adds nothing".
- The delivery file schema allows only `id`, `event` and `payload`. An extra field stops the run with an error
  that names the file.
  Test: `test/main.test.ts` "a delivery file with a field more stops the run with an error that names the file".

## 4 Limits

- A comment on a pull request whose `opened` delivery never came waits: nothing gives that pull request a token.
- The example permits 10,000 starts of `answer`. Sources spend no credit. Reopen does not reset the ceiling.
  A host must inspect and explicitly raise the ceiling when more work is intended.
- Existing old-model state directories are not migrated. Use a fresh directory for native execution.
- One process at a time may use the state directory.
- `src/main.ts` opens the storage with `fsync` on: Durable flushes a commit's files to the disk before it appends
  the commit's marker, so after a power loss the state holds whole commits only. Durable does not flush the marker
  before the commit returns, so a power loss can lose the last commits that it acknowledged.
- The edge does not check the webhook signature. A real app verifies `X-Hub-Signature-256` against the raw body
  before accepting a delivery.
