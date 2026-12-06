# STATE — Track A (Claude builder)

Updated: 2026-12-06

## Current milestone

Phase 1 item 3, part A — chat core + seat picker (no UI; the console is a later
step). Branch `phase1/chat-core` (PR #7, base `main`: #5 merged), worktree
`.worktrees/p1-3-chat`.

Status (2026-12-06): main (487ebce: #5, #16, #18) merged in; chat adapted to the
merged memory API (YAML frontmatter ExtraKeys for message files; namespace refusal
403); chat store temp files fixed (named by ids, removed on failure, `.tmp/` emptied
at open, a deleted message's temp copies swept, fsync file + rename + fsync folder,
codes-only errors/logs). Review 1 fixed (local-only children withheld from cloud
seats incl. SOUL; picker knows connectivity, subscription seats not connected yet,
no pretend seat; deletion journals its actor, journal-entry 1.1.0 adds optional
`actor`; user principal 403 on DELETE; SOUL log codes-only; /api/seats scoped for
non-owners; listMessages fails on non-ENOENT read errors). Tests in
`tests/e2e/chat-review1.test.ts`. Review 2 fixed (2026-12-06): picker given only
the seats the caller can see (no reason/list/saved seatReason names a hidden
seat; neutral reason for readers who can't see them); sticky session `localOnly`
+ recorded `seatLocation` (location change refused, local turns withheld from
cloud seats); LLMProviderPort `placement: "local-only" | "any"` (required; core
checks models() before and usage.model after; suite case + broken variants);
usage-limit migration per spec 13 #10 (`seat-changed` event, session records
new seat and why, local-only sessions move only to local seats); store:
session.json validated at open, journal-first create/append, file-first
delete with retried line, list fails on readdir/parse errors; clamped
retry-after, stream always ends with one final event; query values validated
and not echoed; SOUL id "soul" + realpath; CRLF round-trips; ADR 0001 dated
note. Tests in `tests/e2e/chat-review2.test.ts` (25) and
`tests/contract/llm-provider/broken-variants.test.ts` (4). `npm run ci` twice
(1221 passed, 10 skipped) and `check:contracts-semver origin/main` green.
Review 3 fixed (2026-12-06): BLOCKING local-only fallback: the port now requires
every local-only request to carry the gateway's per-request no-fallback /
no-retry instruction (LiteLLM `disable_fallbacks: true` + `num_retries: 0`) and
the model name's deployments to be all local (read from `/v1/model/info` before
each local-only request, else install-time check); ScriptedUpstream routes like
LiteLLM (deployments, load balancing, retries, fallbacks, `calls` record) and the
suite fails on any recorded call to a non-local deployment; new suite case for a
cloud deployment load-balanced under the local name; 3 new broken variants.
Seat fields redacted for readers who cannot see the seat (session, messages,
stream; `seatHidden`, `hidden-seat` author); `unreadable` count (+ ids for the
owner) on GET /api/sessions; journal role/actor from the principal; SOUL opened
once, namespace from /proc/self/fd (O_NOFOLLOW+inode fallback), hard links
withheld from cloud seats (`soul-hardlinked`); seat labels <= 64 plain chars,
reasons list <= 8 seats and stored seatReason clipped to 2000; sessions keep
`task` + `pinnedMachine` and moves use them; unknown session ids echoed only when
valid. Tests in `tests/e2e/chat-review3.test.ts` (10) + suite/broken variants.
`npm run ci` twice (1235 passed, 10 skipped), semver green. Ready for review 4.
Track B: LiteLLM adapter must implement `placement` incl. the review 3 rules
(port "Placement" section). #7 adds no event types: `events/base-events` stays at main's 2.0.0;
the 3.0.0 clash is between #6 and main only (#6 takes 3.0.0 when it merges).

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
  rate limit marks the seat usage-limited and the session migrates to another
  allowed seat, per spec 13 #10 since review 2).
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
(PR #5), worktree `.worktrees/p1-2-memory`. MERGED to main as 487ebce.

## Merged to main

- #1 phase0/foundation — merge commit c3af8ac.
- #2 phase0/contracts-scaffolding — merge commit ed5d79e. Includes ADR 0001
  "Unknown event types fail closed" (`contracts/events/known.ts`), closed
  per-code error details, content-free event payloads.
- #5 phase1/memory-files — merge commit 487ebce (memory as files, journal,
  grep retrieval; per-namespace ids, YAML frontmatter, `.links`/`.deleting`/
  `.tombstones/<key>` layouts).
- #16 phase1/novad (base-events 2.0.0, ADR 0004) and #18 (novad e2e fix) — on
  main before 487ebce.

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
3. A `.md` file with no memory id in its frontmatter (e.g. an Obsidian note) is
   reported and not served; a file holding an id is that memory under any name.
4. A file removed by hand = the memory is removed from Nova (indexes, tombstone
   attributed to `{kind: owner, id: file-removed-on-disk}`) but no other file is
   removed (copies stay the owner's), and it is not final: the memory comes back
   when a file holding its id appears again. Only a delete the owner or an agent
   asks for is final and removes copies.
5. A malformed hand edit drops the record from indexes until fixed (privacy over recall).
6. A restored file of a deleted record stays hidden + reported, never deleted by Nova.
7. Principal kind "user" cannot write/delete memory (Actor has no "user" kind).
8. An update keeps the record's provenance; the latest edit is `lastEdit` {at, author, source}
   (schemas/memory-record 1.1.0). Fixed in review 2 (was: replaced by the latest writer's).
9. Namespace denial on /api/memory returns 403 (fixed in review 2; unauthenticated stays 401).
10. Hub API provenance (PR #5 review): the hub stamps source by principal kind
    (owner -> owner-edit, device -> capture, service -> connector; ref hub-api),
    author and createdAt; the caller may only claim observedAt (not in the future).
11. Memory file size limit 1 MiB (refused on write, reported and not read on disk).

### PR #5 review fixes (2026-12-06)

Interrupted deletion finishes for real (store target confirmed by looking again),
temp files never keep content, deleting = not served, memory.deleted only on
"deleted", hand moves followed, read/write/delete find hand-added ids, symlinks
reported, problems quote no content, size cap, journal failure after a landed
write = success + degraded + retried backlog, hub stamps provenance.

### PR #5 review 2 fixes (2026-12-06)

Only ENOENT is "gone": unreadable folders/files are reported, not served, never
tombstoned; deletion stays `deleting` until it can look; unreadable `.tombstones/`
fails open(). Update keeps provenance + `lastEdit`, merges omitted fields, `clear`,
`expectedContentSha256` (409). Links never followed at any depth (lstat per
component). Delete sweeps `<id>.*.md` copies; dot-folder caveat in README. Journal
torn-line check before every append. Logs count notes, never name them. Reserved ids
`search`/`scan`; CRLF normalised; namespace refusal 403. Semver checker ignores
top-level import lines. Left as-is: O(N) walk per request.

### PR #5 review 3 fixes (2026-12-06)

Hand move/rename never deletes: a vanished file is followed to any `<id>.md` under
the root; a vanished-file deletion removes no file (copies stay); only owner/agent
delete removes copies. A memory is any `<id>.md` in its namespace's folder; its
namespace is the one its provenance names (scans enforce the boundary, so a child
`taxes/2026` never sees `taxes`). Update of a problem file = 409, nothing written.
updatedAt = write clock (file mtime set), never before createdAt. Semver checker
compares import bindings (module, name, alias). Hand-chosen ids outliving deletion:
documented as a known limitation (README), not changed.

### PR #5 review 4 fixes (2026-12-06)

A memory is its frontmatter id, not its file name: a hand rename (Obsidian inline
title) is followed; id->file catalogue keyed by (dev, ino, size, mtime). A file named
`<id>.<anything>.md` is a copy. A tombstone made only because the file vanished
(`file-removed-on-disk`) is revived when a file holding the id reappears (journal
`memory.restored-on-disk`, event `memory.written`); owner/agent deletion stays final.
Misfiled file = its provenance namespace's (not readable/deletable via the folder's
namespace; the real namespace can delete it, misfiled file included). `lastEdit.fields`
(memory-record stays 1.1.0, not on main). Child scans never touch parent records.
Journal seq recounted whenever the file ends mid-line (a whole line without newline is
counted), cache dropped on failed append. Journal `ref.path` only for `<id>.md` names.
Item 6 left as asked.

### PR #5 review 5 fixes (2026-12-06)

Delete removes every path the store knew for the id (a hand-renamed file whose
frontmatter then broke, is over 1 MiB, or lost a valid id), kept in
`.deleting/<id>.json` (paths only) across interrupted deletes and restarts; `store`
confirms only when all are gone. A known file whose frontmatter id is removed or made
invalid stays that memory's file (problem, not served) instead of a removed-on-disk
deletion. `delete()` on a removed-on-disk tombstone starts a real deletion (copies
removed, requester recorded). Journal `ref.path` only for the exact
`<ns>/<yyyy>/<mm>/<id>.md` layout (parseLayout); no schema change. Tests:
`tests/e2e/memory-store-review5.test.ts` (marker absent from every file, log, event,
index after each delete).

### PR #5 review 6 fixes (2026-12-06)

A delete removes only the record's own files: frontmatter id + provenance namespace,
paths the store linked (incl. Nova's layout path `<ns>/<yyyy>/<mm>/<id>.md`), or an
`<id>.sync-conflict-*.md` holding no other memory; a plain note `<id>.md` or another
memory named `<id>.x.md` survives. Ids are per namespace: records keyed by
`<id>@<ns with / as .>` in every map; tombstones `.tombstones/<key>.json`, `.deleting/<key>.json`,
temp files `.tmp/<key>.<hex>.tmp` (layout change, no migration). Duplicates only within
a namespace. `read`/`delete` take optional `{ namespace }` (exact); ambiguous id in scope =
409; hub `?namespace=` on GET/DELETE `/api/memory/:id`; retrieval reads with the hit's
namespace. `MemoryIndexPort.remove(id, namespace)` (port not on main, still 1.0.0); grep
index keyed by (ns, id). Logs and returned errors carry error codes only (no Node
message, no absolute or owner-typed path). Semver import parser: side-effect import no
longer swallows declarations. Tests: `tests/e2e/memory-store-review6.test.ts`.

### PR #5 review 7 fixes (2026-12-06)

1. Delete after the main file was removed while the hub was down: `open()` reads the
   journal's (namespace, id) pairs and turns a known record whose files are all gone
   into a removed-on-disk tombstone; `delete()` with no live record and no tombstone
   looks for copies left in the caller's namespaces (`#leftBehind`: a copy holding the
   id + namespace, an `<id>.sync-conflict-*.md` holding no other memory, or a journal
   line) and runs a real deletion. 2. Frontmatter parsed with `yaml` 2.9.1 (dependency of
   `@nova/core`): core schema, no explicit tags, uniqueKeys, stringKeys, maxAliasCount 16,
   depth 32, no timestamps; extra keys kept as `[key, value][]` and written back as YAML.
   3. read/update errors carry id + code only; scan lists a file only to a caller who
   sees its folder and its provenance namespace; files in no namespace's folder only to
   `scan(scope, { owner: true })` (hub sets it from the principal; `MemoryScanOptions`,
   port still 1.0.0, not on main). 4. A `deleted` tombstone no longer makes a later delete
   ambiguous next to a live record. 5. Conflict-copy matching excludes child namespace
   folders (known namespaces). Tests: `tests/e2e/memory-store-review7.test.ts`.

### PR #5 review 8 fixes (2026-12-06)

1. Frontmatter bounded: `uniqueKeys: false` + a Set per map (linear; yaml's check was
   quadratic: 134k keys took 218 s); block <= 64 KiB and <= 1,000 top-level lines
   checked on the text before parsing, <= 10,000 values while visiting; a scan/locate
   yields to the event loop every 16 files. 2. `.links/<key>.json` (new on-disk file):
   per record, `{key, files: [{path, file: "dev:ino:birthtime"}]}`, written atomically
   on write/follow, removed when the deletion's store target confirms (asked-for or
   removed-on-disk). A file is matched by file identity, then path; a broken file whose
   `id:` line (`sniffId`) names a known record in the deepest namespace folder is that
   record's. A broken/oversized/frontmatter-less linked file stays the record's (problem,
   deletion target, no tombstone). At open (and on later scans for held ones), no
   removed-on-disk tombstone while an unlinked unparsable file sits in the namespace
   folder (`#heldMissing`, reported on the namespace folder). 3. Delimiters only at
   column 0. 4. No id from the layout path: a no-frontmatter file is a memory only if
   linked. 5. `#strayTops` skips namespace-named folders (owner scan counted twice).
   Tests: `tests/e2e/memory-store-review8.test.ts`.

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
- #6 phase1/agent-runtime (on #4). Background agent runtime.
- #7 phase1/chat-core -> main (was on #5; main 487ebce merged in). LLM provider port, seat picker, chat sessions. Review 2 fixed; ready for review 3.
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

## Phase 1 item 1 — novad + pairing + mesh (branch `phase1/novad`, worktree `.worktrees/p1-1-novad`)

Status: built, all gates green locally, PR open (not merged).

Done:
- Contracts: `schemas/device` 1.0.0, `schemas/pairing` 1.0.0, `ports/device-registry.port` 1.0.0
  (pairing, signed device requests, presence, peers); `events/base-events` 2.0.0 with five
  content-free device events (ADR 0004; #6 also bumps base-events: whichever merges second
  regenerates and takes 3.0.0). Cross-language vectors: `tests/fixtures/device-identity/vectors.json`.
- Contract suite `tests/contract/device-registry/` (14 cases + restart case), run against
  `core/devices/registry.ts` (FileDeviceRegistry: 0600 JSON, code digests only until claimed,
  5 wrong codes cancel open pairings, replay/skew checks, offline sweep).
- Hub routes: owner `/api/pairings*`, `/api/devices*`; novad `/api/device/{claim,pairing,heartbeat,unpair}`.
  Validators in `packages/shared/src/device-validator.ts`, wired by the composition root.
- `apps/novad` (Go, stdlib only): pair (code from stdin, pins the hub key), run (heartbeat,
  peer probes, local /health), status, unpair. Mesh: tailscale (`status --json`), loopback-dev, off.
- e2e `tests/e2e/novad.test.ts`: real hub + two real novad processes: pair -> online -> direct
  reach -> unpair -> offline; leak checks over logs, events, API answers, process args/output.
- CI: setup-go + `npm run test:novad`; `npm run ci` runs it.
- Verified live on this machine: novad read the real Windows Tailscale client from WSL
  (running, 2 addresses, DNS name) and the hub accepted the report.

Review fixes (2026-12-06, PR #16 review):
- B1: a 401 no longer unpairs. The hub answers refused device requests with a reason
  (`unknown-device`, `clock-skew` + hubTime, `predates-restart`, `replay`, `bad-signature`,
  `malformed`, `unsigned`) and signs every device answer (`Nova-Hub-Signature`, over key id,
  request nonce, status, body). novad forgets its key only on a correctly signed
  `unknown-device`; anything else keeps the key, logs the real reason (clock offset), backs off.
  `novad pair` follows the same rules while waiting.
- Hub computes health from the checks (worst; none -> unknown; inconsistent report refused;
  schema: a verdict needs >= 1 check). Presence computed on read. Offline: `lastReport` marked
  stale, peers get no addresses. Replay floor after restart (start time + persisted
  `lastAccepted` per key). One pairing per key. Device/pairing ids drawn again on collision.
  Refusal log lines aggregated per reason per minute.
- Contract suite feeds the shared vectors through the registry and the harness's identity
  helpers (core/devices/identity.ts); vectors gain hubAnswer and peerProbe.
- novad: peers probed only on mesh addresses, and reachable only if they sign a fresh challenge
  with the key the hub introduced (`Peer.publicKey`). 2xx hub answers must be signed. Default
  state dir `~/.local/state/nova-novad`; refuses a dir holding `identity.json`. Pairing code not
  echoed on a TTY. Pairing command keeps the owner's scheme/host.
- Schemas `device`/`pairing` and the port are new in this PR, so they stay 1.0.0.

Next / owner items: see the PR body (hub TLS vs tailnet encryption, Headscale manifest kind,
second real machine, WSL port reach).
