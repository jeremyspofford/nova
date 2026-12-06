# ADR 0004: Device pairing and presence events are core events

- Status: accepted
- Date: 2026-12-06
- Contract: `contracts/events/base-events.schema.json` (`events/base-events` 1.0.0 -> 2.0.0)
- Numbering: 0002 and 0003 are taken by the open agent-runtime PR (#6). Whichever
  of the two PRs merges second regenerates `base-events` and takes the next major.

## Context

Phase 1 item 1 (novad + pairing + mesh) adds the hub's device registry
(`contracts/ports/device-registry.port.ts`). The console, and later the
Topology view (#11), need to know when a machine claims a pairing code, is
paired or unpaired, comes online or goes offline, and when its health changes.

ADR 0001 makes every event type need its own schema, and the core types are
exactly the `BaseEvent` union. The device registry is core (identity and
pairing are BUILD, thin), so its events are core events, not extension types
registered from a manifest.

## Decision

Five events join the `BaseEvent` union: `device.pairing-claimed`,
`device.paired`, `device.unpaired`, `device.presence-changed`,
`device.health-changed`. Their payloads are closed and carry identifiers and
statuses only: pairing id, device id, `online`/`offline`, health statuses,
and who unpaired (`owner`/`device`). No machine name, no fingerprint, no
mesh address and never the pairing code; those are read from the registry,
which forgets them when the device is unpaired.

## What it breaks

`BaseEvent` gains five members, so code that switches exhaustively over
`BaseEvent["type"]` must handle them; `KNOWN_EVENT_TYPES` grows by five.
Hence the major bump. No adapter implements an event type, and no released
code consumes `BaseEvent` yet.

## How to move

Nothing to change for publishers. A consumer that switches exhaustively over
`BaseEvent["type"]` adds the five device cases (or a default branch).
