# core/backup

Nova's side of backups ("Backups & restore" in `docs/spec/13-build-vs-integrate-map-v3.md`).
The engine is a `BackupPort` adapter (`contracts/ports/backup.port.ts`; restic, Track B's
`adapters/backup-restic/`). Design and decision items: `docs/plans/phase1-backup-restore.md`.

| File | What |
|---|---|
| `service.ts` | `BackupService`: back up now (manifest twice, snapshot, retention), the restore-proof, the nightly schedule, the after-delete backup, `/health` component `backup`, the status file. One operation at a time. |
| `restore.ts` | `restoreFromBackup()`: hub stopped, stage, check against the manifest, carry newer deletions in, swap each source in atomically, keep what it replaced. |
| `manifest.ts` | The manifest (every file's path, size, mode, sha256) that goes inside each snapshot, unstable paths, and the tree check. |
| `schedule.ts` | Next wall-clock time in a time zone (DST-safe). |
| `state.ts` | The state folder: `backup-status.json` (read by novad's recovery page), per-snapshot unstable keys, `hub.lock`. |

The deletion carriers live with their stores: `core/memory/restore-deletions.ts`
(tombstones) and `core/chat/restore-deletions.ts` (`message.deleted` journal lines). The
composition root (`core/hub/composition-root/backup.ts`) names the sources, checks the key
file and wires the engine; `npm run hub:restore` is `composition-root/restore.ts`.

Rules kept here:

- Logs, errors and the status file carry codes, ids and counts, never a path (paths can be
  names the owner typed), the repository location (a remote's can hold a credential) or
  the key. The manifest holds paths, so it exists only inside the encrypted snapshot.
- A deleted memory or message never comes back from an older snapshot (ADR 0001).
- A restore never runs while the hub runs, never overwrites the running config, and never
  throws away the data it replaces.
