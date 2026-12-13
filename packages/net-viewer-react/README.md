# 1 React display components

`NetCanvas`, `NodeInspector`, and `Viewer` consume the display types from `../net-view-model/src/index.ts`.
The canvas needs topology, layout, a frame, and selection callbacks. The node inspector needs the selected node and frame.
`Viewer` composes them into one page: a header with a source chip, the canvas at the left, a rail at the right,
then a tape of ticks, a transport row, and a status line. Its optional toolbar slot lets the host add controls.
The page calls the marking after one entry of the runtime's log a frame, never a step or an event:
the rail reads `Frame n / last`, a card or a log line `f3`, a tick "Go to frame 3".
Test: `test/viewer.test.tsx` "the page calls an entry of the runtime's log a frame, never a step or an event".

The host supplies layout. This package has no ELK, runtime replay, or Durable dependency.
The host also supplies `timer`, the interval that play uses, so the package never reads a clock.
Every host passes `clock`, which writes the `at` of a frame or a note in the history cards, the LOG and the frame
inspector. With `undefined` a time is a logical tick, `t<at>`. A host whose clock counts milliseconds passes one
that gives a time of day, as `../../examples/markdown-chat/viewer/main.tsx` does, and keeps it the same function
between renders.
Test: `test/viewer.test.tsx`
"the history cards, the LOG and the frame inspector write a time as a logical tick, or as the host's clock says".
Mount a new viewer with a different React key when the instance, the recording, or the topology changes.
A new `layout` of the same topology needs no new mount: the nodes move to its positions.
Test: `test/viewer.test.tsx` "a new layout under the same key moves the nodes to its positions".
The example host in `../../examples/classics/viewer/app.tsx` uses the same viewer for all its nets.

## 1a The rail

The frame inspector is at the top: kind, label, time, the binding, the marking change, and the enabled bindings.
"Marking change: removed / added (derived)" is `markingChange` of the frame before and the frame at the cursor.
It lists token values as JSON per place. It is not the occurrence's own record.
A value longer than one line of the rail is folded to the start of that line; the reader opens it to see all of it.
Below are three tabs. RUN HISTORY has one card per frame; a click moves the cursor, and the cursor's card stays in view.
A card shows the kind of its frame and the same marking change as counts per place, such as `orders −1`.
The change has the title "Marking change (derived)", and the card's accessible name says so before the kind and the counts.
A frame that arrives renders its own card, and no earlier card again.
LOG lists the `notes` prop. A note belongs to the frame after which the host wrote it, `position - 1`;
it is dimmed when `position > cursor + 1`.
NODE is the inspector of the selected node: every token value of a place, or the enabled bindings of a transition.
Its "About this recording" shows the host's committed marking under the heading "Committed marking", which names its
figure: on a live run nothing is final.

Tests: `test/viewer.test.tsx`
"the frame inspector shows an occurrence's binding and its removed and added tokens as JSON per place",
"the frame inspector folds a long token value to one line that the reader can open",
"a click on a history card or a tape tick moves the cursor, and the rail keeps the cursor's card in view",
"a history card says that its marking change is derived, in a title and in its accessible name",
"the node tab names the host's committed marking without final, which a live run does not have",
"a frame that arrives renders its own history card, and no card of an earlier frame again" and
"the LOG tab dims a note written after a later frame than the cursor's, and not one written after the cursor's".

## 1b Navigation and live frames

The transport has first, back, play or pause, forward, last, and `cursor / last`. The keys are `[` and `]` to step,
`{` and `}` for the ends, Space for play, and `l` for "Go live". A focused text or choice control keeps its keys.
Space also stays with a focused summary, which it opens, and with a focused button that is not disabled.
A bracket key acts also with Alt, and with Ctrl and Alt together: AltGr or Option types it on some keyboards.
A key with Meta, with Ctrl alone, or Space or `l` with Alt, is left to the browser.
So is `l` on a recording, which no reader can follow.
The viewer listens for its keys on the document, and only while it is mounted.
Play steps forward on `timer` and stops at the last frame.

Every host passes `feed`. With `undefined`, a recording, the chip reads `RECORDED` and the cursor starts at the
first ingress, or at frame 0 without one. With `"live"` or `"offline"`, `recording.frames` may be longer on a
later render. The cursor is derived: while the reader follows,
it is the last frame. A step back stops following and the chip reads `BEHIND n`.
A step to the last frame, or "Go live", follows again. `feed="offline"` shows `OFFLINE`.
A cursor past the end is shown at the last frame.
A host that passes a feed and later `undefined` leaves the reader at the frame shown, and nothing plays.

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

## 1c Look

Load React Flow's stylesheet, then the public `@petrus/net-viewer-react/style.css` export.
The stylesheet includes document-level theme and reset rules for a full-page viewer.
The palette is Catppuccin Latte and Mocha. It follows the system preference until the reader picks a theme
with the header button, which sets `data-theme` on the document root. The fonts are Inter and JetBrains Mono
when the system has them, and system fonts otherwise. The package downloads no font.

A place is a 50-unit circle with one dot per token up to four, and the count above that.
A transition is a 20-by-50 bar: green when enabled, grey when not, with a ring in the firing colour on the last occurrence.
Arcs into an enabled transition are solid and the others are dim. A node shows a tooltip on hover.
Read arcs have no arrowhead. Inhibitor arcs end in circles. Neither carries dots.
Test: `test/replay-edge.test.tsx` "projects and draws read and inhibitor arcs".
The canvas opens at the zoom that fits the net, at most 1.2, with names of 13 units.
`../../examples/classics/verify-viewer.ts` fails when a place is under 36 px or a name under 10 px at that zoom.

A forward step animates: dots travel the input arcs, then the output arcs, and the bar flashes.
Frames that arrive under a following reader animate the last occurrence among them. Backward moves and jumps do not animate,
and frames that arrive while the reader is behind do not play the last animation again.
The dots indicate arc flow, not token multiplicity or elapsed runtime. Reduced-motion preference disables them.
The displayed marking is the selected frame, not a temporary animation state.

Tests: `test/viewer.test.tsx` "a place shows one dot per token up to four and a count above that, and each node has a tooltip",
"the theme toggle moves from the system theme to Mocha, to Latte and back, and a new viewer keeps the choice",
"frames that arrive under a following reader flash the last occurrence that arrived, and a jump does not" and
"frames that arrive while the reader is behind do not replay the travel of the reader's last step".

## 1d Limits

The viewer cannot fire transitions, edit topology, save layout, or import files.
`../../examples/classics/verify-viewer.ts` checks the built app in Chromium.
Test: `../../examples/classics/test/viewer.test.tsx`
"navigates both history boundaries and preserves duplicate and changed token values".
