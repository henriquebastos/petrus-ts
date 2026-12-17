# 1 Runtime log replay

`replay` accepts the executable net (`runtime.net`) and the full runtime log, starting before its first ingress.
Plain transitions replay via `fire`; handler transitions replay via `reserveHandler` and `completeHandler`, tracking
in-flight activations by operation id (`<handler>/<logIndex>`).

Replay starts with an empty marking and empty in-flight list, adds each ingress, fires each occurrence, reserves each
handler, and completes each operation with its declared variant and value. Each frame contains the resulting marking,
in-flight activations, and enabled bindings from Petrus. An unknown transition/handler, mismatched operation id, or
invalid step throws. The host compares the final frame with the committed marking.

Frames are occurrence positions, not committed snapshots. The log does not preserve concurrent step boundaries.
This adapter does not execute handlers or create Durable tasks. The runtime import contains types only.

Tests: `../../examples/classics/test/recording.test.ts`
"replay preserves duplicate token values and equal-count replacements" and
"replay rejects an unknown transition or a firing without its required tokens".

## 1a Following a running instance

`replayEntry` applies one log entry to the marking before it and gives the next marking and its frame.
`replay` is its fold. Test: `test/follow.test.ts`
"replay is the fold of replayEntry over the log, after the frame of the empty instance".

`followLog` turns the growing log of a running net instance into live messages for displays.
The host gives the executable net, an `instance` name, a `read` of the committed state, and a `subscribe` that
wakes the follower after each commit. A wake only marks the log as changed, so a host may call it inside its
commit. The read runs later, one at a time. Wakes during a read give one more read.
A read replays only the entries after the checked ones and emits one `frames` message. An unchanged log emits nothing.
`snapshot` is what a display gets first.

The follower emits no frame that it could not check. After each read it compares the replayed marking with the
committed one, as multisets per place. A difference, a replay that throws, or a read that rejects emits `failed`
once and calls `report`. A difference appears when the net's code changed between two starts of its host.
The follower keeps nothing of such a read: the next read replays again from the last one that agreed, and
emits a whole `recording` when it agrees. The follower never throws into the host.
After `stop`, a read that still runs emits nothing and reports nothing, also when it rejects.
It uses no timer and no clock. It keeps every frame in memory, with no bound, and each read costs what the
host's `read` costs. One read may add any number of entries, as the first read of a long log does.

Tests: `test/follow.test.ts`
"a wake reads nothing itself: the read runs after it has returned, one at a time, and wakes during a read give one more read",
"a read whose log is as long as the one already seen emits nothing, and a longer log emits only its new frames",
"a replayed marking that differs from the committed one emits failed once, reports it, and emits no frames; the next read that agrees emits a whole recording",
"after a read that disagrees, a later read that agrees emits a whole recording whose frames are the replay of the log as it then is",
"a throw of the host's emit or report does not end the following",
"stop ends the subscription, and a read that runs then emits nothing",
"a read that rejects after stop emits no failure and reports nothing"
and "one read of a log of 130,000 entries emits a frame for each, and no failure".
`../../examples/classics/test/follow.test.ts`
"a display that connects at any commit of a real run ends with the replay of the committed log and the committed marking"
runs it on a real Harness.
