# Scale runs and count budgets

`pnpm scale` (`scripts/scale.ts`) times two nets on Pi Durable memory storage with immediate service replies.
At size N, each of N philosophers eats once, or the shop handles N orders. The shop declines every third payment,
starting with the first. Use N of at least 2: one philosopher would need the same fork twice.

`SIZES` sets the sizes (default `100,300,1000`). `WHICH` selects `philosophers`, `orders` or `both` (default).
Each line reports elapsed milliseconds, storage commits, milliseconds per commit, largest and mean write in bytes,
internal starts and final snapshot bytes. The snapshot size excludes earlier revisions and Durable task records.
`pnpm verify` checks counts, not timings.

## Starts and tasks

`test/scale.ts` initializes all cases in one marking. Initialization spends no start credit.
The scheduler can reserve several bindings together. Each reserved binding spends one credit and gets its own
coordinator and worker. Each completion commits separately.

- N meals spend N starts of `eat`. N orders spend 4N starts: `Split`, `CheckStock`, `Charge`, and either
  `Ship` or `Undo` per order. The choice of outcome does not change the count.
  Tests: `test/scale.test.ts` "N meals spend N starts and N orders spend 4N starts" and
  "the start counts hold for generated sizes from 2 to 30".
- The total task count is twice the number of starts plus the number of scheduler tasks.
  Test: `test/scale.test.ts` "each start creates one coordinator and one worker in addition to scheduling tasks".

## Storage budgets

`test/scale.test.ts` compares N = 20 with N = 40 for both nets. Durable can batch writes, so the tests allow
some variation in the size and number of commits. These checks do not bound total disk usage or latency.

- Test: `test/scale.test.ts` "storage commits grow at most linearly: commits(2N) <= 2 commits(N) + 10, for both nets".
- Test: `test/scale.test.ts` "the largest storage write grows at most linearly: largest(2N) <= 2 largest(N) + 1,000 bytes, for both nets".

## Work per commit

`test/scale.ts` wraps transition guards with counters. `test/token-key-counter.ts` counts calls to `tokenKey`
through V8's precise coverage API. The tokens are primitive strings, so getters would change their values or
miss them. No package function is replaced.

The observer resets the counters at each commit publication. The tests exclude the first net change, which
initializes all cases. They include publications without a net change. Snapshot capture runs separately to keep
observer work out of these measurements.

- Guard calls: maximum(2N) <= maximum(N) + 4. Test: `test/scale.test.ts`
  "guard calls per commit after the first stay constant from N to 2N: %s".
- Token-key calls: maximum(2N) <= maximum(N) + 16. Test: `test/scale.test.ts`
  "token-key calls per commit after the first stay constant from N to 2N: %s".
- Tests: `test/scale.test.ts` "the per-commit counters observe guards and token keys for both nets" and
  "the token-key counter counts calls once and resets after each measurement".

## Snapshot checks

Run `pnpm scale:state` (`scripts/check-scale-state.ts`) from the repository root. At N = 100 and N = 300,
the observer checks that `state()` matches each published net revision. The script builds each frame from
that snapshot alone and compares its marking and active firing ids with the snapshot. It also checks the final
marking and reports net commits, task counts, storage commits and elapsed time.
Test: `test/scale.test.ts` "captured states replay on the boundary net without a historical hash comparison: %s".

`test/scale-state-baseline.json` holds the hashes from revision `88e246b25fdde1f485eca0178085af980b36558d`.
Those synchronous runs had different commit boundaries. The script neither compares nor replaces the old hashes
and rejects `--record`.
