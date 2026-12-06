# STATE — Track A (Claude builder)

Updated: 2026-12-06

## Current milestone

Phase 1 item 3, part B — the console (chat UI). Branch `phase1/console`
(PR #8, stacked on `phase1/chat-core` #7; `origin/main` with the merged design
system #3 merged in), worktree `.worktrees/p1-3-console`.

### Done in this milestone

- 2026-12-06, adapted to the hub review fixes (#4) and the merged design system:
  sign-in screen (the owner pastes the dev token the hub printed; checked with
  the hub, kept in sessionStorage for this tab; a 401 later returns to it with
  why); every request sends `Authorization: Bearer` and JSON content type;
  Composer's `SendResult` (the console never queues: `{ notSent }` with the
  reason, text kept) and per-session `draftKey`; vite proxy rewrites Host and
  `hub.dev.json` allows the console's dev origins; `Field type="password"` added
  to the design system. Screenshots and gates re-taken on a real dev hub.

- Merge of `phase0/design-system`: lockfile regenerated; the root `tsconfig.json`
  excludes `packages/design-system/**` (it typechecks itself with jsx + DOM via
  its own `typecheck` script, which the root script runs with `--workspaces`).
- `apps/console/` (`@nova/console`): Vite + React, Graphite following the system
  setting. Sessions grouped machine → agent → project with live seat status
  (10 s refresh), chat with SSE reply stream, seat page ("why this seat", one
  tap, a page), start a session (picker's seat + reason shown first), delete a
  message (asks in place). Designed states: loading, empty, hub offline (cold
  and with a last known list), signed out (401), no seat connected (the hub's
  error as a notice; the owner's message stays, marked "Saved · nothing answered").
  Dev proxy to the local hub; run with `npm run hub -- --dev-auth` +
  `npm run dev -w @nova/console`.
- Design system additions (with tests in `src/test/additions.test.ts`): `Field`,
  `Form`, `Facts`; `Message.onDelete` (in-place confirmation); `MessageList` stays
  at the bottom while the reader is there; `SessionRowData.statusLabel`.
- Screenshots of the real app on a real dev hub: `apps/console/screenshots/`
  (phone 390x844 + desktop 1440x900, light + dark). Gates: `screenshots/perf.md`
  (all pass; caveats there).

### Next

- Owner review of the console screenshots; independent UX review (fresh context).
- Streaming text measured live once a provider adapter exists (none yet).

### Owner questions from this milestone (conservative reading in code)

1. No API lists the namespaces the caller may use, so "Start a session" takes a
   typed namespace (pre-filled from the newest session) and the hub refuses ones
   outside scope. A `GET /api/me` (namespaces) would make it a choice.
2. Machines are shown by their seat ids' machine names (`beelink`, `dell`): there
   is no machine registry or presence (novad) yet. Machine status words are
   derived from seats ("1 seat connected" / "No seat connected"), not presence.
3. Sessions have no title; a row shows seat label, project and namespace.
4. A reply failure is not stored by the hub (only a content-free journal line),
   so after a reload the "no seat" notice is gone and the owner's message shows
   without "nothing answered". Persisting that fact would need a hub change.
5. Only one destination (Chat) exists, so the phone tab bar has one tab. Other
   destinations arrive with their screens.
6. No seat override in "Start a session" (the brief: the seat comes from the
   picker with its reason). The API supports `seat=`; adding a choice is small.
7. Wire shapes (session, seat, pick, events) are restated in
   `apps/console/src/wire.ts` because they are TS types in core, not contract
   schemas (part A, owner question 7 below). They should become schemas.
8. Sending while the hub is offline does not queue on the device (the gallery's
   copy suggested queueing); the console says "Not sent" and keeps the draft.

## Previous milestone (part A)

Phase 1 item 3, part A — chat core + seat picker (no UI; the console is a later
step). Branch `phase1/chat-core` (PR #7, stacked on `phase1/memory-files` / PR #5),
worktree `.worktrees/p1-3-chat`.

### Done in this milestone

- Contract: `ports/llm-provider.port` 1.0.0 (models, complete, stream as an async
  iterable of text deltas ending in exactly one done|error event, usage per call
  with cost in cents when the gateway reports it; taxonomy errors only:
  rate-limited with retryAfterMs, budget-exceeded from the gateway).
- Suite: `tests/contract/llm-provider/` (scripted OpenAI/LiteLLM-shaped upstream
  inside the test; a test-only reference client proves it passable). First real
  adapter `adapters/llm-litellm/` is Track B's.
- `core/seats/`: seat model, registry (availability, usage limits that lift by
  themselves, local-only namespaces inherited downward), picker with plain-words
  reasons, override refusal, budget/pacing rules, config parser.
- `core/chat/`: sessions fixed to machine/seat/project/namespace, one Markdown file
  per message, content-free journal lines (`message.appended` with ref,
  `message.deleted` by id, `message.reply-failed`), real deletion; ChatService
  (honest "no model seat is connected yet", local-only re-checked at post time,
  rate limit marks the seat usage-limited, no auto-migration).
- `core/context/assemble.ts`: SOUL + recent window + memory slices in a token
  budget, with a report of what was included/left out and why.
- Hub: `/api/seats`, `/api/sessions...` (SSE replies), config `chat`, `seats`,
  `namespaces`; composition root wires NO provider (none exists yet).
- Live demo done (session, honest no-seat error, seat reasons, delete + grep).

### Owner questions from this milestone (conservative reading in code)

1. Session fixed to its seat vs "on a usage-limit hit, work migrates": chat does
   NOT auto-move a session; it reports the limit and names the seat that could take
   over (start a new session). Migration left to Runs/background work.
2. How does chat reach a *subscription* seat (Claude Code CLI on a machine)? It is
   an agent, not an LLM API; LLMProviderPort covers API/local models via the
   gateway. Needs an agent-seat seam (novad?) — not built.
3. Which override rules are "hard": built as local-only, usage-limited/offline,
   budget used up, wrong machine. A seat not set up for the task kind is honoured
   with a note.
4. Budget caps apply only to metered (API) seats; subscription and local seats
   never count. Budget state is unknown until the gateway is connected (not checked).
5. A reply that fails part-way is not stored (the owner saw partial text).
6. Retrieval for a session is limited to the session's own namespace (and below).
7. Seat and session shapes are TS types in core, not JSON Schemas; they cross to the
   console over HTTP. Make them schemas when the console/novad need them.
8. Session deletion is not built (only message deletion).

## Previous milestone

Phase 1 item 2 (part) — memory as files + journal + retrieval (grep; vector comes
with the embedding seam; Syncthing sync later). Branch `phase1/memory-files`
(PR #5, stacked on `phase0/hub-skeleton` / PR #4), worktree `.worktrees/p1-2-memory`.

## Merged to main

- #1 phase0/foundation — merge commit c3af8ac.
- #2 phase0/contracts-scaffolding — merge commit ed5d79e. Includes ADR 0001
  "Unknown event types fail closed" (`contracts/events/known.ts`), closed
  per-code error details, content-free event payloads.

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
- Contract suites: `tests/contract/service-runtime/`, `tests/contract/event-bus/`, `tests/contract/request-auth/` (vendor-neutral, harness `requestAuthContract`; proven on a reference fake; issue #9 for Track B).
- `adapters/runtime-process/`: child-process runtime, manifest.yaml, README; passes its suite.
- `core/hub/event-bus.ts`: in-process bus; passes its suite. Fails closed
  (ADR 0001): `packages/shared/src/event-validator.ts` looks each event's
  schema up with `eventSchemaRef()` and refuses a type with none (never the
  envelope alone); `createEventValidator().register(type, schema)` adds an
  extension type by `$id`, refusing core/duplicate types and open payloads.
  The port's `publish()` takes `BaseEvent` only (no raw `EventEnvelope`).
- `service.health-changed` payload: `{serviceId, previous, current: HealthStatus,
  missingCapabilities?}` (no health message in events).
- `services/service-manager/`: registry on plain JSON files, install / update
  (stage -> health gate -> promote, else auto rollback) / one-click rollback,
  restart recovery, designed health polling, `service.health-changed` events.
- `core/hub/`: node:http API (`/health`, `/api/services...`, SSE `/api/events`),
  default-deny auth seam with `--dev-auth` (random bearer token per start,
  `<dataDir>/dev-auth-token` 0600, loopback only, no proxies), browser guards
  (Host / Origin / Sec-Fetch-Site / JSON content type), env values redacted,
  composition root from a JSON config; `npm run hub`.
- Boundary rule: composition root may import `services/*` (to wire the
  in-process Service Manager). Flagged to the owner (see below).
- `npm run ci` green; live demo done (install -> green -> kill -9 -> red + event;
  default deny; restart restores from disk; SIGINT stops all children).

## Operating model (owner, 2026-12-06; docs/spec/19-operating-model-fix.md)

Merge own PR when CI is green + a fresh-context reviewer subagent (spec, structure doc, diff only) finds nothing blocking + screenshots for design PRs. Merge commits, not squash. Never ask the owner to relay to Codex: file a `cross-tool` issue. Never pause. Report only merges, audit-blocker issues, decision items.

## Open PRs (stack)

- #3 phase0/design-system -> main. Graphite; Codex findings fixed + replied.
- #4 phase0/hub-skeleton -> main. Hub, Service Manager, process runtime. Authentik/Uptime Kuma handed to Track B. main (ed5d79e) merged in.
- #5 phase1/memory-files (on #4). Memory as files, journal, grep retrieval.
- #6 phase1/agent-runtime (on #4). Background agent runtime.
- #7 phase1/chat-core (on #5). LLM provider port, seat picker, chat sessions.
- #8 phase1/console (on #7, merges #3). Console chat UI.
- Fixes flow down by merge; never force-push. Worktrees: .worktrees/p0-1-foundation, p0-3-contracts, p0-2-design-system, p0-3-hub, p1-2-memory, p1-4-agents, p1-3-chat, p1-3-console.

## Next

1. Merge #3 and #4 under the spec-19 gate (CI green + clean fresh-context reviewer), then #5-#8 in stack order: after each merge, merge main into the next branch and retarget its PR to main.
2. PR #4: RequestAuthPort suite landed (issue #9 answered); Track B runs it against Authentik
   (declare `idpUnreachable` in the harness). PR #4 review fixes (2026-12-06): dev token sign-in,
   browser guards, process-group reaping, Service Manager contract suite, `exited` state.
   Downstream (#5-#8) must adapt: console sends `Authorization: Bearer <dev token>` and
   `Content-Type: application/json`, its origin goes in `allowedOrigins`, events via fetch stream.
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
