# Phase 1 item 5: backup, restore, recovery page

Written 2026-12-06 (Track A). Spec: `docs/spec/15-development-plan-and-builder-prompts.md`
Phase 1 item 5 ("Backup/restore (restic) + recovery page — wipe-and-restore proven in this
phase, not later") and the MVP exit test ("a full wipe-and-restore has been demonstrated").

## What the spec says (readings)

- **13, "Backups & restore" (HYBRID):** restic is the engine (INTEGRATE). Nova builds the
  restore-proof flow and the recovery page. Wipe-and-restore is proven by test, early. The
  recovery page works when Nova is down. Sync (#28) is not a substitute.
- **13 #5a:** novad has "a recovery page that works when Nova is down". novad is the one
  piece of Nova outside the hub's upgrade path, so the page lives there.
- **13 #28:** Syncthing moves files; deletion propagates in sync, which is exactly why sync
  is not backup. Nothing here relies on sync.
- **13 #4 (secrets):** Nova never stores passwords; the vault does. The backup key is the
  one secret this feature needs; it stays in a file only the owner can read (or, later,
  restic's `--password-command` fetching it from the vault), never in the repo, a log or a
  command line.
- **13 #6 / 10 "Real deletion":** "delete means gone: from the store, the indexes, and future
  backups. Old backups hide it at restore and say so." ADR 0001: the journal holds no
  content, so backups of it can be kept. The memory port: "a file for a deleted record that
  comes back (e.g. restored from an old backup) stays hidden and is reported".
- **10 "Approvals":** restore is in the top tier: "your answer plus a typed word".
- **16 "Always ask":** spending money and touching the owner's other machines are his
  calls; both shape where an off-site copy goes (decision item D1).
- **14 (structure):** `contracts/ports/backup.port.ts` is in the planned layout; the
  restic adapter is `adapters/backup-restic/` (Track B). Core imports the port only.

## What is backed up

One snapshot holds every source; a restore lays it out as `<source>/...`.

| Source | Folder | Holds |
|---|---|---|
| `memory` | `memory.root` | memory files, `.journal/`, `.tombstones/`, `.deleting/`, `.links/` (not `.tmp/`) |
| `chat` | `chat.root` | sessions, one file per message, `.journal/` (not `.tmp/`) |
| `agents` | `<dataDir>/agents` | run records, checkpoints, the pacing ledger |
| `devices` | `<dataDir>/devices` | paired devices (public keys, `lastAccepted`) and the hub's own key pair (`hub-identity.json`, 0600) |
| `services` | `<dataDir>/services` | installed services' records |
| `meta` | made per backup | `manifest.json` (every file's path, size, mode, sha256) and the hub config file |

Not backed up: `<dataDir>/logs`, `<dataDir>/dev-auth-token` (a new one is made at every
start), temp folders.

**Secrets.** Nova holds no passwords (the vault does). What is sensitive in the data (the
hub's private key, any service env values in service records, the owner's content) is
encrypted by the engine: the repository is encrypted at rest (restic always encrypts; the
contract suite reads every byte of the repository and fails on any plain text, file names
included). The repository key lives in `backup.passwordFile`: the hub refuses to start
unless that file is owned by its user, unreadable by group and others, and outside every
backed-up folder and the state folder. The hub never reads it; only the engine does
(restic `--password-file`). The repository location is never logged or written to the
status file, because a remote's location can carry a credential.

## Where backups go, and when

- **Repository:** `backup.repository` in the hub config: by default a folder on the hub
  machine (ideally another disk). An off-site copy is decision item D1.
- **Schedule:** nightly backup at `backupAt` (default 03:00) and a restore-proof at
  `proofAt` (default 03:30), in `timeZone` (default `agents.timeZone`, else the machine's).
- **After a deletion:** a backup `afterDeleteMs` (default 60 s) after a memory or a chat
  message is deleted through the API (one backup for a burst), so the newest snapshot
  knows the deletion (D3).
- **Retention:** `keep` (default last 5, 7 daily, 4 weekly, 12 monthly), applied after each
  backup with the engine's forget/prune (D2).
- **Manual:** `POST /api/backup/run`, `POST /api/backup/proof` (owner only).

## The restore-proof

Every backup takes the manifest twice: before the snapshot (it goes into the snapshot's
`meta`) and after. Files that differ between the two changed while the backup ran (a
journal line appended); the hub keeps their sha256-of-path (never the path) in
`<stateDir>/snapshots/<id>.json`.

The restore-proof (scheduled, or `POST /api/backup/proof`) restores the newest snapshot into
`<stateDir>/proof-scratch/`, checks every file against the manifest it carries (bytes by
sha256, size, mode; links by target; folders by mode), skips only that snapshot's unstable
files, and removes the scratch folder. The result (`passed`/`failed`, counts, a code) goes
into the status file and `/health` (component `backup`, in plain words: "the last
restore-proof failed: 3 file(s) did not come back as they were"). A damaged repository is
caught here (the contract makes the engine refuse to restore damaged data as good).

`/health` `backup` is `degraded` when: no engine is installed, no backup yet, the last
backup failed, the last backup is older than 26 hours, or the last restore-proof failed.

## How restore works

`npm run hub:restore -- --config <hub config> [--snapshot <id>] [--list]`, on the hub
machine, with the hub stopped.

1. **The hub is stopped.** The hub holds `<stateDir>/hub.lock` (its pid) while it runs; a
   restore refuses while that process lives ("The hub is running. Stop it first.").
   There is no restore route in the hub API.
2. **Typed word.** The command says what it will replace and from when, and goes on only
   when the owner types `restore` (spec 10, top approval tier). Being signed in to the hub
   machine's shell is the owner's authority, as for `novad pair`; no new auth.
3. **Staged and checked.** The snapshot (default: newest) is restored into a staging folder
   in the state folder and checked against its manifest. Any mismatch refuses the restore.
   (Exception, said out loud in the report: on a machine whose state folder no longer
   knows that snapshot's unstable files, mismatches are counted and the restore goes on.)
4. **Deletion wins (ADR 0001).** Deletions newer than the snapshot are carried in before
   anything goes live. Newer knowledge = the folder being replaced, if it is still there,
   plus the newest snapshot's deletion records. Memory: newer tombstones are copied into the
   restored `.tombstones/`, so the store keeps those memories hidden and reports them
   (its existing rule for a file that comes back). Chat: messages the newer journal records
   as `message.deleted` are left out. The report says how many: "1 memory in that backup
   was deleted later; it stays hidden." A deletion made after the last backup on a machine
   whose disk is then lost is gone with that disk; D3 narrows that window to a minute.
5. **Atomic per source.** Each source goes live by itself with a rename (on another file
   system it is copied next to its place first, then renamed). A folder being replaced is
   kept beside it as `<folder>.replaced-<time>` (D4). If a rename fails, the sources already
   swapped are put back.
6. **Config.** The snapshot's hub config is saved to `<stateDir>/restored/` for the owner to
   compare; the running config is never overwritten.
7. **Devices keep their keys.** The hub's key pair and the paired devices come back as they
   were (0600 kept), so every novad still trusts the hub it pinned and is still known.
   After the restart the existing `predates-restart` rule refuses requests stamped before
   it. Pairings in progress were never stored, so they are simply gone.

## The recovery page

Served by **novad on the hub machine** (`GET /recovery` on novad's local status address,
loopback by default, or its tailnet address), so it is there when the hub process is down
or its data is gone. It reads `<stateDir>/backup-status.json` (schema
`schemas/backup-status`), which the hub writes after every backup, proof and restore, and
shows: whether the hub answers, the last backup and its age, the last restore-proof, the
snapshot count, the next scheduled runs, the last restore, and the exact steps to start a
restore. Ids, times, counts and codes only, the same exposure as novad's `/health`. It is
read-only: starting a restore stays at the hub machine's shell (D5). No new auth: it is
reachable on loopback or the tailnet only, like the rest of novad's local port. It is plain
semantic HTML with the design system's tokens inlined (it must not depend on the console or
the hub). `novad run --backup-status <file>` serves it beside `/health`; `novad recovery
--backup-status <file>` serves only it and needs no pairing (for a hub machine whose novad
state is gone too). A status file that does not match the schema exactly (an unknown field,
a code outside the identifier pattern) is refused, not shown. Screenshots of every state at
phone and desktop, light and dark: `docs/plans/screenshots/recovery-page/`.

## Contracts

- `contracts/ports/backup.port.ts` 1.0.0 (new): `init`, `backup`, `snapshots`, `restore`
  (with `sources`/`paths` subsets), `verify`, `forget` (optional capability
  `backup.forget`), `health`. Guarantees in the file; suite `tests/contract/backup/`
  (12 cases) + 12 broken variants. Additive: no ADR needed.
- `contracts/schemas/backup-status.schema.json` 1.0.0 (new): the status file novad reads.
- Reference engine: `tests/contract/backup/reference-repo.ts` (test only, AES-256-GCM,
  content-addressed). The restic adapter is Track B's: cross-tool issue #25.

## Decision items for the owner

Each has a default in the code that is one config line to change.

- **D1. Where does a second, off-site copy of the backups live?** Today backups go only to
  `backup.repository` on the hub machine. If the Beelink's disk dies, the backups on it die
  too. *Example:* the hub's SSD fails; a copy on the Dell (over the tailnet, restic's REST
  server) or in a cloud bucket (Backblaze B2, about $6/TB/month) would still be there.
  *Options:* (a) nothing off-site; (b) another of your machines over the tailnet; (c) a paid
  bucket. *Default:* (a), local only, because (b) touches another machine and (c) spends
  money, both yours to approve. Reversible: add a second repository later.
- **D2. How long are old backups kept?** Default: the last 5, one a day for 7 days, one a
  week for 4 weeks, one a month for 12 months. *Plain words:* something you delete today
  is still inside older backups for up to a year; it stays hidden if one of them is ever
  restored, but it exists. *Example:* you delete a memory with a bank PIN in it in
  January; the December monthly backup still holds it, encrypted, until next December.
  *Shorter* (say 30 days) ages deleted content out faster but gives fewer points to go back
  to. Reversible: `backup.keep`.
- **D3. Back up right after a deletion?** Default: yes, 60 s after a memory or message is
  deleted. *Example:* you delete the PIN memory at 14:00; at 14:01 a backup records the
  deletion. If the hub's disk is wiped at 15:00 and restored, the PIN stays deleted. Without
  it, the restore would come from 03:00 that morning, before the deletion, and the memory
  would come back. Cost: more snapshots on busy days (retention keeps them in check).
  Reversible: `backup.afterDeleteMs: 0`.
- **D4. What happens to the data a restore replaces?** Default: kept beside it
  (`memory.replaced-2026-12-06T...`) until you remove it, so a restore you regret can be
  undone by hand. *Example:* you restore last Tuesday by mistake; today's data is still on
  disk next to it. The alternative is to remove it at once (no clutter, no undo).
- **D5. May a restore be started from the recovery page?** Default: no; the page shows the
  command, and the restore runs from the hub machine's shell after you type `restore`.
  *Example:* from your phone over the tailnet you can see "last backup 03:00, proof passed"
  but cannot start a restore. Allowing it would need the page to check your sign-in while
  the hub (which holds sign-in) is down, which is new auth the spec does not ask for.

## Deferred

- The restic adapter (`adapters/backup-restic/`, Track B; cross-tool issue).
- `restic check --read-data` on a schedule (the port's `verify()`); today the proof checks
  the newest snapshot's bytes, not the whole repository's.
- Deletions made by in-process callers (agents) trigger the after-delete backup only through
  the API today; they are in the next nightly backup.
- Hub-up recovery mode (restore without stopping the process): not needed while restore is
  a shell command.
