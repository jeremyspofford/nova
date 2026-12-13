# core/backup

Nova's side of backups ("Backups & restore" in `docs/spec/13-build-vs-integrate-map-v3.md`).
The engine is a `BackupPort` adapter (`contracts/ports/backup.port.ts`; restic,
`adapters/backup-restic/`, whose README is how to turn backups on). Design and decision items: `docs/plans/phase1-backup-restore.md`.

| File | What |
|---|---|
| `service.ts` | `BackupService`: back up now (manifest twice, snapshot, retention), the restore-proof, the nightly schedule, the after-delete backup, `/health` component `backup`, the status file. One operation at a time. |
| `restore.ts` | `restoreFromBackup()`: under the data lock, stage and prepare (hard links to copies, refuse links), read the deletion records of every newer snapshot and of the folders being replaced (refuse if any cannot be read, unless `--accept-unread-newer` and the owner, shown which, types `accept`), check against the manifest (schema for files the hub rewrites; `--accept-unverified`), carry newer deletions in, swap each source in with two journaled renames, keep what it replaced. `recoverInterruptedRestore()` (`--recover`; never removes a copy unless the other is in place). `putBackRestoredFile()` for the config and SOUL file. |
| `repository.ts` | Which repository the backups go to, and whether the one there now is it: never made anew once backups were made, never backed up to when it is another one (`--use-repository`). |
| `lock.ts` | `data.lock`: one holder (the hub or a restore), exclusive create, holder pid + start time + boot id + machine id + host + pid namespace + container; dead hub locks taken over only when death is provable from here, by one elected process; `--clear-lock`. Neither while a backup program the dead holder started may still run: the engine's run records (`BackupEngineRun`, one per process in `engine-runs/` in the state folder; records of an earlier boot, and unreadable ones older than it, do not count) and a cancelled restore's `restore-engine-running.json`. A record from another pid namespace (a container that was restarted) holds until it is removed by hand. |
| `folders.ts` | Removing trees Nova made (`removeTree`: read-only folders too, links never followed, never through a mount, never throws), placing staged trees with their modes, replaced folders (D4), crash leftovers, symlinked source roots resolved, `prepareStagedTree` (hard links to copies, then no symbolic link or special file), shared by a restore and the restore-proof. |
| `manifest.ts` | The manifest (every file's path, size, mode, sha256) that goes inside each snapshot, unstable paths, and the tree check. |
| `schedule.ts` | Next wall-clock time in a time zone (DST-safe). |
| `state.ts` | The state folder: `backup-status.json` (read by novad's recovery page), per-snapshot unstable keys, `restore-in-progress.json`, durable writes. |

The deletion carriers live with their stores: `core/memory/restore-deletions.ts`
(tombstones, files removed by the store itself, journal lines), `core/chat/restore-deletions.ts`
(`message.deleted` journal lines, carried into the restored journal) and
`core/devices/restore-deletions.ts` (unpairing records: device id and key fingerprint,
whatever the hub key). Each reads many newer roots, oldest first. The
composition root (`core/hub/composition-root/backup.ts`) names the sources, checks the key
file and wires the engine; `npm run hub:restore` is `composition-root/restore.ts`.

Rules kept here:

- Logs, errors and the status file carry codes, ids and counts, never a path (paths can be
  names the owner typed), the repository location (a remote's can hold a credential) or
  the key. The manifest holds paths, so it exists only inside the encrypted snapshot (its
  staging folder is removed after each backup).
- A deleted memory or message never comes back from an older snapshot (ADR 0001), and the
  deletion a restore carries in is in every later backup too.
- A restore never runs while the hub runs (and the hub never starts while a restore runs or
  after one was interrupted), never overwrites the running config, and never throws away
  the data it replaces.
- An engine's error is passed on as a fixed message for its code (`engineError`).
