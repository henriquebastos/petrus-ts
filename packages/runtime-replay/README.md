# 1 Playback from net revisions

`frameFromSnapshot(snapshot, seq?)` turns one `NetInstanceSnapshot` into one `ViewFrame`.
You can open a completion directly. Its snapshot contains the original inputs, even if the reservation no longer
appears in the viewer. Playback needs no earlier revision, executable net, or running task.
It never calls a guard, arc expression, or selection policy. The runtime import contains types only.

## 1a Reading one frame

A route takes one paid order and sends two identical copies to the audit place on parallel output arcs.

| Revision | Change | Marking after the commit | Evidence in this frame |
| --- | --- | --- | --- |
| 12 | `external` | One paid order | The source starts and completes in this batch. |
| 15 | `reserve` | Empty | `started` names the active route. Its `inFlight` entry holds the order. |
| 19 | `complete` | Two audit copies | `completed` holds the original order and both outputs with distinct arc IDs. |

The optional `seq` identifies the exact Chord revision, not a position in the frame array. Sequences can skip numbers.
The snapshot supplies the marking, active firings, and enabled bindings. If inspection failed, `enabledError` explains
why `enabled` is empty. An empty list alone means inspection found no enabled bindings.

`lastChange` determines the frame kind:

- `initial`: the initial marking. A missing change gives a null time. An `init` change supplies its time.
- `external`: one ordered batch of source firings. Each ID in `started` identifies a firing in `completed`.
- `reserve`: one step can start several internal firings. Match each ID in `started` to an `inFlight` entry by `opId`.
- `complete`: one internal firing leaves `inFlight`. Its completion keeps the binding, start time, inputs,
  tests, completion time, result variant, value, and outputs. A sink can complete with no outputs.
- `budget`: a start budget update, with no token movement.

The `tests` in each active and completed firing describe the reservation, not the current marking.
For example, the completion can show a successful inhibitor test even if a hold arrived after reservation.
Only `started` firings show input movements. Only `completed` firings show output movements. Tests show no movements.

Use `started` and `completed` for the full batch. For example, the `reserve` frame's `opId`, label, and binding
describe only its first start. The `external` label lists distinct source names, but the binding belongs to the first firing.

Tests: `test/replay.test.ts`
"rejects missing firing evidence instead of inventing a frame",
"materializes a cold completion frame with full inputs, tests, parallel outputs, and zero engine calls" and
"preserves enabled inspection errors, external batches, reserve, and budget pause frames".
Tests: `../../examples/classics/test/recording.test.ts`
"a cold completion carries the consumed tokens without an earlier frame" and
"records plain transitions and handlers as separate reservation and completion revisions".

## 1b Exporting a recording

Pass `net`, `title`, `source`, `graphVersion`, and `snapshots` to `recordingFromSnapshots`.
Each `SnapshotRevision` pairs a `snapshot` with an optional `seq`. Supply the revisions in display order.
The adapter projects the authored net once and keeps that order. It does not fetch or sort revisions.
`frameFromSnapshot` checks test IDs and order without a graph. A firing cannot move a token on another firing's test arc.
For a direct seek, call `readRecording({ ...recording, frames: [frame] })` with the pinned graph and that one frame.
This checks the consuming inputs and tests against the same declarations as `recordingFromSnapshots` and `followInstance`.
For a read that lists variables, each recorded token must equal its bound value in declaration order, including repeats.
This check uses `tokenKey` and the graph's `readVariables`. It never evaluates expressions or consults the current marking.

Tests: `test/replay.test.ts` "refuses source tests and checks a reservation against the authored test arcs on export",
"a graphless snapshot rejects outputs on an active firing's test arc",
"a direct historical seek checks read tokens and consuming inputs against the pinned graph" and
"export checks each read variable against the binding in order, including repeated names".
Tests: `test/follow.test.ts` "a reservation with an extra test arc does not advance the page" and
"a reservation missing a bound read token does not advance the page".

The resulting [recording](../net-view-model/README.md) takes `committedMarking` and `committedInFlight` from the last frame.
An empty list gives one empty initial frame. A nonempty list needs no initial frame.
See `../../examples/pr-review/src/demo-storage.ts` for an export that pages through SQLite revisions and checks the
last marking against the running instance.

An initialized snapshot must have a nonempty graph version. Both `recordingFromSnapshots` and `followInstance`
reject a version that differs from the supplied `graphVersion`. If you omit it, the first nonempty version sets
the expected value for subsequent revisions. Only an explicit option sets the top-level version on an exported
recording. The host must supply the net for that version.

Test: `../../examples/classics/test/recording.test.ts` "replay preserves duplicate token values and equal-count replacements".

## 1c Following a running instance

`followInstance` takes the net, the instance name, title, source, and host callbacks. It subscribes and queues the
first read. The `wake` callback from `subscribe` and the follower's `refresh()` request another read.
Neither reads synchronously. Reads run one at a time. Multiple requests during a read cause one more pass.

- Supply `read` to return the latest snapshot and optional sequence. Without a pager, the follower can miss
  intervening revisions. It compares sequences when both reads provide one. Otherwise it compares serialized snapshots.
  Without a pager, each new frame gets a `livePosition` even if some reads supply `seq`. The position orders frames only within this feed.
  When the same snapshot gains a sequence, the follower replaces the recording without adding a frame.
  Tests: `test/follow.test.ts` "a one-frame live window advances without inventing a persisted sequence" and
  "losing and recovering a sequence never duplicates the same source firing" and
  "recovering the exact sequence replaces the live tail without appending it".
- For complete history, also supply `readSince(afterSeq)`. The follower uses it instead of `read`.
  Start at `undefined`, then return revisions strictly after the last sequence. Each sequence must be a positive
  safe integer greater than the preceding one. The follower checks each page before publishing it and continues
  until the pager returns an empty page.

Send `snapshot()` to a new display, then forward `emit` messages. Before the first revision, the snapshot holds
an empty initial frame. The first nonempty read replaces it with a `recording`. Subsequent `frames` messages
append at `from`, the number of frames already held. The follower retains at most `maxFrames` frames
(default 500, minimum 1). When it drops older frames, it sends the entire retained window as a new `recording`.
This limit counts frames, not bytes or the size of a page returned by the host.

A read or validation error calls `report` and emits `failed`. Until recovery, `snapshot()` also returns `failed`.
Consecutive failures with the same message produce no further notifications. On recovery the follower sends a replacement `recording`, even if no new revision arrived.
A rejected page does not advance the cursor. Tests: `test/follow.test.ts` "retries a malformed page from the last displayed sequence" and
"a frame that cannot be cloned for a subscriber does not advance the page".
The host can call `refresh()` after a reconnect. The follower has no polling timer.
`stop()` unsubscribes once and ignores any outstanding read's result or error.

Test: `test/follow.test.ts`
"emits incremental frames, bounds live window with resync recording, and recovers after read failures".
Test: `../../examples/classics/test/follow.test.ts`
"a display that connects at any commit of a real run ends with all committed revisions and the committed marking".
Test: `../host/test/delivery-and-revisions.test.ts`
"pages exact SQLite revisions across restart, rejects non-existent/gapped seqs, cold-seeks self-contained completions, and streams live via readSince".
