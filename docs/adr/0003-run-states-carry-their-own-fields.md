# ADR 0003: Each run state carries exactly its own fields

- Status: accepted
- Date: 2026-12-06
- Contract: `contracts/schemas/run.schema.json` (`schemas/run` 1.0.0 -> 2.0.0)
- Note (2026-12-06): this lands together with ADR 0002, whose agent events
  reference the run's `RunId` and `RunStatus`. ADR 0004 (device events, PR #16)
  merged first and took `events/base-events` 2.0.0, so that change lands as
  `events/base-events` 3.0.0. `schemas/run` is unaffected and stays 2.0.0.

## Context

The run record as merged in PR #2 tied only two fields to the run's status:
a finish time for finished runs and a question for parked ones. Building the
background agent runtime (Phase 1 item 4) showed more states with their own
data: a paused run is paused for a reason (the owner, preemption by live
work, or daily pacing), and only a failed run has an error. A record could
also say `status: "running"` next to a summary or an error left over from an
earlier state, and a worker could carry a `parentRunId`.

Agent events carry the spawner's id and the machine and seat ids (ADR 0001:
identifiers, never text), but the run record accepted any string there, so
free text could reach an event through them.

## Decision

The status group of the run schema is a discriminated union in which each
status carries exactly its own fields:

- `queued` / `running`: no finish time, question, pause reason, summary or error.
- `paused`: requires `pauseReason` (`owner`, `preempted`, `paced`).
- `parked`: requires `parkedQuestion`.
- `succeeded` / `cancelled`: require `finishedAt`; no error.
- `failed`: requires `finishedAt` and `error`.
- Only a finished run (any of the three) may carry a `summary`.

Only a subagent has a `parentRunId` (and it must). `spawnedBy.ref`,
`machine` and `seat` are identifier-patterned. `progress` (what the worker
last reported) and `pauseReason` are new optional fields.

## What it breaks

A writer that leaves a stale field behind when a run changes state, pauses
a run without a reason, fails one without an error, or puts free text in
the spawner ref, machine or seat, is now rejected. The runtime moves state
by building a new record from the state's own fields, so nothing carries
over. No released code writes run records yet.

## How to move

Build each run state from its own fields (the generated `Run` type is the
union, so the type checker points at a stale field), and use ids for the
spawner, machine and seat.
