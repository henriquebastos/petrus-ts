# 1 Display data for Petrus

`src/index.ts` exports the display contract. `projectNet` converts a Petrus net into nodes and directed arcs.
Place IDs and transition IDs have separate prefixes. Parallel arcs keep separate IDs.
`inspectMarking` gives a marking with the enabled bindings that Petrus finds in it. It does not fire a transition.
`initialFrame` gives the frame of a marking that no entry of a log made.
`viewTokens` preserves token values and multiplicity, including places with prototype names.

`Recording` contains topology and one or more display frames. A static net needs one initial frame.
`readRecording` validates the shape of untrusted data with TypeBox. It does not verify execution history.
It refuses a frame whose time or binding is not that of its kind: the initial frame has no time, an ingress and
an occurrence have one, and only an occurrence has a binding that holds values. `readLiveMessage` refuses the same.
The host must create topology from a valid net and provide JSON-compatible tokens for serialized recordings.
Guards and arc expressions remain in Petrus. They are not display strings that the viewer can execute.

`markingChange` gives the multiset difference of two markings per place: the tokens removed and the tokens added.
Tokens are equal when their `tokenKey` is equal. A token that an occurrence takes and puts back is on neither side.
`ViewNote` is one line of a host's log, with the number of frames that existed when the host wrote it.

`NetLayout` is separate data: node positions, directed point lists for arc routes, and the centre of each arc's inscription.
It contains no React objects. A host can supply saved layout data or call a layout package.

## 1a Live messages

`LiveMessage` is what a host sends to a display that follows a running net instance. A `recording` is a whole
snapshot and always replaces what the display has. `frames` continues it: `from` is the number of frames the
display must have. A `note` is one line of the host's log, numbered by `seq` from 0 in each feed. `starting`
says that the host has not opened its net instance yet. `failed` says why the host cannot give a true picture: it could not
check its replay, or a read failed. `readLiveMessage` validates the shape of an untrusted message.

`applyLive` is the pure reducer of a display. It gives the next `LiveView`, or `resync` when a message does not
follow what the view holds: the display then opens the feed again, and its first snapshot replaces the view.
`emptyLiveView` is the view before any message.
A feed sends its notes again after each snapshot. A note the view holds at its `seq` changes nothing; another
note at that `seq` comes from a new feed of the same instance, and the log goes on from there.
The host supplies `instance`. It names one net instance over restarts of its host.
A snapshot keeps the notes of its instance and those that came before any snapshot, and drops those of another.
A `starting` and a `failed` keep the recording and the notes of the view and set its `status`, which is
`following` otherwise. The view then takes no `frames`, until a `recording` replaces what it holds.

Tests: `test/live.test.ts` "a snapshot and the frames after it, in any pieces, give the recording of one snapshot",
"a starting keeps the recording and the notes and ends a failure, and the recording after it gives the view of that recording alone",
"frames before a snapshot, and frames after a failure, are a resync",
"frames from another position than the number of frames held are a resync, and frames from that number are not",
"notes sent again after a snapshot of the same instance do not repeat",
"another note at a seq that is held starts the log again from there, as after a restart of the host" and
"reads every message that applyLive accepts, after a trip through JSON".

`markingChange` gives the tokens removed and added between two markings, as multisets by `tokenKey`. It is derived:
a token that an occurrence takes and puts back is on neither side.
Test: `test/marking-change.test.ts`
"before minus removed plus added is after, and no place has an equal token on both sides".

Tests: `test/model.test.ts` "displays an empty net and treats prototype names as token keys".
`test/recording.test.ts`
"a frame whose time and binding are those of its kind is read, in a recording and in a live message" and
"a frame whose time or binding is not that of its kind is refused, in a recording and in a live message".
`../../examples/classics/test/recording.test.ts` "projection preserves parallel arcs and separates place IDs from transition IDs".
`test/marking-change.test.ts` "before minus removed plus added is after, and no place has an equal token on both sides".
