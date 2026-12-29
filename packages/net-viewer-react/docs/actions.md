# 1 Pending operations and host actions

`Viewer` displays the selected frame and the host's current `pending` operations separately.
By default, moving the cursor does not change the operations or disable their controls. For example, a reader can approve a
current request while viewing an earlier reservation. The host decides which callbacks to offer and must validate
requests against the current instance.

Set `embedded` when the host owns the page. The viewer leaves the document theme and shortcuts to the host.
It shows `actions`, `railActions` and `nodeActions` only while following the last frame of a live feed.

Tests: `../test/actions.test.tsx`
"an embedded viewer leaves the page theme and shortcuts to its host" and
"an embedded viewer offers actions only while following the live frame".

## 1a Canvas badges

`NetCanvas` counts the selected frame's active firings per transition in `data-in-flight`.
The optional `pending` list gives a separate count for each targeted node in `data-pending`.
For example, a completed operation can still appear in a historical frame's running count but not in the live list.

`PendingOperation.node` matches a graph ID first, then a display name. Use a graph ID such as `handler:review` when
a place and a transition share a name. A matching node shows a badge, tooltip, and `data-pending-status`.
Status defaults to `pending`. When several operations match, the most urgent status wins:
`faulted`, then `paused`, then `pending`, then `running`.

Tests: `../test/actions.test.tsx`
"an exact operation target takes precedence over another node's display name" and
"pending operations render badges and tooltips on transitions and places, picking the highest urgency status".

## 1b Operation cards

Pass `pending` to `Viewer` to add the **Pending** tab, even for an empty list. Select a card's node name to
open **Node**. `NodeInspector` lists only the operations for that node. If the host removes `pending` while
**Pending** is open, the rail shows **Run history**.

Each card shows the status, label or kind, and any prompt. The host's `clock` formats `createdAt` and `deadlineAt`.
The `actions` prop takes `ViewerActions`. Each callback enables its own control:

- `onDecide` offers the supplied choices for a non-faulted operation with nonempty `options`.
  It receives the operation ID, variant, and optional note.
- `onResolve` offers choices for a faulted operation. With no choices, **Resolve** sends only the operation ID.
- `onAbort` shows **Abort** for non-faulted operations and receives the operation ID.
  Set `abortable: false` on an individual operation to withhold this control.
- `onOpenConversation` shows **Open chat** when the operation has a `conversationId` and receives that ID.

Both choice forms trim the note, omit a blank note, and clear the field after submission.

Tests: `../test/actions.test.tsx`
"the host can withhold Abort for a single decision without hiding other aborts",
"human decision controls submit variant and optional note from both the Pending tab and NodeInspector" and
"abort, resolve, open chat, and raise start limit callbacks fire only for their matching operations".

## 1c Rail and node controls

`onRaiseStartLimit` adds **Raise start limit** above the tabs. The callback has no arguments.
The host chooses the new ceiling. Use `railActions` for additional controls.

`onInject` adds a text form to a selected place. It rejects blank input and forwards `{ place, value }` with the
original text. Submitting or switching places clears the draft. The viewer does not parse the text, write tokens,
or fire a source. For a source-specific control, use `nodeActions` and check `node.source` in the host.

`nodeActions` receives `{ node, frame, pending }` with the selected frame and the node's current operations.
You can also use it on a standalone `NodeInspector`. Inputs and editable content keep all viewer shortcuts,
including Space, while the reader types.

Tests: `../test/actions.test.tsx`
"token injection works only on places, guards empty input, and resets when switching places",
"railActions and nodeActions render custom host slots, and Pending tab handles empty and withdrawn lists",
"standalone NodeInspector renders pending operations, actions, and custom nodeActions without Viewer",
"typing in decision note, token injection, or custom action inputs never triggers viewer keyboard shortcuts" and
"focused contentEditable elements inside action slots keep all keys, while contentEditable=false does not".
