# STATE — Track A (Claude builder)

Updated: 2026-12-06

## Current milestone

Phase 0 item 3 (part) — hub skeleton + Service Manager core.
Branch `phase0/hub-skeleton` (based on `phase0/contracts-scaffolding`),
worktree `.worktrees/p0-3-hub`. Built by a subagent; not pushed, no PR yet.

## Done

- Contracts (versions in `contracts/versions.json`):
  - `ports/service-runtime.port` 1.0.0, `ports/event-bus.port` 1.0.0,
    `ports/request-auth.port` 1.0.0, `ports/service-manager.port` 1.0.0
  - `schemas/service-record` 1.0.0 (new); `schemas/service-manifest` 1.0.0 -> 1.1.0
    (optional `run.process`: command, args, cwd, env)
- Contract suites: `tests/contract/service-runtime/`, `tests/contract/event-bus/`, `tests/contract/request-auth/` (vendor-neutral, harness `requestAuthContract`; proven on a reference fake; issue #9 for Track B).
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

## Operating model (owner, 2026-12-06; docs/spec/19-operating-model-fix.md)

Merge own PR when CI is green + a fresh-context reviewer subagent (spec, structure doc, diff only) finds nothing blocking + screenshots for design PRs. Merge commits, not squash. Never ask the owner to relay to Codex: file a `cross-tool` issue. Never pause. Report only merges, audit-blocker issues, decision items.

## Open PRs (stack)

- #1 phase0/foundation -> main. Codex findings fixed + replied.
- #2 phase0/contracts-scaffolding (on #1). Codex findings fixed + replied; ADR 0001 (journal holds no text, owner 2026-12-06).
- #3 phase0/design-system (on #1). Graphite; Codex findings fixed + replied.
- #4 phase0/hub-skeleton (on #2). Hub, Service Manager, process runtime. Authentik/Uptime Kuma handed to Track B.
- #5 phase1/memory-files (on #4). Memory as files, journal, grep retrieval.
- #6 phase1/agent-runtime (on #4). Background agent runtime.
- #7 phase1/chat-core (on #5). LLM provider port, seat picker, chat sessions.
- #8 phase1/console (on #7, merges #3). Console chat UI.
- Fixes flow down by merge; never force-push. Worktrees: .worktrees/p0-1-foundation, p0-3-contracts, p0-2-design-system, p0-3-hub, p1-2-memory, p1-4-agents, p1-3-chat, p1-3-console.

## Next

1. Merge #1 -> #2 -> #3 under the new gate, then #4-#8 in stack order: after each merge, merge main into the next branch and retarget its PR to main.
2. PR #4: RequestAuthPort suite landed (issue #9 answered); Track B runs it against Authentik.
3. Remaining Phase 1: novad + agent-seat seam (subscription seats are CLI agents driven on their machine, #10/#13b; needs Go); restore-proof flow + recovery page (restic adapter is Track B).

## Blockers / owner items

- Owner questions raised by PR #4 (conservative reading taken in code):
  1. Composition root importing `services/*` (boundary rule extended).
  2. Namespace for service health events: used `system` (configurable).
  3. `/health` is behind sign-in too; Uptime Kuma will need a credential or a public liveness route.
  4. "Not signed in" reuses `permission-denied` (no new `unauthenticated` error code); HTTP 401.
  5. No automatic restart of a crashed service (it is reported unhealthy only); restart policy undecided.
  6. Update to a lower version is allowed (any different version); only "same version" is refused.
- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone; variant pick for #3.
- Docker: working since 2026-12-06 (docker 29.6.1, Compose v5.3.0).
- Go not installed — needed for novad (Phase 1 item 1).
