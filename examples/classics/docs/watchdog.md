# A watchdog for two jobs

In `nets/watchdog.pnet`, job `a` is due at tick 1 and job `b` at tick 2. The clock stops at 2.
An answer puts the job's id on `answered`. The `close` transition takes the job and its answer together.

- The read arc `(clock) -t->? [expire]` binds `t` without taking the clock token. A job can expire when
  `t >= j.deadline`. The same step can advance the clock.
- The inhibitor arc ``(answered) -`j.id`->0 [expire]`` blocks expiry for that job alone.
  The same test on `answer` prevents a second answer while the first waits for `close`.

In `nets/watchdog.play`, job `a` expires at tick 1. Job `b` gets an answer and closes before tick 2.
The state space proves that the net is bounded, every transition can occur and the net stops only in a final marking.
Each transition keeps `running + closed + expired = 2`. Test: `test/net-text.test.ts` "proves and plays the watchdog net".

## The runtime

In `src/watchdog.ts`, the selection policy `answerOnly` lets the caller choose which jobs get an answer.
The `answer` handler takes the job at the start of the call. It returns the job together with its answer.
Even if the deadline passes during the call, `expire` cannot take the job. A read arc would test the job
only at the start and would leave it available for expiry.

The `tick` handler takes the clock token and sleeps until its start time plus `tickMs`.
When the sleep ends, the handler advances the clock by one. The policy offers `tick` before `expire`,
but the runtime logs the reader first so that replay can still read the clock.
Test: `test/watchdog.test.ts` "an expiry and the tick that takes its clock start in one commit, the expiry first".

At each commit, each job is on `running`, in one busy binding, on `closed` or on `expired`.
Only jobs without answers expire. Test: `test/watchdog.test.ts`
"expires only jobs with no answer and ends each job once, under any order of work and a crash at any commit".
