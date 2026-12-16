# 1 Pending operations and host actions

All interactive controls in `Viewer`, `NodeInspector`, and `NetCanvas` are optional and display-driven. This package
never imports `@petrus/runtime`, runs transitions, or parses token schemas. A host passes pure display `pending`
operations (`PendingOperation[]`), typed `actions` callbacks (`ViewerActions`), and optional render slots
(`railActions` and `nodeActions`).

## 1a Canvas badges

`NetCanvas` matches each `PendingOperation` to a place or transition by display name or graph id. Any targeted node
renders a count badge, sets `data-pending` and `data-pending-status`, and appends the count and status to its tooltip.
When multiple operations target the same node, the highest-urgency status wins (`faulted`, `paused`, `pending`,
`running`). Omitting `pending` leaves the canvas output unchanged.

Test: `test/actions.test.tsx`
"pending operations render badges and tooltips on transitions and places, picking the highest urgency status".

## 1b Rail and node controls

When `pending` is supplied, the rail adds a fourth `Pending` tab (after `Run history`, `Log`, and `Node`) showing every
pending operation across the net, and `NodeInspector` lists the operations targeting the selected node. Clicking a
card's node name selects that node. If the host later withdraws `pending`, an active `Pending` tab returns to
`Run history`.

Each card shows its prompt, clock-formatted `createdAt` and `deadlineAt` timestamps, and only the controls whose host
callback is supplied:

- `onDecide`: choice buttons plus an optional note field for non-faulted operations with `options`.
- `onResolve`: choice buttons with an optional note field, or a single `Resolve` trigger when `options` is absent, for
  `faulted` operations.
- `onAbort`: `Abort` trigger for non-faulted operations.
- `onOpenConversation`: `Open chat` trigger when `conversationId` is set.
- `onRaiseStartLimit` and `railActions`: rendered in a compact rail action bar.
- `onInject`: raw-text token injection form in `NodeInspector` for a selected place; switching places resets the draft.
- `nodeActions`: render callback receiving `{ node, frame, pending }` for custom node controls.

Focus inside any decision note, resolution note, token injection field, custom input, or `contentEditable` editor
keeps all viewer keyboard shortcuts (including Space) so typing never drives replay.

Tests: `test/actions.test.tsx`
"human decision controls submit variant and optional note from both the Pending tab and NodeInspector",
"abort, resolve, open chat, and raise start limit callbacks fire only for their matching operations",
"token injection works only on places, guards empty input, and resets when switching places",
"railActions and nodeActions render custom host slots, and Pending tab handles empty and withdrawn lists",
"standalone NodeInspector renders pending operations, actions, and custom nodeActions without Viewer",
"typing in decision note, token injection, or custom action inputs never triggers viewer keyboard shortcuts" and
"focused contentEditable elements inside action slots keep all keys, while contentEditable=false does not".
