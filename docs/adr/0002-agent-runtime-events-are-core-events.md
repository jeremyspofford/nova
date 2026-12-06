# ADR 0002: The agent runtime's events are core events

- Status: accepted
- Date: 2026-12-06
- Contract: `contracts/events/base-events.schema.json` (`events/base-events` 2.0.0 -> 3.0.0;
  written as 1.0.0 -> 2.0.0, see the note below)
- Note (2026-12-06): ADR 0004 (device events, PR #16) merged first and took
  `events/base-events` 2.0.0. This decision is unchanged; it lands on top of
  that as 3.0.0, and the `BaseEvent` union holds both the device and the agent
  events.

## Context

The background agent runtime (Phase 1 item 4) publishes three events beyond
`agent.spawned` and `agent.finished`: `agent.status-changed` (a run moved
between states), `agent.parked` (a run waits on a question only the owner can
answer) and `agent.handoff` (a result or a question goes back to whatever
spawned the run). They were first written as their own module,
`events/agent-events`, published as raw envelopes next to `BaseEvent`.

ADR 0001 ("Unknown event types fail closed") makes that impossible: the bus
refuses any event whose type has no schema, the core types are exactly the
`BaseEvent` union (`contracts/events/known.ts` derives them from it), and
publishers take `BaseEvent`, never a raw envelope. Registration through a
manifest's `events` is for extension types (an adapter's, service's or
package's own events), not for core's.

## Decision

The three agent events move into `base-events.schema.json` and join the
`BaseEvent` union. Their payloads are unchanged: closed, identifiers only
(run id, statuses, pause reason, machine and seat ids, the spawner's id);
the goal, progress, park question, summary and full error stay in the run
record, which is deleted with the run (ADR 0001). The `events/agent-events`
module is removed; it was never on `main`.

## What it breaks

`BaseEvent` gains three members, so code that switches exhaustively over
`BaseEvent["type"]` must handle them; `KNOWN_EVENT_TYPES` grows by three.
Hence the major bump of `events/base-events`. No adapter implements an event
type, and no released code consumes `BaseEvent` yet.

## How to move

Import `AgentStatusChangedEvent`, `AgentParkedEvent`, `AgentHandoffEvent` and
their payloads from `contracts/events/base-events` instead of
`contracts/events/agent-events`. Publish them with `EventBusPort.publish`
like any core event.
