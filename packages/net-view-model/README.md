# 1 Display data for Petrus

`src/index.ts` exports the types and functions that hosts and viewers share. `NetGraph` describes the authored net.
`ViewFrame` describes its state at one revision. `NetLayout` supplies positions and routes independently of both.
None of these types requires React or stores executable expressions.

## 1a Projecting the graph

`projectNet(net)` creates one node per place and transition. It adds no places for active work or results.
Node IDs start with `place:`, `transition:`, or `handler:`. A place and a transition can share a name.
Use IDs to select nodes. Use names to look up markings and bindings.

A transition without incoming arcs has `source: true`. The host fires sources, not the scheduler.
A handler node lists all its declared `variants`, even those without outputs.

`ViewArc.kind` is `read` or `inhibitor` for each arc that tests tokens. Consuming inputs and outputs omit `kind`.
Each test has its own edge. Its label lists the variables or says `expression`.
Variable reads also carry `readVariables` in declaration order, including repeated names. Never split the label to recover them.
Tests: `test/model.test.ts` "projects and reads parallel arcs with and without a kind" and
"copies read variables by index rather than using their iterator or parsing the label".

Each input arc and each plain output arc has its own edge. For handler outputs, the first arc to a place in
each variant shares one edge. The second arcs to that place share a second edge, and so on.
For example, `pass` sends two outputs to `reports`, `warn` sends one, and `drop` sends none.
The first edge reads `pass | warn`, the second reads `pass`, and `drop` appears only on the node.

Use `ViewArc.id` for layout. Use `ViewArc.arcIds` to match a recorded movement to an edge.
A grouped edge takes the first arc's ID and lists all the underlying IDs. This keeps parallel arcs distinct
even when they carry identical tokens.

Test: `test/model.test.ts` "projects sources, outputless variants, grouped multi-variant edges, and distinct parallel arcs".
Test: `../../examples/classics/test/recording.test.ts` "projection preserves parallel arcs and separates place IDs from transition IDs".

## 1b Inspecting a marking

For a static preview, `inspectMarking(net, marking)` calls Petrus to find enabled bindings, including enabled sources.
`initialFrame(net, marking)` uses that inspection and sets `at` to `null` and `inFlight` to an empty list.
Neither function fires a transition. Both can evaluate guards and input expressions.
For playback, use the frame's stored `enabled` or `enabledError` instead.

`viewTokens(marking, place)` reads only the marking's own keys. It preserves token order and duplicates.
`markingChange(before, after)` compares the two multisets at each place by `tokenKey`.
If a place loses a token and receives an equal one, neither copy appears in the difference.
Use the frame's per-arc movements to inspect what a firing consumed or produced.

Test: `test/model.test.ts` "displays an empty net and treats prototype names as token keys".
Test: `test/marking-change.test.ts` "before minus removed plus added is after, and no place has an equal token on both sides".

## 1c Recordings

A `Recording` uses `format: "petrus-recording-2"`. It contains a title, source, graph, optional `graphVersion`,
and at least one frame. `committedMarking` and `committedInFlight` describe the host's latest committed state.
They need not match the historical frame that a reader selects.

A frame contains `marking`, `enabled`, and `inFlight`. The optional `seq` identifies a stored revision.
`started` lists firing IDs in order. Match them to `inFlight` by `opId` or to `completed` by `id` in that same frame.
A completed firing includes the original binding and inputs, both timestamps, the result variant and value,
and actual outputs. Each movement records the arc ID, place, and ordered tokens.

Both active and completed firings keep the `tests` from reservation. Each test records its kind, arc ID, place and ordered tokens.
Read tests come first, then inhibitors, in declaration order within each kind. Keep tests with empty token lists.
A test never moves a token. A firing with tests must consume at least one token on an input arc.
Source completions have empty `inputs` and `tests` lists.
See [runtime-replay](../runtime-replay/README.md) for conversion from runtime snapshots.

`readRecording` and `readLiveMessage` validate parsed JSON with pi-schema and throw `TypeError` for invalid shapes.
Both check the same frame kinds:

- `initial` takes a number or `null` for `at`. All other kinds require a number.
- `initial` and `budget` require an empty binding. `external`, `reserve`, and `complete` allow any binding.
- `reserve` and `complete` require `opId`. A `complete` frame also requires `variant` and `value`.

`hasValidTestEvidence(frames, graph?, committedInFlight?)` checks test IDs and order without running the net.
Without a graph, it collects test IDs from all supplied frames and committed firings. No movement can use those IDs.
With a graph, it also checks the number, kind and place of every test, including those in `committedInFlight`.
For each tested firing, input movements must match its consuming arcs in order. Empty expressions can leave gaps.
When `readVariables` is present, the tested tokens must match the original binding in that order.
A tested completion's `opId` and displayed binding must match the completed firing.
For a reservation with tests, they identify the first start, not the first entry in `inFlight`.
The readers reject invalid evidence. They do not verify execution history or check token colour sets.
The host must supply a valid graph and JSON-compatible values.

Tests: `test/test-evidence.test.ts`
"a projected graph accepts the reservation tests exactly once each, even for an empty token list",
"a tested firing must consume a token even when the test checks an empty token list",
"tested firings can skip an empty input expression but cannot invent, repeat or reorder movements",
"a variable read checks the original binding, not a label or the current marking",
"a live update shares test IDs across its frames and committed firings",
"a cold completion must display the tested firing's own binding and operation ID",
"a tested reservation displays the first start's binding even when another firing comes first in flight",
"rejects evidence as movement and tests on source completions" and
"a source completion has neither input movements nor tests".

Tests: `test/recording.test.ts`
"a frame whose time and binding are those of its kind is read, in a recording and in a live message" and
"a frame whose time or binding is not that of its kind is refused, in a recording and in a live message".

## 1d Live messages

Start with `emptyLiveView` or `null`. Pass each `LiveMessage` to `applyLive(view, message)`.
Keep the returned `LiveView`. If the result is `"resync"`, reopen the feed and apply its replacement snapshot.

- `recording` replaces the entire recording, even when the new window is shorter. It sets the status to `following`.
  The host supplies an `instance` name that stays the same across restarts of that instance.
- `frames` appends frames and replaces both committed fields. `from` must equal the number of frames held,
  not a revision sequence. A mismatch or an update before a recording returns `"resync"`.
  A `frames` message has no graph. `applyLive` checks its evidence against the held graph and returns `"resync"` on a mismatch.
  Test: `test/test-evidence.test.ts` "checks IDs before a live update and checks the held graph before appending".
- `starting` and `failed` keep the recording and notes but change the status. A failure includes a message.
  The view cannot accept more `frames` until it receives a `recording`.
- `note` adds a host log line. `ViewNote.position` counts frames in a window. When supplied, `revisionSeq` identifies the exact revision even after the window slides. The message's `seq` counts notes from zero
  in this feed, independently of frame sequences.

A replacement recording keeps notes from the same instance and notes that arrived before the first recording.
It drops notes from another instance. The host can resend notes after reconnecting. An identical note at the
same sequence changes nothing. A different note replaces that note and removes all later notes.
A gap in note sequences returns `"resync"`.

Tests: `test/live.test.ts` "a snapshot and the frames after it, in any pieces, give the recording of one snapshot",
"a starting keeps the recording and the notes and ends a failure, and the recording after it gives the view of that recording alone",
"frames before a snapshot, and frames after a failure, are a resync",
"frames from another position than the number of frames held are a resync, and frames from that number are not",
"notes sent again after a snapshot of the same instance do not repeat",
"another note at a seq that is held starts the log again from there, as after a restart of the host" and
"reads every message that applyLive accepts, after a trip through JSON".
