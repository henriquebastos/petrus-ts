# 1 React viewer

`Viewer` displays a [recording](../net-view-model/README.md) or follows a live net on one authored graph.
Each frame shows one revision, which can include several source events or reservations.

## 1a Mounting the viewer

Pass `recording`, `layout`, `timer`, `clock`, and `feed` to `Viewer`. The host loads data and supplies the layout.
This package has no ELK, runtime replay, or Durable dependency. The optional `toolbar` appears in the header.
For a working example, see `../../examples/classics/viewer/app.tsx`.

- Load React Flow's stylesheet first, then `@petrus/net-viewer-react/style.css`. The viewer stylesheet includes
  document-level theme and reset rules. The header button cycles through the system theme, Mocha, and Latte.
  The document root keeps the choice in `data-theme`.
- Supply a `PlayTimer` that calls its callback at the requested interval and returns a function to cancel it.
  Play requests a tick every 650 milliseconds and stops at the last frame.
- Set `clock` to `undefined` for logical ticks such as `t42`. To show a time of day, supply a formatter for
  frame and note timestamps, as in `../../examples/markdown-chat/viewer/main.tsx`.
- Use a new React key for another instance, topology, or independent recording. Keep the key for updates to
  the same live run. A new layout under the same key moves the nodes without resetting the viewer.

For a custom page, use `NetCanvas` and `NodeInspector` separately. Both take the current frame, selected node ID,
and an `onSelect` callback. The canvas also needs the graph, layout, theme, `pulse`, and `pulseEvent`.
The inspector takes the recording. See [host actions](docs/actions.md) for optional controls.

Tests: `test/viewer.test.tsx` "a new layout under the same key moves the nodes to its positions",
"the history cards, the LOG and the frame inspector write a time as a logical tick, or as the host's clock says" and
"the theme toggle moves from the system theme to Mocha, to Latte and back, and a new viewer keeps the choice".

## 1b Inspecting a revision

The inspector lists new reservations and source firings in order, with IDs, bindings and links to transitions.
Completions show the variant and value. Enabled bindings or an inspection error appear separately.

**Consumed inputs** and **Produced outputs** show actual tokens per firing and arc, including duplicates.
**Tested conditions** lists read and inhibitor tests in declaration order, including empty token lists.
Even a standalone completion shows the original inputs and tests. Sinks produce nothing.

**Marking change** compares adjacent markings. Equal tokens on one place cancel out.
Only an `initial` frame compares against an empty marking when no prior frame exists.
Open a folded JSON value to read it in full.

The rail has three standard tabs:

- **Run history** shows a card per frame with the kind, derived token counts, and enabled transition names.
  Completion cards include the result variant. Select a card or a tick below the canvas to move the cursor.
- **Log** lists the host's `notes`. The viewer compares `revisionSeq` to the displayed revision and dims later notes.
  Without revision numbers it uses frame `position - 1`, with a minimum of zero.
- **Node** shows all tokens on a place, or a transition's enabled bindings and declared variants, including
  variants without outputs. It identifies sources and lists active firings for internal transitions.
  **About this recording** shows the host's committed marking and any committed active firings, regardless of the cursor.

Tests: `test/viewer.test.tsx`
"the inspector shows only new reservations in start order with their bindings and consumed inputs",
"live and standalone completions show the original reservation tests",
"each source firing selects its transition and shows its own binding and outputs in batch order",
"a mounted inspector drops every repeated arc row when the revision changes",
"renders handler nodes with in-flight badges, reserve/complete inspector details, and variant history labels",
"the frame inspector shows an occurrence's binding and its removed and added tokens as JSON per place",
"the frame inspector folds a long token value to one line that the reader can open",
"a click on a history card or a tape tick moves the cursor, and the rail keeps the cursor's card in view",
"a history card says that its marking change is derived, in a title and in its accessible name",
"a frame that arrives renders its own history card, and no card of an earlier frame again",
"the node tab names the host's committed marking without final, which a live run does not have" and
"the LOG tab dims a note written after a later frame than the cursor's, and not one written after the cursor's" and
"the Log tab compares revision numbers after the frame window slides".

## 1c Navigation and live updates

Set `feed` to `undefined` for a recording. The header reads `RECORDED` and the cursor starts at the first
`external` frame, or frame zero if there is none. With `feed="live"`, the viewer follows the last frame.
`feed="offline"` shows `OFFLINE` but preserves the ability to follow. The host manages the connection.

Frame numbers are zero-based positions in the current window. They are not Chord revision sequences.
Stepping back stops following. `BEHIND n` counts frames to the end, not skipped sequence numbers.
The viewer compares `seq` when both frames have one. Otherwise it compares `livePosition`.
If a pinned revision leaves the window, the viewer shows the oldest remaining frame.
When an offline recording drops live positions, the viewer keeps the cursor if possible.
Tests: `test/navigation.test.ts` "a new live position pulses at the same cursor without a persisted sequence" and
"withdrawing the feed keeps the latest frame after a window slide".
Test: `test/viewer.test.tsx` "a sliding live window flashes only occurrences newer than the previous tail".
Reaching the last frame or choosing **Go live** resumes following.

Use `[` and `]` to step, `{` and `}` to reach the ends, Space to play or pause, and `l` to go live.
The viewer listens on the document only while mounted. Text fields, choice controls, and editable content keep their keys.
A focused summary or enabled button keeps Space. Brackets work with Alt or Ctrl and Alt together.
The browser keeps Meta shortcuts, Ctrl without Alt, other Alt shortcuts, and `l` on recordings.

Tests: `test/viewer.test.tsx` "a recording opens at its first ingress, wherever it is, and at frame 0 without one",
"a live viewer follows the last frame as frames arrive, until the reader steps back",
"Go live and a step to the last frame both follow again",
"a host that withdraws live leaves the reader at the frame shown, and nothing plays",
"the keys step, jump, play and go live, and a focused form control keeps its keys",
"a bracket key acts with Alt, and with Ctrl and Alt; Meta, Ctrl alone, and Alt with another key do not act",
"l is left to the browser on a recording, and is the viewer's key while a host passes a feed",
"a focused text field or text area keeps its keys, Space too",
"a focused summary keeps Space, and a disabled button does not",
"a viewer takes the keys of the page only while it is mounted" and
"play steps forward on the injected timer and stops at the last frame".

## 1d Canvas and animation

Places show one dot per token up to four, then a count. Plain transitions use narrow bars and handlers use framed bars.
Reservations highlight new starts. Badges count all `frame.inFlight` entries separately from live operations.
If inspection fails, transition tooltips show “enablement unknown” and `data-enabled` reads `unknown`.
Variant labels stay visible. Selecting a node also shows its other arc labels.
The viewer rounds bends in supplied routes and draws a Bezier curve if a route has fewer than two points.

Read arcs have no arrowhead. Inhibitor arcs end in circles. Neither carries dots.
On a forward step, `reserve` animates consumption. `complete` and `external` animate production.
Recorded arc IDs select the matching edges, including grouped variant edges and parallel arcs.
An empty output list gives no output animation. Dots indicate arc activity, not multiplicity or elapsed runtime.
The canvas always shows the selected marking. Reduced motion disables the animation.

When several frames arrive together, a following viewer animates the last applicable frame.
Backward moves and jumps over multiple recorded frames do not animate.

Tests: `test/replay-edge.test.tsx` "projects and draws read and inhibitor arcs",
"draws rounded routes and Bezier fallbacks with collision-aware inscription points" and
"reserve animates only active input arcs at 0ms; complete and external animate only matching output arcs including grouped and parallel arcs".
Tests: `test/viewer.test.tsx` "a place shows one dot per token up to four and a count above that, and each node has a tooltip",
"a reservation highlights all new starts but not earlier active firings",
"an inspection error marks enablement as unknown instead of disabled",
"frames that arrive under a following reader flash the last occurrence that arrived, and a jump does not" and
"frames that arrive while the reader is behind do not replay the travel of the reader's last step".
`../../examples/classics/verify-viewer.ts` checks the built app in Chromium.
Test: `../../examples/classics/test/viewer.test.tsx`
"navigates both history boundaries and preserves duplicate and changed token values".
