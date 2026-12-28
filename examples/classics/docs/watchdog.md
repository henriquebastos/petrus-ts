# A watchdog for two jobs

`nets/watchdog.pnet` defines the net for the proofs, the play and the runtime. Job `a` is due at tick 1
and job `b` at tick 2. The clock stops at 2.

The scheduler reserves a job for `answer` until the coordinator commits the `received` result. A read arc would leave the
job available for expiry during the call. Completion returns the job to `running` and puts its id on `answered`.
The `close` transition takes the job and its answer together.

- The read arc `(clock) -t->? [expire]` binds `t` without taking the clock token. A job can expire when
  `t >= j.deadline`. The same step can start the next tick.
- The inhibitor arc ``(answered) -`j.id`->0 [expire]`` blocks expiry for that job alone.
  The same test on `answer` prevents a second answer while the first waits for `close`.

## Proofs and play

The state space proves that the net is bounded, every transition can occur and the net stops only in a final state.
Two sums hold at reservation and completion. Parentheses count tokens and brackets count active firings.

- `(running) + [answer] + [close] + [expire] + (closed) + (expired) = 2`
- `(clock) + [tick] = 1`

In `nets/watchdog.play`, `expire` reads tick 1 for job `a` and completes after the clock advances to 2.
The worker still holds job `b` at its deadline. After the answer arrives, `close` can start but `expire` cannot.
Tests: `test/net-text.test.ts` "proves and plays the watchdog net" and
"without the answer inhibitor, the watchdog can accumulate answers forever".

## Runtime

In `src/watchdog.ts`, the policy `answerOnly` selects which jobs get an answer. The `tick` worker sleeps until
its reservation time plus `tickMs`. The policy offers `tick` before `expire`, but the scheduler records the reader
first. Only `tick` takes the clock token. The completion of `expire` keeps the clock value and the absent job id
from the reservation. It does not repeat either test.

The runtime tests check each job id and the clock at every commit, including after a restart.
Tests: `test/watchdog.test.ts` "an expiry and the tick that takes its clock start in one commit, the expiry first" and
"expires only jobs with no answer and ends each job once, under any order of work and a crash at any commit".
