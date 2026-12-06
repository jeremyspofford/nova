# STATE — Track A (Claude builder)

Updated: 2026-12-05

## Current milestone

Phase 1 item 2 (part) — memory as files + journal + retrieval (grep; vector comes
with the embedding seam; Syncthing sync later). Branch `phase1/memory-files`
(stacked on `phase0/hub-skeleton`), worktree `.worktrees/p1-2-memory`. Built by a
subagent; committed, not pushed, no PR.

### Done in this milestone

- Contracts: `ports/memory.port` 1.0.0, `ports/memory-index.port` 1.0.0 (+ snapshots).
- Suites: `tests/contract/memory/`, `tests/contract/memory-index/` (rebuild equivalence,
  delete propagation, namespace isolation).
- `core/memory/`: file store (Markdown + own frontmatter parser, atomic writes,
  content-hash change detection, real deletion with tombstones, restored-file hiding),
  append-only journal, grep index. `core/context/retrieve.ts`.
- `packages/shared/src/memory-validator.ts` (Ajv) injected by the composition root.
- Hub: `/api/memory` routes, `memory` config (root, device), memory in `/health`.
- Live demo done (write, search, hand edit, delete, journal).

### Owner questions from this milestone (conservative reading in code)

1. Journal vs real deletion: RULED 2026-12-06 ("Journal holds no text"), ADR 0001.
   Journal lines carry `kind` + `ref`, never content; content lives in its own
   deletable file. Schema changed on `phase0/contracts-scaffolding`, merged up.
2. Journal shards are device/agent/project/date, not namespace; one file mixes
   namespaces (each line carries its namespace). Readers must filter.
3. A `.md` file outside `<namespace>/<yyyy>/<mm>/<id>.md` (e.g. an Obsidian note) is
   reported and not served.
4. A file removed by hand = deletion everywhere, attributed to
   `{kind: owner, id: file-removed-on-disk}`.
5. A malformed hand edit drops the record from indexes until fixed (privacy over recall).
6. A restored file of a deleted record stays hidden + reported, never deleted by Nova.
7. Principal kind "user" cannot write/delete memory (Actor has no "user" kind).
8. An update replaces provenance with the latest writer's; history is in the journal.
9. Namespace denial on /api/memory returns 401 (existing permission-denied mapping); 403 may be better.

## Done (Phase 0)

- Contracts (versions in `contracts/versions.json`):
  - `ports/service-runtime.port` 1.0.0, `ports/event-bus.port` 1.0.0,
    `ports/request-auth.port` 1.0.0, `ports/service-manager.port` 1.0.0
  - `schemas/service-record` 1.0.0 (new); `schemas/service-manifest` 1.0.0 -> 1.1.0
    (optional `run.process`: command, args, cwd, env)
- Contract suites: `tests/contract/service-runtime/`, `tests/contract/event-bus/`.
- `adapters/runtime-process/`: child-process runtime, manifest.yaml, README; passes its suite.
- `core/hub/event-bus.ts`: in-process bus; passes its suite.
- `services/service-manager/`: registry on plain JSON files, install / update
  (stage -> health gate -> promote, else auto rollback) / one-click rollback,
  restart recovery, designed health polling, `service.health-changed` events.
- `core/hub/`: node:http API (`/health`, `/api/services...`, SSE `/api/events`),
  default-deny auth seam with `--dev-auth` (loopback only, no proxies),
  composition root from a JSON config; `npm run hub`.
- Boundary rule: composition root may import `services/*` (to wire the
  in-process Service Manager). Flagged to the owner (see below).
- `npm run ci` green; live demo done (install -> green -> kill -9 -> red + event;
  default deny; restart restores from disk; SIGINT stops all children).

## Open PRs (all waiting on Codex cross-review)

- #1 phase0/foundation -> main: workspace + CI checks. CI green on GitHub.
- #2 phase0/contracts-scaffolding (stacked on #1): schemas, errors, events, manifest validator. Worktree .worktrees/p0-3-contracts.
- #3 phase0/design-system (stacked on #1): tokens, components, 3 variants (Graphite, Linen, Deep Field). Owner picks a variant before merge. Worktree .worktrees/p0-2-design-system.

## Next

1. Cross-review of PR #4 (Codex); fixes from PRs #1/#2 reviews are merged in.
2. Phase 0 item 3 remainder: Authentik SSO behind `RequestAuthPort` (needs Docker).
3. Uptime Kuma (#37) feeding the Service Manager (needs Docker).

## Blockers / owner items

- Docker not available in this WSL distro: blocks Authentik (#27) and Uptime Kuma (#37).
- Owner questions raised by this milestone (conservative reading taken in code):
  1. Composition root importing `services/*` (boundary rule extended).
  2. Namespace for service health events: used `system` (configurable).
  3. `/health` is behind sign-in too; Uptime Kuma will need a credential or a public liveness route.
  4. "Not signed in" reuses `permission-denied` (no new `unauthenticated` error code); HTTP 401.
  5. No automatic restart of a crashed service (it is reported unhealthy only); restart policy undecided.
  6. Update to a lower version is allowed (any different version); only "same version" is refused.
- `main` has no contracts yet; this branch stacks on `phase0/contracts-scaffolding`.
- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone.
- Go not installed — needed for novad (Phase 1 item 1).
