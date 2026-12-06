# STATE — Track A (Claude builder)

Updated: 2026-12-06

## Current milestone

Phase 1 item 4 — background agent runtime (core). Branch `phase1/agent-runtime`
(PR #6, now on main: #4 merged), worktree `.worktrees/p1-4-agents`.
origin/main (through #18: novad + device events, base-events 2.0.0) merged in
2026-12-06; the agent events then land as base-events 3.0.0. origin/main at
487ebce (#5 memory files) merged in 2026-12-06 too: memory and agents sit side
by side in the hub (routes, config, components, /health).

### Phase 1 item 4: NOT done yet: runtime + API done, Activity view pending

Item 4 is done only when the console's Activity view lands (spec 15). What
is done on this branch: the runtime and its hub API. Pending: the Activity
view in the console (PR #8 line), which reads `GET /api/agents`.

- Contracts: `ports/agent-runtime.port` 1.0.0, `ports/agent-worker.port` 1.0.0,
  `ports/workspace-provider.port` 1.0.0, `schemas/run` 1.0.0 -> 2.0.0
  (optional `progress`, `pauseReason`; each status carries exactly its own
  fields; spawner, machine and seat are identifiers; ADR 0003). The agent events (`agent.status-changed`,
  `agent.parked`, `agent.handoff`) are core events in the `BaseEvent` union
  (`events/base-events` -> 3.0.0, ADR 0002; main's 2.0.0 is the device
  events of ADR 0004, so this branch's further breaking change takes 3.0.0), so the bus knows their
  schemas and fails closed on anything else (ADR 0001). The separate
  `events/agent-events` module is gone.
- `core/agents/`: runtime (spawn/list/pause/resume/stop/answer, handoff,
  limits per machine/seat/provider, budget envelopes, $10/day pacing,
  preemption leases, workspace isolation hook, inherited authority, parking,
  file checkpoints + restart resume, seat usage-limit migration).
- `packages/shared/src/run-validator.ts`. A subagent's `agent.spawned` carries
  its `parentRunId`; a run's question exists only while it is parked.
- Hub: composition root builds the runtime (`agents` config section);
  `GET /api/agents`, `GET /api/agents/:id`, `POST .../pause|resume|stop|answer`.
  Dev demo: `npm run hub:agents-demo -- --spawn 3`.
- PR #6 review fixes (2026-12-06): spend from an abandoned worker call is
  always charged (drained for its spend only, `abortDrainMs`); limits apply
  between steps (the crossing step is kept); coordinators get an outcome only
  with a slot; handoffs at least once (owed marker in the run record, handed
  to the next subscriber, also after a crash); spend written once in the run
  record (pacing rebuilt from records, `pacing.json` gone; subagent share
  replayed at open); retention (`retainFinishedMs`, default 30 days);
  children indexed; no owner text in logs; `?status=` validated.
- PR #6 second review fixes (2026-12-06): every awaitSubagent outcome is
  resolved by the pump with a slot held (also a finished subagent's, in a
  race); config drift (removed machine/seat) never stops open(), the run
  waits with `RunView.waiting.code`; a checkpoint commits with the run record
  write (`checkpoints/<id>.<seq>.json`, uncommitted ones dropped at open);
  `SubagentRequest.key` makes spawns idempotent per coordinator; handoff
  retries on the live subscription (`handoffRetry`); interactive leases expire
  (`interactiveLeaseMs`, `renew()`) and refuse unknown ids; runtime failures
  (workspace acquire throwing, a write failing) go to health, never unhandled;
  an unreadable checkpoint parks the run; pruned coordinators leave the child
  index; the demo logs no run text.
- PR #6 third review fixes (2026-12-06): a failed disk write never strands a
  run: state changes are written before the worker is touched (a failed one
  changes nothing), every port method returns `unavailable` instead of
  throwing (HTTP 503), a step that could not be recorded abandons its call
  and queues the run from its last committed checkpoint, the pump rewrites
  unwritten records and redoes cut-short stops/pauses/preemptions, and
  health stays degraded (with the code) until all of that went through and
  the disk takes a probe write. An abandoned call keeps its slot (a hold)
  until it has drained (at most `abortDrainMs`). Handoffs are marked taken
  by sequence number. A coordinator's step without a slot waits for the
  slot. `maxDurationSeconds` counts running time only (`runningMs`). A
  runtime write error is never recorded as the worker failing.
- PR #6 fourth review fixes (2026-12-06): one run never has two calls of
  worker.run() at work: a run holds its abandoned call (`Live.previous`)
  until the worker's call has really ended, also past `abortDrainMs` (the
  machine/seat slot is still freed at `abortDrainMs`; documented in the
  port); pause+resume, preempt+end and a failed-write re-queue all wait. A
  worker's raw exception is recorded by class only (no message reaches
  `GET /api/agents/:id`). `POST /api/agents/:id/pause|resume|stop|answer`
  are owner-only (403 otherwise); reading stays namespace-scoped. A slotless
  coordinator's spend counts toward its envelope and the daily cap when it
  is reported. `writeJsonAtomic` fsyncs the directory after the rename.
  `#blocker` no longer mutates the run; the seat/machine are written with
  the start.
- PR #6 fifth review fixes (2026-12-06): a coordinator holds no slot while
  any awaitSubagent is pending (Promise.all fan-out no longer deadlocks on
  one slot, one shared seat, or after a restart mid-fan-out); outcomes that
  leave other waits pending are handed over slotless, the last one and any
  slotless step only with a slot back. A finished run's workspace is
  released once its last call has ended (`workspaceReleased` in the record;
  failures degrade health and are retried, also after a crash; retention
  waits for it). Every run record is validated before it is written
  (`RunFiles` takes `validateRun`); one that fails is a runtime bug: the run
  fails with invalid-input, the disk is not blamed. `progress` is clamped to
  1024 (an empty note with a long goal). A non-JSON checkpoint state fails
  the run with invalid-input. `#storageFault` always drains the call. Late
  spend after `close()` returned is not written (logged `after-close`). The
  demo worker's summary has no path. Port docs (comments only):
  awaitSubagent slot rule, runtime releases workspaces, release() keeps
  changes nobody took.
- PR #6 sixth review fixes (2026-12-06): `close()` waits, at most
  `abortDrainMs` in all, for every call in flight (`#inflight`) and every
  drain, so a mid-step run's final spend is written; later spend is dropped
  (`after-close`). `RunFiles.seal()` after close: no write of any kind.
  A lease returned after close is not written; released only if the run had
  finished. Worker and workspace-provider errors keep code + fixed summary +
  fixed-set/numeric details only (`foreignError`). Workspace `purpose` is
  `agent run <id>`. A run holding a workspace is pinned to its machine.
  Contract check `checkReleaseKeepsChanges` + broken provider.
- PR #6 seventh review fixes (2026-12-06): workers make their seat/machine
  calls themselves (ctx has no seat client), so option (b): new
  `WorkContext.resumeWork()` (agent-worker port, still 1.0.0, snapshot
  regenerated) resolves once the run holds its slot again, also while waits
  are pending; the slot is kept to the next step / awaitSubagent on a
  pending child, then given up while waits are pending. Spend reported
  slotless without resuming is charged, then fails the run (invalid-input,
  `/spentCents`). Resumed + stopped/paused/preempted keeps the slot as a
  hold. Contract check `checkRaceThenWork` + broken runtime (resumeWork that
  does not wait). Workspace release: at least once (ports + README say so);
  `close()` waits for a release in flight and records it. `doing` follows
  the slot state. `foreignError` checks each kept detail against
  ERROR_DETAIL_RULES and removes fromWire's defaults.
- PR #6 eighth review fixes (2026-12-06): main (487ebce, #5 memory) merged in
  first. Blocking: after Promise.race + resumeWork(), `await` on the ORIGINAL
  pending promise held the only slot forever (also Promise.all after the
  race, shared seat, across a restart). `resumeWork()` is gone; the slot is
  scoped: `WorkContext.withSlot(fn)` runs fn holding the slot and gives it
  back when fn settles; while waits are pending the run holds a slot ONLY
  inside callbacks (Live.slotHolders), so no await order outside one can
  hold it. Spend from a slotless step is legitimate when a withSlot()
  callback ran since the previous step (finding 3); none since = still
  invalid-input. Stall detection: a running coordinator holding its slot
  with waits pending while its own subagents are queued on that slot for
  `stallAfterMs` (default 10 min) -> health degraded "coordinator-stall", a
  log line, `doing` "stalled: ...". `doing` also says "waiting for a free
  slot" when the last outcome is ready but the slot is taken, and "waiting
  for N subagent(s) before its next step" when a yielded step waits.
  Known limit (finding 4, documented in the worker port): free work done
  outside withSlot() while waits are pending is invisible to the runtime.
  Contract: `checkRaceThenWait` (one-slot P3, Promise.all after race, shared
  seat, restart mid-pattern) + 3 broken runtimes (withSlot that does not
  wait, slot kept after the callback, outcome lost across a restart); the
  worker suite's withSlot stub records calls (callbacks still running at
  the end, calls after abort) + 2 broken workers. `tests/agents/review8.test.ts`
  ports the reviewer's probes and fuzz (FUZZ_SEEDS, default 6; 60 run locally).
- PR #6 ninth review fixes (2026-12-06): (1, blocking) spend is earned when
  the run held its slot at ANY time since its previous step (`slotWorked`
  set wherever an active run gives its slot up: awaitSubagent,
  releaseIdleSlot; reset when the worker is pulled, at #start and
  #deactivate): A1 (plan, spawn, race, checkpoint with the spend) and A2
  (spawn, awaitSubagent not awaited, spend) succeed. Consequence: every call
  resumes holding its slot, so the invalid-input path is a backstop; paid
  work outside withSlot after a race is charged, not failed (known limit in
  the worker port; review7/review8 tests updated). (2, blocking)
  coordinator-stall only when awaitSubagent() is CALLED inside a withSlot()
  callback (AsyncLocalStorage scope) on a subagent queued for a slot the
  run holds; a long withSlot() call is plain work (`doing` "working; N
  subagent(s) wait for a slot"). (4) a run's withSlot() callbacks run one at
  a time (FIFO, slot handed straight to the next); nested calls run at once
  on the same slot. (5) a queued run keeps every slot reason over all its
  eligible seats (`Live.blockedBy`); the stall check matches any.
  Contract: `checkSpendBeforeWait` (A1/A2) + broken runtime (the eighth
  review's rule). `tests/agents/review9.test.ts` (10).
- Tests: `tests/agents/runtime.test.ts` (28), `limits.test.ts` (12),
  `durability.test.ts` (9), `recovery.test.ts` (16), `disk.test.ts` (10,
  third review: read-only runs/ repros, port Results, live work and budget
  stops under a failing disk, slot holds, handoff seq, slotless steps,
  running time), `review4.test.ts` (9, fourth review), `review5.test.ts` (11,
  fifth review), `review6.test.ts` (18, sixth review), `review7.test.ts` (11, seventh
  review), `review8.test.ts` (8 + 6 fuzz seeds, eighth review), `review9.test.ts` (10, ninth review), `run-files.test.ts`
  (4, directory fsync), `crash.test.ts` (2:
  a crash after every write, spend exact, no duplicate subagent), API e2e,
  `tests/contract/agent-runtime/` (runtime port suite, 16 incl. "no run
  running without a worker, also when writes fail", "one run never has
  two calls of run() at work", "Promise.all fan-out never deadlocks" and
  "workspaces released once the last call ended", "Promise.race then
  work inside withSlot" and "race, work, wait again never deadlocks", + 11 broken runtimes), `tests/contract/agent-worker/` (worker port suite on
  count-files, counter, paidCalls, fakeSeatWorker + broken workers),
  workspace-provider contract suite (+ 4 bad providers). SIGKILL harness
  (reviewer's, keys added): 80/80 trials exact spend, no duplicate. Live demo done (list, pause, stop, restart resumes from
  checkpoint 3 of 6 and finishes; owner pause survives restart).

### Phase 1 item 4: next

- Console Activity view (closes item 4). LLM seat workers (Track B adapters
  behind `agent-worker.port`, each runs `tests/contract/agent-worker/`), a git
  worktree `WorkspaceProvider` adapter, spawn from sessions/scheduler.
- Owner questions from this milestone: see "Blockers / owner items" (4-11).

## Previous milestone

Phase 1 item 2 (part) — memory as files + journal + retrieval (grep; vector comes
with the embedding seam; Syncthing sync later). Branch `phase1/memory-files`,
PR #5 MERGED to main as 487ebce (2026-12-06), merged into this branch the same
day. Its record (done, owner questions, review fixes) follows "Merged to main".

## Merged to main

- #1 phase0/foundation — merge commit c3af8ac.
- #2 phase0/contracts-scaffolding — merge commit ed5d79e. Includes ADR 0001
  "Unknown event types fail closed" (`contracts/events/known.ts`), closed
  per-code error details, content-free event payloads.
- #3 phase0/design-system — 7e0b651. #13 docs/pwa-interim — ec3a76d.
- #4 phase0/hub-skeleton — 4a21837.
- #16 phase1/novad — 3ff6a54 (device pairing, device events, ADR 0004,
  base-events 2.0.0). #18 fix/novad-e2e-health-event — b3b657b.
- #5 phase1/memory-files — 487ebce (memory files, journal, grep retrieval).

### #5 memory files: done

- Contracts: `ports/memory.port` 1.0.0, `ports/memory-index.port` 1.0.0 (+ snapshots).
- Suites: `tests/contract/memory/`, `tests/contract/memory-index/` (rebuild equivalence,
  delete propagation, namespace isolation).
- `core/memory/`: file store (Markdown + own frontmatter parser, atomic writes,
  content-hash change detection, real deletion with tombstones, restored-file hiding),
  append-only journal, grep index. `core/context/retrieve.ts`.
- `packages/shared/src/memory-validator.ts` (Ajv) injected by the composition root.
- Hub: `/api/memory` routes, `memory` config (root, device), memory in `/health`.
- Live demo done (write, search, hand edit, delete, journal).

### #5 owner questions (conservative reading in code)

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
- #6 phase1/agent-runtime -> main. Background agent runtime. main (487ebce, through #5) merged in 2026-12-06; review 8 fixed (scoped withSlot slot, stall detection) and pushed; awaiting re-review.
- #5 phase1/memory-files: MERGED (487ebce).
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
  4. Agent runs carry ONE namespace (schemas/run); "inherits namespaces" read as: the run's
     namespace equals or lies below one of the spawner's.
  5. Daily pacing past the cap: default "defer" (new runs wait; running runs pause until the
     next day); "refuse" is configurable. Day = calendar day in a configured time zone.
  6. A subagent's budget is reserved out of its coordinator's remaining envelope; its spend
     is charged to the coordinator when it finishes.
  7. A coordinator finishing (any outcome) cancels its unfinished subagents; owner pause/stop
     cascade to subagents.
  8. Seat usage limit with no other eligible seat: parks with a question (per the brief);
     auto-resume after the seat's retry time could replace the question.
  9. Workspace leases ARE released when a run finishes and its last call has ended (changed
     in the fifth PR #6 review; retention waits for the release). The workspace port says
     release() keeps changes nobody took, so the Runs engine #19 accept/reject still decides
     what happens to them. A run holding a workspace stays on its machine until it is
     released (sixth review). Default max concurrent per machine = 4.
  12. Handoffs are at-least-once (a handler may see one twice; dedupe by runId + kind). A result
     whose own spend crosses the run's envelope or the daily cap is kept (succeeds); the limit
     applies from the next step.
  10. maxDurationSeconds counts running time only (not queued, paused, parked, or hub down); changed in the third PR #6 review.
  11. No limit on concurrent idle-loop runs (spec says "the" idle loop; not enforced).

## Phase 1 item 1 — novad + pairing + mesh (branch `phase1/novad`, worktree `.worktrees/p1-1-novad`)

Status: built, all gates green locally, PR open (not merged).

Done:
- Contracts: `schemas/device` 1.0.0, `schemas/pairing` 1.0.0, `ports/device-registry.port` 1.0.0
  (pairing, signed device requests, presence, peers); `events/base-events` 2.0.0 with five
  content-free device events (ADR 0004; #6 also bumps base-events: whichever merges second
  regenerates and takes 3.0.0; done: #6 merged main in 2026-12-06 and took 3.0.0). Cross-language vectors: `tests/fixtures/device-identity/vectors.json`.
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
