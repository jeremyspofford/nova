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
| Spawn and forget | `spawn()` returns at once; the result arrives as an `agent.handoff` event addressed to the spawner (`onHandoff`). |
| Four kinds, one machinery | subagent / worker / scheduled / idle all go through the same queue, limits and files. |
| Coordinator, nesting capped | Only a non-subagent run spawns, and only subagents (`ctx.spawnSubagent`, `ctx.awaitSubagent`). A subagent spawning is `permission-denied`. A coordinator waiting on subagents frees its slot. |
| Hard limits | Max concurrent per machine, per seat, per provider (config); a budget envelope per run, enforced on the spend the worker reports (`budget-exceeded`). A subagent's budget is reserved out of its coordinator's and its spend rolls up when it finishes. |
| Pacing | A daily background budget (default 1000 cents = $10/day, `pacing.ts`). Past it: new runs wait (or are refused, `overCap: "refuse"`) and running runs pause (`paced`) until the next day. `beginInteractive()` is never refused. |
| Preemption | `beginInteractive({ machine | seat })` pauses background runs there (`preempted`); ending the lease resumes them from their checkpoint. |
| Isolation | A worker with `requires.workspace` gets a lease from the `WorkspaceProvider`; with no provider configured the spawn is refused (`not-supported`). The lease stays with the run; releasing it is the Runs engine's job (accept/reject), not this runtime's. |
| Inherited authority | Tier <= spawner's, namespace within the spawner's; defaults inherited. |
| Park on owner question | The worker yields `park`; the run parks, `agent.parked` + a parked `agent.handoff` go out; `answer()` resumes it with `ctx.answers`. |
| Survives interruption | `<dataDir>/agents/runs/<id>.json`, `checkpoints/<id>.json`, `pacing.json`, atomic writes. `AgentRuntime.open()` over the same dir resumes running/preempted runs from the last checkpoint; owner pauses, pacing pauses and parked runs stay. A `rate-limited` error moves the run to another eligible seat, or parks it. |
| Events hold no words | Every event carries ids, statuses, spend and, for a failed run, the error code (ADR 0001). The goal, progress, park question, summary and full error live in the run record, which moves between states by building a new record per status (`#transition`), so no field of the old state carries over. `onHandoff` handlers read the words through `get(runId)`. |
| Visible and killable | `list()` / `GET /api/agents`: what it is doing, elapsed, spend; pause / resume / stop (cascade to subagents). |

Pausing, preempting, pacing, parking, migrating and stopping are one
mechanism: the runtime stops pulling steps from the worker, aborts
`ctx.signal`, and later calls `run()` again with the last checkpoint. A worker
checkpoints whatever it would hate to redo.

Tests: `tests/agents/runtime.test.ts` (one describe per bullet + concurrency),
`tests/e2e/hub.test.ts` (API), `tests/contract/workspace-provider/`.
