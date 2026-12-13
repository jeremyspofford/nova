# backup-restic

Nova's backups, made by [restic](https://restic.net): encrypted, every night, into a folder you choose.

| | |
|---|---|
| Port | `contracts/ports/backup.port.ts` |
| Contract version | 1.0.0 |
| Program wrapped | restic 0.20.0 or newer (0.20.0 is what is tested) |
| Licence | BSD-2-Clause |
| Contract suite | `tests/contract/backup/` (wired in `restic.test.ts`) |

## Turning it on

On the hub machine:

1. **Install restic** (no root needed; it goes in `~/.local/share/nova-restic/`):

   ```sh
   npm run restic:install
   ```

2. **Make the key.** Every backup is locked with it. This refuses to replace one that is there:

   ```sh
   (umask 077; mkdir -p ~/.config/nova; set -C; head -c 24 /dev/urandom | base64 > ~/.config/nova/backup-key)
   ```

3. **Copy the key to your password manager, now.** Show it with `cat ~/.config/nova/backup-key`. If the hub machine dies and this file was the only copy, **no backup can ever be opened again**, by you or anyone. Nova cannot check that you did this.

4. **Add this to your hub config**, with full paths (`~` does not work here), and restart the hub:

   ```json
   "backup": {
     "repository": "/mnt/backup/nova",
     "passwordFile": "/home/you/.config/nova/backup-key"
   }
   ```

   `repository` is the folder for the backups. Put it on another disk: one on the hub's own disk is lost with that disk. The hub makes the folder at its first start, so connect the disk first.

5. **Check it.** `GET /health` shows `backup`. It reads "no backup has been made yet" until the first one, at 03:00. A test restore follows at 03:30.

Times, how long backups are kept and other settings: `core/hub/composition-root/config.ts`.

## What is backed up

Your memories, chats, background-agent records, paired machines (with the hub's own key), installed services, the hub config and the SOUL file. Not the logs, the sign-in token, or the backup key.

## Restoring

Stop the hub, then:

```sh
npm run hub:restore -- --config <your hub config> --list     # which backups there are
npm run hub:restore -- --config <your hub config>            # the newest, or add --snapshot <id>
```

It says what it will replace and waits for you to type `restore`. What it replaces is kept beside it.

**On a new machine:** install Nova and do step 1. Save the key from your password manager as `~/.config/nova/backup-key` (then `chmod 600` it). Connect the backup disk, write the hub config with the same `backup` settings, and restore **before** you start the hub.

**Without Nova:** any restic can read the backups, with the key. `npm run restic:install` does not put restic on your PATH, so the commands here name it by its full path (on a machine without Nova, use any restic 0.20.0 or newer instead). This puts the files in a new folder, under their old full paths:

```sh
~/.local/share/nova-restic/0.20.0/restic -r /mnt/backup/nova --password-file ~/.config/nova/backup-key snapshots
~/.local/share/nova-restic/0.20.0/restic -r /mnt/backup/nova --password-file ~/.config/nova/backup-key restore <id> --target ~/nova-restored
```

**Careful:** a backup holds everything as it was that day. Restored this way, an older backup brings back memories and messages you deleted since, and nothing removes them again. `npm run hub:restore` removes them: it reads the deletions recorded after that backup. Without Nova, use the newest backup, and check by hand what was deleted since an older one.

## When something is wrong

`/health` and the recovery page say what. Some cases need restic itself: below, `restic` stands for `~/.local/share/nova-restic/0.20.0/restic -r /mnt/backup/nova --password-file ~/.config/nova/backup-key`, as above.

- **The last backup failed (conflict):** another restic is using the folder, or left its lock there. Nova removes a lock itself only when it is sure the program that made it has ended: a restic Nova started on this machine (it notes each in `engine-runs` in the backup state folder, and keeps the note when restic was killed) that is no longer running, and no other program now running under its process number could have made the lock (a restic under that number always could). One from before the machine last started is removed only if it is dated before that start. A lock of anything else stays: another machine or container (even with the same name), or restic run by hand. If nothing is using the folder any more: `restic unlock`.
- **The backup disk is full:** nothing is backed up, and backups go on by themselves once there is room. Make room on it, or move the folder to a bigger disk and change `backup.repository`. To make room by removing old backups (this needs some room itself; delete something else from the disk first if it says the disk is full): `restic forget --tag nova-backup --keep-last 3 --prune`.
- **The backup disk can only be read** (or the hub may not write to the backup folder): every backup fails at once and `/health` says so; restoring still works. Mount the disk writable again, or fix the folder's permissions.
- **The repository is damaged:** `restic check --read-data` says what. If one backup cannot be read, Nova stops making and restoring backups rather than skip it, because it may record something you deleted. See [restic's guide](https://restic.readthedocs.io/en/stable/077_troubleshooting.html).

If the hub was killed in the moment it first made the folder, the folder stays unusable ("not there"). It holds no backup yet: move it away and restart the hub.

## How it works

- **The key and the folder's path** reach restic through its environment, not its command line, and restic gets almost nothing else of the hub's environment. Neither appears in a log, an error or the status file; restic's own error messages are never passed on.
- **Ctrl-C during a restore** stops restic and waits until it has ended before removing what it wrote. If it does not end (a disk that stopped answering), it says so and notes restic's process in the backup state folder (`restore-engine-running.json`). Until that process has ended, the hub does not start and `--clear-lock` refuses, because restic may still be writing a plain-text copy there; the same holds when the restore was killed outright, by the notes in `engine-runs`. Once it has ended, the hub starts as usual and removes the copy. A note in `engine-runs` from another container (the hub ran in one that has since been restarted) cannot be checked from here: when the message names one and no restic runs there any more, delete that file.
- **Which restic:** the one `backup.restic` names, else the installed one, else one on the PATH. Only the installed one was checked against restic's release; for any other, only the version is checked, and `/health` says so.
- **Time limits:** 15 seconds to look at the folder, 3 hours for a backup or restore. A disk that hangs delays the hub's start by about 20 seconds.
- **A backup that missed a file is not kept.** A file that cannot be read fails the backup.
- **Before a restore writes anything,** the whole backup is checked for entries that could write elsewhere (`src/snapshot.ts`). restic 0.20.0 checks this too, which is why older ones are refused.
- **Backups in the same folder that Nova did not make** are neither listed nor removed.

## Updating restic

Nothing updates itself. In an empty folder, download the new release's `SHA256SUMS` and `SHA256SUMS.asc` from GitHub, import [restic's key](https://restic.net/gpg-key-alex.asc), and check that `gpg --verify SHA256SUMS.asc SHA256SUMS` names `CF8F18F2844575973F79D4E191A6868BD3F7A907`. Put the version and checksums in `src/release.ts`, the version in `manifest.yaml` and here, and run the tests. 0.20.0 was checked this way on 2026-12-06.

## Not verified, or not there yet

- **Only folders.** A backup to another machine or the cloud is refused at start. Where a second copy goes is your decision (D1 in `docs/plans/phase1-backup-restore.md`).
- **Not tried on a real external or network disk,** nor on the Beelink. Tests use ordinary folders, small data and Linux on x86-64; the arm64 download is pinned but has not been run.
- **Only the newest backup is tested each night.** Damage in an older one is found when it is needed.
