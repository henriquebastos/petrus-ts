# 1 Recorded net viewer

The host shows producer-consumer, dining-philosopher, and PR-review recordings through the same viewer packages.
It supports pan, zoom, node selection, token inspection, and history navigation. It cannot change or fire the net.
The viewer follows the system color preference, including changes while the page is open, until the reader picks a theme.
`../../../packages/net-viewer-react/README.md` describes the rail, the keys, and the live mode, which this host does not use.

From the repository root:

```sh
pnpm --filter @petrus/example-classics build
pnpm --filter @petrus/example-classics serve --port 5300 --strictPort
```

The build runs `../src/main.ts` before bundling the browser app. `../src/record-run.ts` runs the classical nets
on Pi Durable. A local workshop returns `item n` for `order n`. No external service or language model runs.
Rebuild after changing the net. The recordings include a SHA-256 digest of local package and example sources.

`../../pr-review/src/demo-storage.ts` opens temporary SQLite storage. It reads the net document's revisions in
pages of 100 and exports one recording for the graph version of the run. The export rejects unfinished firings
or a final frame that differs from the committed marking.
The [PR review demo](../../pr-review/README.md) adds three scripted recordings of revision selection races.

Test: `../test/recording.test.ts` "records real handler runs with conserved slots and the committed final tokens".

## 1a Inspection preserves coloured tokens

The producer-consumer graph has four places, two transitions and six arcs. It is the graph that ran.
While `produce` holds a slot, the slot belongs to an active firing, not another place.
Select a node on the canvas or in the NODE tab. Place inspection shows every token value, including duplicates.
Transition inspection shows the bindings enabled at that revision. Several can compete for the same tokens.

`../../../packages/net-view-model/src/model.ts` defines the display contract. pi-schema validates downloaded recordings before the app displays them.
Node IDs distinguish places from transitions. Arc IDs preserve parallel arcs.
Guards and arc expressions remain functions in the net. The viewer does not parse or execute their descriptions.

Tests: `../test/recording.test.ts` "replay preserves duplicate token values and equal-count replacements" and
"projection preserves parallel arcs and separates place IDs from transition IDs".
Test: `../test/viewer.test.tsx` "navigates both history boundaries and preserves duplicate and changed token values".

## 1b Replay is not live execution

Each position shows one committed net revision, not one task update or one firing. A reservation can start
several firings together. Each internal firing completes in its own revision. The clock records logical ticks,
not elapsed milliseconds.

`../../../packages/runtime-replay/src/replay.ts` builds each frame from one snapshot. A completion retains its
original binding and consumed tokens as well as its result and outputs. You can inspect it without reading the
reservation. Forward animation moves inputs at the start and outputs at completion. Playback never runs the
selection policy, guards or expressions.
Tests: `../test/recording.test.ts` "a cold completion carries the consumed tokens without an earlier frame" and
"records plain transitions and handlers as separate reservation and completion revisions".

The classical recordings open on the initial marking. PR recordings open on the first external event.
The final producer-consumer frame contains three used items and two free slots.
ELK supplies automatic node placement and arc routes through the separate layout package.
The package accepts other valid Petrus nets. The example selector offers two classical recordings and three PR-review recordings.
File import and editing are not supported yet. Forward animation illustrates arc flow, not runtime duration.

## 1c Repeat the browser proof

With `agent-browser` installed, pass the running viewer URL:

The orb supplies this executable. `knip.json` permits that external binary only for the classical example.

```sh
pnpm --filter @petrus/example-classics verify:viewer http://localhost:5300
```

`../verify-viewer.ts` uses the tape ticks and the NODE tab at every position across five recordings. It checks node counts, arcs, enabled
transitions, inspected token values, final items, and reload against the served recording.
For each recording it also checks that places and names are large enough to read at the zoom that fits the net.
The recording tests exercise real Durable tasks. The UI tests use jsdom without layout.
Browser inspection is still required for layout and pointer behavior.

Test: `../test/viewer.test.tsx` "loads a validated recording after a failed request and an explicit retry".
Test: `../test/viewer.test.tsx` "rejects an invalid recording rather than showing an empty net".
