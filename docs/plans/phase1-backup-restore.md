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
  restic adapter is `adapters/backup-restic/`. Core imports the port only.

## What is backed up

One snapshot holds every source; a restore lays it out as `<source>/...`.

| Source | Folder | Holds |
|---|---|---|
| `memory` | `memory.root` | memory files, `.journal/`, `.tombstones/`, `.deleting/`, `.links/` (not `.tmp/`) |
| `chat` | `chat.root` | sessions, one file per message, `.journal/` (not `.tmp/`) |
| `agents` | `<dataDir>/agents` | run records, checkpoints, the pacing ledger |
| `devices` | `<dataDir>/devices` | paired devices (public keys, `lastAccepted`) and the hub's own key pair (`hub-identity.json`, 0600) |
| `services` | `<dataDir>/services` | installed services' records |
| `meta` | made per backup | `manifest.json` (every file's path, size, mode, sha256), the hub config file, the SOUL file (`chat.soulFile`) when it lives outside the backed-up folders, and `unstable.json` (the earlier snapshots' lists of files that changed while they were taken) |

Not backed up: `<dataDir>/logs`, `<dataDir>/dev-auth-token` (a new one is made at every
start), temp folders, the backup state folder and the repository key (keep a copy of the
key somewhere safe: without it no backup can be read). A restore says so in its report.
The hub config and SOUL file come back into `<stateDir>/restored/`; the restore command
offers to put them where the hub config says they go, and does so only when the owner
types `put back` (the file there is kept beside it as `<file>.replaced-<time>`). Otherwise
they stay there to compare, and the report says so.

**Symbolic-link folders.** A backed-up folder that is itself a symbolic link (memory moved
to another disk and linked back) is backed up, and restored, as the folder it points at:
the real contents, never the link. Links inside the folders stay links, and a restore
refuses them (health says to replace them with the files they point at).

**Hard links.** A file with more than one name is flagged in the manifest (`links`) and
counted in the backup run (`hardLinks`). restic restores such a pair as a pair; a restore
and the restore-proof turn each name into its own copy (same bytes and mode) before
checking it, so hard links never block a restore.

**Nothing in plain text in the state folder.** The manifest (file names), the config copy
and the SOUL copy are staged in `<stateDir>/meta/` only for the engine to read, and the
folder is removed as soon as the snapshot is taken (or failed), and at hub start when a
crash left it. What stays is sha256 of
paths, ids, times and counts.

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
  knows the deletion (D3). The pending backup is noted in `<stateDir>/after-delete-pending`
  (a time only) until a backup started after every noted deletion succeeds; one still pending when
  the hub stops runs first at the next start.
- **Busy:** a scheduled backup or restore-proof that finds another operation running tries
  again with back-off (1, 2, 5, 10, 20, 30, 60, 120, 180 minutes: the same day).
- **Retention:** `keep` (default last 5, 7 daily, 4 weekly, 12 monthly), applied after each
  backup with the engine's forget/prune (D2).
- **Manual:** `POST /api/backup/run`, `POST /api/backup/proof` (owner only).

## The restore-proof

Every backup takes the manifest twice: before the snapshot (it goes into the snapshot's
`meta`) and after. Files that differ between the two changed while the backup ran (a
journal line appended); the hub keeps their sha256-of-path (never the path) in
`<stateDir>/snapshots/<id>.json`, and each later snapshot carries those lists in its
`meta/unstable.json`, so a machine that lost the state folder can still check every
snapshot but the newest fully.

The restore-proof (scheduled, or `POST /api/backup/proof`) restores the newest snapshot into
`<stateDir>/proof-scratch/`, puts it through the same staged-tree checks a real restore runs
(hard links become copies; a symbolic link or special file fails the proof, code
`symbolic-link` / `special-file`, as it would refuse a restore), checks every file against
the manifest it carries (bytes by sha256, size, mode; links by target; folders by mode),
checks that snapshot's unstable files by their schema where the hub has a rule (journals,
`devices.json`, run records, tombstones, service records) and skips the rest, and removes
the scratch folder. A proof passes only for a snapshot a restore would take. The result (`passed`/`failed`, counts, a code) goes
into the status file and `/health` (component `backup`, in plain words: "the last
restore-proof failed: 3 file(s) did not come back as they were"). A damaged repository is
caught here (the contract makes the engine refuse to restore damaged data as good).

**Read-only folders, and cleaning up.** A restored folder keeps its mode, so a read-only
folder (0555) in the data comes back read-only in the scratch and staging folders too, where
a hub that is not root could not remove it. Every tree Nova made is removed by one helper
(`removeTree` in `core/backup/folders.ts`): it makes that tree's own folders writable first,
never follows a link, and changes nothing outside the tree. While carriers work on a staged
tree and it is moved into place, its folders are writable; each gets the mode it was backed up
with before it goes live. Cleaning up never throws and never hides what happened: plain text
that could not be removed is logged, makes `/health` degraded and is in the status file
(`leftovers`: which folder, no path) until it is gone; the hub starts, backs up and restores
meanwhile.

### Health: every way backups can stop protecting you

`/health` (component `backup`), `health` in `GET /api/backup` and the status file come from the
same state; the recovery page reads the status file (`repository.state`, `lastBackup`,
`lastProof`, `proofStaleAt`) and works out "overdue" from its times. No message or log names
where the repository is.

| What happened | `/health` | How soon, and how it clears |
|---|---|---|
| Backups not set up (no `backup` config) | no `backup` component | - |
| restic missing or too old | degraded: "nothing is being backed up: restic ... is not installed", or why, and how to install it | at start |
| the backup disk is full (less than 256 MiB free after a failed backup) | degraded: "the backup disk is full, so nothing is being backed up: make room on it ..."; the backup reply says the same | each backup |
| Never ran | degraded: "no backup has been made yet" | at start; the first backup |
| The last backup failed (full disk, any engine error) | degraded: "the last backup failed (code)" | at that backup; the next good one |
| A data folder is missing | degraded: "... source-missing: a data folder is not there; is its disk connected?" | as above |
| Backup overdue (hub off at night, a timer or the engine stuck) | degraded: "the last backup is N hours old" | 26 hours after the last good one |
| Repository gone | degraded: "the backup repository is not there ... is the backup disk connected?" | at start, at a backup or proof, else within 15 minutes; back: within a minute, and the backup and proof that failed meanwhile are run |
| Repository unreachable, or listing it fails | degraded: "cannot be reached ..." | as above |
| Wrong key | degraded: "the backup key does not open the backup repository ..." | as above |
| Repository damaged where opening or listing shows it | degraded: "the backup repository is damaged ..." | as above |
| Another repository in its place | degraded: "another backup repository is in the place ..." | as above, or `--use-repository` |
| Emptied, or an older copy | degraded: "no longer holds the newest backups ..." | as above, or `--use-repository` |
| A new repository was made (first start, or a wiped state folder) | a note for 7 days, also while healthy: "a new backup repository was made on ..." | by itself |
| The last proof failed (damage, a link, a special file, could not run) | degraded: "the last restore-proof failed: ..." | the next proof that passes |
| Proof overdue | degraded: "no restore-proof has passed for N hours" | 48 hours after the last |
| The hub runs without its data while the repository holds backups of it | degraded: is its disk connected? else the newest of them | at start: the data is back; a restore of one of them; or `--use-repository` |
| The data is back, the newest backups were made without it | degraded, naming the newest of the data | the next backup |
| Not proven yet | healthy, with a note | the next proof |
| Clock moved back | degraded: "... dated in the future: the clock was moved back ..." | the next backup and proof, or the clock set right |
| The status file cannot be saved (state disk full) | degraded: "the backup status file cannot be saved ..." | the next save |
| A symbolic link in the data | degraded: "... replace them with the files they point at" | the next backup |
| Plain text Nova could not remove | degraded, naming the folder | once it is gone |
| A restore's kept folders | healthy, with a note | `--remove-replaced` |

Not seen by health: damage in an older snapshot, until `verify()` is scheduled (Deferred);
retention that fails (logged; a disk it fills fails the backup); a hub that is down altogether
(the recovery page).

### A hub that starts without its data

A hub whose data is gone, or on a disk that is not connected, starts all the same, empty, on the same
repository, and from then on the newest backup is the empty hub's. Every hub makes its own key with its
data, so the key in place says whose data is in place (`core/backup/empty.ts`):

- A hub that starts with neither its key nor its memory or chat folder makes a new key. Right then, its
  fingerprint (of the public part) goes to `empty-hub.json` in the state folder. A start that fails
  before that (a mount point that cannot be written) leaves no trace.
- At each start the key in place decides. Listed there: the hub runs without its data, and
  `startedEmpty` is in the status. Any other key: the data is in place (its disk is back, the folder or
  `dataDir` was put right, or it was restored), and the warning ends by itself. The list stays, so the
  same empty hub is known again if the disk goes away once more. A restore decides the same way, so
  restoring an empty hub's backup does not end it.
- The first look at the repository counts what is there (`earlier`, `newest`). With none, it is a
  first start, and nothing is said. Later on, `newest` is the newest backup of the data: each backup made with
  the data in place moves it on.

While the hub runs without its data, health is degraded: connect the disk and start again; only if the
data is gone, restore `newest`. The page says so first, and the restore command warns before it restores
a later one. `--use-repository` and the word `use` keep the hub as it is; its key is new, so each machine
is then paired again (`novad unpair --forget`, then pair), which the command and the page say.

Once the data is back, the repository's newest backups are still the empty hub's until the next backup:
`startedEmpty.over` (another hub's backups in the same repository do not bring it back). Health and the page say that no backup has been made since, and the page's steps name
`newest`. What the empty hub collected stays where it was and is not merged in.

**Retention removes nothing** while the hub runs without its data, until the data is backed up again,
and for a week after it came back: with `keep.last: 5`, five backups made the same day could otherwise
remove the last real one.

Known limits: only the memory folder (or only the chat folder) gone, with the hub's key in place, is not
seen, nor is a data folder that is there but empty while the key is; a state folder that is lost while the
empty hub's data stays forgets which hub was empty.

A restore on a wiped machine writes a status file where none was. It is marked `restoreOnly` until
a hub starts, and holds only what the restore listed.

### The repository is never replaced by itself

`core/backup/repository.ts`. Only `init()` creates a repository (port), and the hub calls it only
until the first snapshot is known. From then on `<stateDir>/repository.json` holds the repository's own id
(`open()`) and its newest snapshot; that file lost, the status file or `snapshots/` still say
that backups were made. The hub looks at the repository at start, before every backup and
proof, and every 15 minutes (every minute while it cannot be used).

- *Another repository:* another id. *Emptied or an older copy:* the newest snapshot last seen is
  gone and no later one is there. Retention always keeps the newest one, so neither this hub's
  retention nor another hub's on the same repository raises this. Removing the newest snapshot
  by hand does, and so can another hub whose clock is behind.
- Nothing is backed up to such a repository: one backup later it would look right.
- **Starting over** is `npm run hub:restore -- --use-repository`, with the hub stopped. None there:
  it asks whether the disk is connected and makes a new one when the owner types `new`. Another
  or an older one there: it says what that one holds and takes it up when the owner types `use`.
  What the status said of earlier backups goes, so nothing looks backed up until it is.
- The restore command never makes one, and says before it asks when the repository is another
  one or lost its newest backups.
- **A wiped state folder** knows nothing of earlier backups. The first start takes up the repository
  that is there. With the backup disk absent, it makes a new one in its place (it cannot be told from a first
  run), and health says so for a week. Once the disk is back it is another repository than the one
  in use: degraded, and `--use-repository` takes it up. A restore on a wiped machine notes the
  repository it read.

An engine's error never reaches a log, the API or the status file in the engine's own
words (they can name the repository, whose location can hold a credential): the hub
answers a fixed message for the error's code (`engineError` in `core/backup/service.ts`).

## How restore works

`npm run hub:restore -- --config <hub config> [--snapshot <id>] [--list] [--accept-unverified] [--accept-unread-newer]`,
on the hub machine, with the hub stopped. Also: `--recover` (after an interrupted restore),
`--clear-lock` (a lock whose holder is not running), `--remove-replaced` (D4),
`--use-repository` (see "The repository is never replaced by itself"). Every mode
but `--list` takes the data lock and refuses while a restore is interrupted, except
`--recover`, which is the way out.

1. **One lock.** `<stateDir>/data.lock` (`core/backup/lock.ts`) has one holder: the hub,
   from before it opens any store until it closes (a running backup gets up to 20 s to end
   first; past that the lock stays until it ends or the process is gone), or a restore, for all of it. It is taken
   with an exclusive create (the full lock file is hard-linked into place, so two takers
   can never both win), and names its holder and where it runs: pid, start time, boot id,
   machine id, host name, pid namespace, container id. A restore refuses while the hub
   holds it ("The hub is running. Stop it first."); the hub refuses to start while a
   restore holds it. A holder is provably dead only when this machine (same machine id)
   restarted since, or, in this very pid space (same host, pid namespace, container and
   boot), no process has its pid or that pid is another program now. A holder in another
   container, pid namespace or machine cannot be proven dead and is never taken over. A
   dead hub's lock is taken over by one elected process (`data.lock.takeover-*`, named by the
   lock being replaced, so a dead taker's file is never removed to make room), and the log says so; a dead restore's lock means a
   restore was interrupted (step 6) if it had begun to move folders, and is taken over
   otherwise. `--clear-lock` removes a dead holder's lock; one whose
   holder cannot be checked, or that does not say who holds it (or a takeover left half way
   elsewhere), only after it shows what
   is known (holder, host, container; or the file's size, time and owner) and the owner
   types `clear`. There is no restore route in the hub API.
2. **Typed word.** The command says what it will replace and from when, and goes on only
   when the owner types `restore` (spec 10, top approval tier). Before that it counts the
   background runs the backup holds unfinished: they carry on when the hub starts, also those
   the owner stopped since. Ctrl-C up to the first folder
   being moved leaves nothing behind (no lock, no staging). Before asking, it refuses a folder
   it could not replace: a link that points nowhere, a mount point (it cannot be renamed), or a folder with
   something mounted inside it, also a folder of the same disk (`mount --bind`): that would move
   away with it. It names the mount; unmount it, restore, mount it again. Checked again right
   before the first folder moves. Being signed in to the hub
   machine's shell is the owner's authority, as for `novad pair`; no new auth.
3. **Staged and checked.** The snapshot (default: newest) is restored into a staging folder
   in the state folder. Hard links become separate copies; it goes no further when it holds
   a symbolic link or a special file: a snapshot is data from outside, and a link could
   carry a later write out of the data folder (the port also makes the engine refuse a
   snapshot entry with `..` or under a link). Then every file is checked against the
   manifest inside the snapshot. Files that changed while it was taken (known from the
   state folder, or from a later snapshot's `meta/unstable.json`) are checked by their
   schema; every other file byte for byte. On a new machine that lost the state folder and
   restores the newest snapshot, which nothing later describes, a file the hub rewrites in
   place (`devices.json`, a journal, a run record) that differs is checked by its schema
   too, so the common disaster path needs no flag; a memory or message file that differs,
   or no manifest, refuses the restore unless the owner passes `--accept-unverified`; the
   report and the status file then say how many files differ.
4. **Deletion wins (ADR 0001), and stays won.** Deletions newer than the snapshot are
   carried in before anything goes live, by each store's carrier. Newer knowledge = the
   deletion records of EVERY snapshot newer than the one restored (oldest first), then the
   folder being replaced, if it is still there. The records are content-free (tombstones,
   journal lines, `devices.json`), and only their paths are restored from each snapshot
   (the port's `paths`; a path a snapshot does not hold restores nothing), so reading many
   is cheap. A newer snapshot can be another hub's: the disk was lost, the hub set up again
   with the same config and backed up once before this restore; the snapshots before it
   still hold the deletions. A newer snapshot that cannot be read (an engine error, a link
   where its records are) refuses the restore, code `newer-unread`: it could hold a
   deletion. The owner can go on with `--accept-unread-newer`; the report and the status
   file (`unreadNewerSnapshots`) then say that deletions recorded only there may have come
   back. The report never says "stays deleted" for what it could not read.

   **A record that is there and cannot be read** (emptied, damaged, no permission, a link) is
   not the same as one that is not there (a wiped disk: nothing to read, nothing refused).
   - A memory's tombstone names its memory, so one that cannot be read is carried by its file
     name (one that is gone, while that folder's journal holds the request to delete and nothing
     says the memory is live again, is carried the same way): the memory stays hidden after the restore, as it is in the live store (memory port),
     and the report says how many. It might be a removal by hand (D6) or a delete; nobody can
     tell, so it stays hidden, and nothing of it is removed. A later
     backup or folder that serves the memory again (the owner un-hid it) settles it.
   - Anything else: `devices.json`, the `.tombstones/` folder itself, `.deleting/`, a journal
     file or folder, a chat journal file with nothing in it (Nova makes one with its first line:
     it was emptied, or a crash lost that line), a chat journal line that could have been a deletion (one torn by a crash
     whose start still says it was something else is fine). A newer backup holding such a record
     counts as not read; so does a folder there now. The restore refuses, names the folder or
     backup and the file, and goes on with `--accept-unread-newer`, which lists exactly what
     cannot be read and asks the owner to type `accept`: what can be read is carried,
     the report says what could not (`unreadFolders`), and to check.
     *Example:* the disk filled up and `devices.json` is empty; the hub does not start. The
     restore says "deletion records in the devices folder there now cannot be read
     (devices.json)". You never unpaired a machine: run it again with the flag.

   **Limit: a hub that ran without its tombstones.** If `.tombstones/` is lost and the hub then
   starts, it notes each deleted memory as removed by hand (its file is missing), and a restore
   cannot tell it from one: it comes back (D6).

   **Limit: a snapshot retention removed is not read.** For one hub that loses nothing: what
   a snapshot recorded is in every later one. A hub set up again from nothing on the same
   repository, without restoring, breaks that: its snapshots do not hold the old hub's
   deletions, and its retention can remove the old hub's last snapshot and keep an earlier
   one. *Example:* the old hub backs up Monday, you delete a memory Tuesday, its last backup
   is Tuesday; the disk dies and a fresh hub backs up Tuesday evening. Keeping one backup a
   day keeps Monday's and the fresh hub's, so restoring Monday's brings the memory back.
   The report says "N of N newer backup(s) still kept" and that removed ones are not read.
   To avoid it: restore before the fresh hub backs up, or give it a new repository.
   - Memory (`core/memory/restore-deletions.ts`): a deletion the owner or an agent asked for
     goes into the restored `.tombstones/` (also replacing a weaker removed-on-disk or
     unfinished one there), as
     unfinished, with every path the restored tree itself knew for the record (never a path only a newer
     backup had for it: here that can be a note of the owner's), and the memory
     store is opened on the restored tree to finish it with its own rules: the record's
     file wherever it sits, copies (`<id>.*.md`), conflict copies, a linked file renamed
     and broken by hand. The deleted content is not in the data folder after the restore,
     nor in any later backup. The deletion's journal lines (ids only) are carried into the
     restored journal, once per memory and kind (the store writes its own
     `memory.deleted` when it finishes a carried deletion; that line is not carried twice).
   - Memory removed by hand: a memory whose file was removed from the folder (by the owner, an
     editor or a sync peer) after the snapshot comes back with it, and stays (D6). Nobody asked
     Nova to delete it, so the removal is not final (the memory port), and a backup is the way
     back from an accident. Its tombstone and journal lines are not carried. A snapshot taken
     while the file was absent does not hold it. The report says how many came back ("1 memory
     file(s) that had been removed by hand ... came back") and that deleting one in Nova makes
     it final; they are not in the "stay deleted" count. A file removed while
     the hub was stopped left no record, so it comes back uncounted; the command says before it
     asks that files removed by hand come back. A delete in Nova always wins, whether
     the file was also removed by hand before it or after.
   - Chat (`core/chat/restore-deletions.ts`): the messages newer journals record as
     `message.deleted` are left out, and those journal lines are carried into the restored
     journal, so the next backup still knows the deletion and a later restore of the same
     old snapshot drops them again.
   - Devices (`core/devices/restore-deletions.ts`): the registry records every unpairing in
     `devices.json` (`unpaired`: device id, key fingerprint, time). Every record in newer
     knowledge is carried into the restored registry, and every device it covers (the same
     device id or the same key fingerprint, paired before the unpairing) is dropped. The
     records are read whatever hub key the newer registry has: a restore onto a fresh hub
     with the same config brings back the snapshot's hub key, and a newer snapshot can be
     of a hub set up again, so "the same hub" is not relied on. An unpaired key stays
     unpaired on any hub restored from these backups; a machine paired again after its
     unpairing is a new pairing and stays. A snapshot from before any pairing gets a
     `devices.json` holding just the records. The registry also never loads a device a record
     covers.
   - Agents: no carrier. A finished run is removed only by retention, which removes a
     restored run again at the runtime's next housekeeping once it is past the window.
   - The report says how many: "1 memory(ies) in that backup were deleted later; they stay
     deleted." A deletion made after the last backup on a machine whose disk is then lost
     is gone with that disk; D3 narrows that window to a minute.
   A second `DELETE` of a memory whose files came back some other way (a sync tool, a copy
   put back by hand) removes them for real; they are never served meanwhile.
5. **Two renames per source, journaled.** Each source goes live by itself: the staged copy
   is moved (on another file system, copied) next to its place, then the live folder is
   renamed to `<folder>.replaced-<time>` (D4), then the staged copy to the live name. Each
   step is written to `<stateDir>/restore-in-progress.json` (fsynced) before it is done.
   If a step fails, every folder already moved is put back. Putting back never removes a
   copy unless the other one is verified in place: if the folder a restore replaced is gone
   (removed by hand), the restored copy is put in place instead, and that is said.
6. **A crash mid-restore.** The journal of steps stays. The hub does not start while it is
   there ("a restore was interrupted ... npm run hub:restore -- --recover"). `--recover`
   puts back every folder the restore had moved (or, when every folder was already in
   place, finishes it), removes its staging and `.<folder>.restoring-*` leftovers, and
   records the outcome. It reports what it did per folder ("memory: put back as it was";
   "memory: the folder it replaced is gone; the restored copy was put in place").
   When that journal itself cannot be read, nothing says what was moved: `--recover` lists each
   folder and the copies beside it, and sets the journal aside (kept in the state folder) when
   the owner types `clear`; never while a folder is missing and a copy of it is there, which is
   to be renamed into place first.
   When the interrupted restore's lock cannot be checked (another container or machine, an
   unreadable file), `--recover` shows what is known of it and goes on when the owner types
   `clear`; never while its holder is known to run.
   `--remove-replaced` and `--clear-lock` refuse while the journal of steps is there: a
   `.replaced-` folder may be the only copy of the data until it is put back. Leftovers of a crash are also removed by the next restore or hub
   start once it holds the lock.
   **Never through a mount.** Removing a tree (`removeTree`: replaced folders, `.restoring-`
   copies, staging, proof-scratch, meta) stops before it changes anything when something is
   mounted at it or in it: by the machine's mount list (`/proc/self/mountinfo`, which shows a
   bind mount of the same disk) and by device, the list read again right before the removal.
   Where there is no list (not Linux), `.replaced-` and `.restoring-` folders, which are or may
   have been live data, are not removed and are said; trees that only ever were in the state
   folder are. `--remove-replaced` leaves such a folder whole, says what is mounted where, and
   removes the others; `--recover` changes nothing until it is unmounted.
7. **Config and SOUL.** The snapshot's hub config and SOUL file are saved to
   `<stateDir>/restored/`. When one is the same as the file in place, the report says so.
   When it differs, the command offers to put it where the hub config says it goes
   (`configFile`, `chat.soulFile`) and does so only when the owner types `put back`, the
   file there kept as `<file>.replaced-<time>`, readable or not (when that fails half way it is
   put back, or the command says where it is); otherwise it stays in `restored/` and the
   report says so. The status file records which (`hubConfig`, `soulFile`: `put-back`,
   `kept`, `same`).
8. **Devices keep their keys.** The hub's key pair and the paired devices come back as they
   were (0600 kept), so every novad still trusts the hub it pinned and is still known.
   After the restart the existing `predates-restart` rule refuses requests stamped before
   it. Pairings in progress were never stored, so they are simply gone.

## The recovery page

Served by **novad on the hub machine** (`GET /recovery` on novad's local status address), so
it is there when the hub process is down or its data is gone. `novad run --backup-status
<file>` serves it beside `/health`; `novad recovery --backup-status <file>` serves only it and
needs no pairing (for a hub machine whose novad state is gone too). Plain semantic HTML with
the design system's tokens and styles inlined (it must not depend on the console or the hub);
`npm run sync:recovery-css` brings the copies up to date. No script.

**What it goes by.** It asks the hub nothing when it is opened:

- `<stateDir>/backup-status.json`, which the hub writes after every backup, proof and restore;
- `data.lock` and `restore-in-progress.json` beside it, judged as `core/backup/lock.ts` does
  (pid, start time, boot, host), so a hub that starts, a restore that runs and one that was cut
  off are told apart even when nothing could be written to the status file;
- novad's own last heartbeat to the hub (none with `novad recovery`).

**What it says.** One notice at the top: the one thing to do first. When that is about the hub,
a backup problem has its own notice under Backups. The order of the backup problems is the
order of the health table above, worked out from the file and the time alone.

| State | The page says | Next command |
|---|---|---|
| Hub answers, backups current | Answering; no notice | - |
| Hub starting (holds its data for under 3 minutes, no answer yet) | "The hub is starting." | - |
| Hub hung (holds its data, does not answer) | "Stop it, and start it again the way you usually do", how to end its process if it does not end, and not to restore | - |
| Hub down | check the data's disk first; if the data is gone, restore, do not start ("it would start empty"); otherwise start it the usual way | - |
| Hub answers without holding its data's lock | "The hub runs without backups" (first "Just stopped", until it answers again) | - |
| Another key answers while the hub's lock is held | another hub, or another program: check the disk, or restore; if this hub is meant, pair this machine again | `novad unpair --forget` |
| Something else answers (or a proxy answers 502-504) and no hub runs | as a hub that is not running | none |
| The hub runs without its data, backups of it are there | is the disk connected? If not, connect it and start again; only if the data is gone, the newest of them | `--snapshot <that one>` |
| Its data is back, not backed up since | the newest backup of it; not critical | none (the steps name that one) |
| Wiped machine, a restore failed or was cancelled | "Finish it ... before you start the hub" | the restore |
| Wiped machine, restored | "Your data was restored. Start the hub" | - |
| A put-back did not finish | look at the folders before starting the hub | - |
| A restore runs | "Leave it to finish; then start the hub." | - |
| A restore was interrupted | "so the hub does not start. Put back what it had moved" | `--recover` |
| The lock cannot be read or checked | "A lock ... does not say who holds it, so the hub does not start." | `--clear-lock` |
| Something else answers at the hub's address | "not with the hub's key" | - |
| No engine | "Nothing is being backed up: ... no backup engine is installed." | - |
| Repository missing | "Is the backup disk connected?" first; starting over only if it is gone for good | `--use-repository` |
| Repository changed or older | is it the right disk? If so (a wiped hub that started without it), restore first, then take it up | `--use-repository` |
| Repository unreachable, damaged, wrong key | what to check or put back | - |
| Backup failed, too old, or dated in the future | why, and that anything newer is not backed up | - |
| Proof failed or overdue | "did not pass its test restore" / "nothing has shown lately that your backups can be restored" | - |
| Plain copies left behind | where (no path), and to remove them by hand | - |
| Folders a restore replaced | how many, how old, that deleting does not reach them | `--remove-replaced`, hub stopped |
| Last restore refused | why, and that nothing changed; `--accept-...` only in words, as the last resort | the restore again |
| No status file | never set up, or a disk not connected, or the data is gone: check the disk, then restore before starting the hub | the restore |
| Status file damaged or cut short | "how your backups stand is not known" | - |
| Status file over 2 hours old while the hub runs | "has not saved how the backups stand since ..." | - |
| Status file from a newer Nova | "something may be wrong that is not shown here. Update novad" | - |

Only a hub known to run, with a status file less than 2 hours old that this novad knows all of,
lets any row show as fine. A value outside the format is refused, never shown. Every restore
command carries `--config HUB_CONFIG`: without it, the development config would be used. To
tell the owner which waiver could help, a refused restore's status code is now `unverified`
(`--accept-unverified` would let it through) or `mismatch` (it would not);
`put-back-incomplete` is a put-back that did not finish.

It never prints a command to start the hub: today's hub needs options the page cannot know, and
"the way you usually do" has them. It does not reload by itself (that loses the place and the
selected command); it says when it was read and has a "Check again" link. After two minutes
open it says that was a while ago and no dot shows as fine any more (a CSS timer, no script).

**Who can see it.** There is no sign-in (it must work when the hub, which holds sign-in, is
down), so reach is the guard: both ends of a connection must be this machine or the tailnet,
and the name asked for must be one of this machine's (against DNS rebinding). Anyone on the
tailnet who can reach novad's port can read: whether the hub runs and its process id when it hangs; the times, counts and sizes
of backups, tests and restores; whether the backup disk is there; the id of a backup whose
restore was refused, or that should be restored; the kinds of folders left behind. Never content, file names in
the data, the repository's location, a full path, a key or a token. They can change nothing:
starting a restore stays at the hub machine's shell (D5). By default novad listens on loopback,
where only the hub machine itself can read it.

Screenshots at phone and desktop, light and dark: `docs/plans/screenshots/recovery-page/`.

## Contracts

- `contracts/ports/backup.port.ts` 1.0.0 (new): `init`, `backup`, `snapshots`, `restore`
  (with `sources`/`paths` subsets), `verify`, `forget` (optional capability
  `backup.forget`), `health`. Guarantees in the file; suite `tests/contract/backup/`
  (16 cases, among them "never shows the repository's location" and "refuses a malicious
  snapshot": its fixture plants raw snapshots) + 16 broken variants. Additive: no ADR
  needed.
- `contracts/schemas/backup-status.schema.json` 1.0.0 (new): the status file novad reads.
- Reference engine: `tests/contract/backup/reference-repo.ts` (test only, AES-256-GCM,
  content-addressed). The real engine is restic, `adapters/backup-restic/`.

## Decision items for the owner

Each has a default in the code; most are one config line to change.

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
  *Catch:* deleting a memory or a message does not reach a kept folder, so `/health`, the
  status file and the recovery page say the folders are there and how old they are, and
  `npm run hub:restore -- --remove-replaced` removes them (after you type `remove`).
- **D5. May a restore be started from the recovery page?** Default: no; the page shows the
  command, and the restore runs from the hub machine's shell after you type `restore`.
  *Example:* from your phone over the tailnet you can see "last backup 03:00, proof passed"
  but cannot start a restore. Allowing it would need the page to check your sign-in while
  the hub (which holds sign-in) is down, which is new auth the spec does not ask for.
- **D6. Should a restore bring back memory files you removed by hand?** Default: yes, because
  the same removal can be an accident or a sync peer's doing, and a backup is the way back.
  *Example (an accident):* a mistake on the laptop empties the `personal` memory folder and
  Syncthing removes the same files on the hub. Restoring last night's backup brings them all
  back; with "no", none would. *Example (on purpose):* you remove a memory's file in the file
  manager on Monday and restore Sunday's backup on Wednesday. That memory returns, the report
  says so, and it stays until you delete it in Nova, which is final.
  Nothing is lost either way: the backup still holds the file. Reversible: a change in the
  memory carrier, not a config line.

- **D7. Where is the copy of the backup key kept?** Without the key no backup opens, so a copy
  must be somewhere other than the hub. *Default:* you copy it into your password manager by
  hand when you turn backups on (`adapters/backup-restic/README.md`, step 3); Nova cannot check
  it. *Example:* the hub is stolen; with the copy, a new machine and the backup disk bring
  everything back, without it nothing does. *Other ways:* on paper; later, fetched from the vault.
  Reversible: restic can add and change keys.

## Deferred

- `restic check --read-data` on a schedule (the port's `verify()`); today the proof checks
  the newest snapshot's bytes, not the whole repository's.
- Deletions made by in-process callers (agents) trigger the after-delete backup only through
  the API today; they are in the next nightly backup.
- Hub-up recovery mode (restore without stopping the process): not needed while restore is
  a shell command.
