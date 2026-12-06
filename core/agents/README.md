# core/agents

The background-agent runtime (spec 13, #48): the machinery under Runs (#19),
scheduled agents (#20) and proactive behaviour (#21). Implements
`contracts/ports/agent-runtime.port.ts`; runs work through
`contracts/ports/agent-worker.port.ts`; gets isolation from
`contracts/ports/workspace-provider.port.ts`. Imports contracts only; the
composition root injects the event bus, the run validator, the workers and the
workspace provider.

It runs *workers*, not models. LLM seats arrive later as workers behind the
worker port (Track B adapters); nothing here changes when they do.

| #48 bullet | How |
|---|---|
| Spawn and forget | `spawn()` returns at once; the result arrives as an `agent.handoff` event addressed to the spawner (`onHandoff`). At least once: the run record marks the latest handoff until an `onHandoff` handler takes it; one not taken (no handler, a handler threw, the hub stopped) is handed to the next handler that subscribes for that spawner, also after a restart. A handler that throws gets it again on the same subscription with backoff (`handoffRetry`, default 5 attempts from 2 s), then it stays owed. |
| Four kinds, one machinery | subagent / worker / scheduled / idle all go through the same queue, limits and files. |
| Coordinator, nesting capped | Only a non-subagent run spawns, and only subagents (`ctx.spawnSubagent`, `ctx.awaitSubagent`). A subagent spawning is `permission-denied`. A coordinator holds no slot while any of its `awaitSubagent` calls is pending, so one waiting on several subagents at once (`Promise.all`) never keeps a slot they need, also on one shared seat and after a restart mid-fan-out. An outcome that leaves other waits pending is handed over without a slot; the last one only once the coordinator has a slot back (outcomes are resolved by the pump, never synchronously). A step it yields while slotless (after `Promise.race`, say) is applied only once none of its waits is pending and it has a slot back. `SubagentRequest.key` makes a spawn idempotent per coordinator, so a coordinator re-run from an older checkpoint after a crash gets the same subagent instead of a second one. |
| Hard limits | Max concurrent per machine, per seat, per provider (config); a queued run says why it waits as a code (`RunView.waiting`: `machine-full`, `seat-unknown`, `daily-budget`, ...); a budget envelope per run, enforced on the spend the worker reports (`budget-exceeded`). Limits apply between steps: the step that crosses one is kept (checkpoint saved, result delivered). Spend an abandoned call reports after its abort (the step in flight, plus one final `spend` step, waited for `abortDrainMs`) is always charged, and a limit it crosses stops or pauses the run. An abandoned call keeps the slot it held until it has drained (at most `abortDrainMs`; after that the machine/seat slot is free for other runs). One run never has two calls of `run()` at work: a run paused and resumed, preempted, or re-queued after a failed write starts no new call until its abandoned call has really ended (its last pull answered and `return()` done), however long that takes, so it never runs twice in its own workspace (`RunView.doing` says "waiting for its previous call to end"). A coordinator that gives its slot up in `awaitSubagent` and keeps yielding has each step applied only once no wait is pending and it has a slot again; the step's spend counts toward the run's envelope and the day's cap when it is reported. `budget.maxDurationSeconds` counts running time only (`runningMs` in the run record). A subagent's budget is reserved out of its coordinator's and its spend rolls up when it finishes (`childSpend`, replayed at open). |
| Pacing | A daily background budget (default 1000 cents = $10/day, `pacing.ts`). Past it: new runs wait (or are refused, `overCap: "refuse"`) and running runs pause (`paced`) until the next day. `beginInteractive()` is never refused. |
| Preemption | `beginInteractive({ machine | seat })` pauses background runs there (`preempted`); ending the lease, or its expiry (`interactiveLeaseMs`, default 15 minutes, pushed back by `renew()`), resumes them from their checkpoint. An unknown machine or seat is `invalid-input`. |
| Isolation | A worker with `requires.workspace` gets a lease from the `WorkspaceProvider`; with no provider configured the spawn is refused (`not-supported`); a provider that fails or throws fails the run and frees its slot. The lease stays with the run while it can still run. Once the run has finished (succeeded, failed, stopped, budget-stopped) and its last call of `run()` has really ended, the runtime calls `release()` and records `workspaceReleased` in the run record; a release that fails degrades health and is retried by the pump, one a crash cut short is done after the next open, and retention deletes a run only after its release. Per the port, `release()` never throws away changes nobody took: the provider keeps them for the owner to accept or discard. |
| Inherited authority | Tier <= spawner's, namespace within the spawner's; defaults inherited. |
| Park on owner question | The worker yields `park`; the run parks, `agent.parked` + a parked `agent.handoff` go out; `answer()` resumes it with `ctx.answers`. |
| Survives interruption | `<dataDir>/agents/runs/<id>.json`, `checkpoints/<id>.<seq>.json`, atomic writes. Spend is written once, in the run record (with `spendDay`); the day's pacing count is rebuilt from the records at open. A checkpoint step writes the new checkpoint file, then the run record naming it with the step's spend (the one commit), then deletes the old one; uncommitted checkpoint files are deleted at open, so a crash at any point neither loses nor doubles spend (`tests/agents/crash.test.ts` crashes after every write). An unreadable checkpoint parks the run (answer to start over). A run whose machine or seat is no longer configured waits (`machine-unknown` / `seat-unknown`); `open()` never throws for config drift. A write that fails is never the worker failing and never strands a run: state changes are written before anything else changes, so a failed one changes nothing (the port method returns `unavailable`, no path or system message); a step that could not be recorded abandons its call and queues the run to resume from its last committed checkpoint (every cent reported stays charged); the pump writes such records again and redoes stops, pauses and preemptions a failed write cut short. `health()` is `degraded` with the error code until every affected run is recovered and the disk takes writes again (`tests/agents/disk.test.ts`). `AgentRuntime.open()` over the same dir resumes running/preempted runs from the last checkpoint; owner pauses, pacing pauses and parked runs stay. A `rate-limited` error moves the run to another eligible seat, or parks it. |
| Events hold no words | Every event carries ids, statuses, spend and, for a failed run, the error code (ADR 0001). The goal, progress, park question, summary and full error live in the run record, which moves between states by building a new record per status (`#transition`), so no field of the old state carries over. `onHandoff` handlers read the words through `get(runId)`. |
| Visible and killable | `list()` / `GET /api/agents`: what it is doing, elapsed, spend; pause / resume / stop (cascade to subagents; over HTTP, the owner only). A worker's raw exception is recorded by its class only (`upstream-error`, `cause.summary` = the class name), never its message; a `NovaError` the worker yields or throws is kept as it is. Finished runs are deleted with their files after `retainFinishedMs` (default 30 days, at least 2). |
| Logs hold no words | The log carries run ids, statuses, seats and error codes; never the goal, notes, question, answer, summary or error message. |

Pausing, preempting, pacing, parking, migrating and stopping are one
mechanism: the runtime stops pulling steps from the worker, aborts
`ctx.signal`, and later calls `run()` again with the last checkpoint. A worker
checkpoints whatever it would hate to redo.

Tests: `tests/agents/runtime.test.ts` (one describe per bullet + concurrency),
`tests/agents/limits.test.ts` (late spend, limits between steps, coordinator
slots), `tests/agents/durability.test.ts` (handoffs at least once, spend
replay, retention, logs), `tests/agents/recovery.test.ts` (racing waits,
config drift, handoff retries, lease expiry, internal failures, unreadable
checkpoints), `tests/agents/crash.test.ts` (a crash after every write),
`tests/agents/disk.test.ts` (a read-only data directory, slot holds while
draining, handoffs taken by sequence number, steps without a slot, running
time), `tests/agents/review4.test.ts` (one call per run, also past the drain
time; no exception text in the run; slotless spend counts at once; a start's
seat written with it), `tests/agents/review5.test.ts` (Promise.all fan-out
on one slot and across a restart, workspace release, records that fit the
schema, non-JSON checkpoints, late spend after close), `tests/agents/run-files.test.ts` (directory fsync),
`tests/e2e/hub.test.ts` (API), `tests/contract/agent-runtime/` (the runtime
port, with broken runtimes it must catch), `tests/contract/agent-worker/`
(every worker), `tests/contract/workspace-provider/` (with bad providers).
