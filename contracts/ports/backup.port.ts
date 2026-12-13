// Backup port: an encrypted, versioned backup repository ("Backups &
// restore" in docs/spec/13-build-vs-integrate-map-v3.md). restic is the
// engine (INTEGRATE), behind adapters/backup-restic/.
// Nova builds what sits on top (core/backup/): what is backed up, the
// schedule, the restore-proof (a scheduled test restore checked against a
// manifest), restore with deletions honoured, and the recovery page.
// Design: docs/plans/phase1-backup-restore.md.
//
// A backup takes named sources (folders) and makes one snapshot of all of
// them. A restore lays a snapshot out as <target>/<source name>/<path>, the
// same for every implementation, whatever the engine stores internally
// (restic keeps absolute paths; its adapter maps them).
//
// Guarantees every implementation keeps:
//
// Content
// - restore() gives back every regular file byte for byte, with its
//   permission bits (mode & 0o777: a 0600 key file comes back 0600), every
//   folder (empty ones too), and every symbolic link as a link with the same
//   target. A link is never followed when backing up, at any depth.
// - Only what a source holds is backed up: an `exclude` entry (a path
//   relative to the source, file or folder) is left out with everything
//   under it.
// - restore() writes only inside the target, which must be missing or an
//   empty folder (else NovaConflictError, nothing written). `sources`
//   restores only those sources; `paths` only those "<source>/<relative
//   path>" files or folders (with everything under them). Restoring the same
//   snapshot twice gives the same tree.
// - A `paths` entry or a `sources` name the snapshot does not hold restores
//   nothing for it and is not an error (Ok, with what the others restored).
//   A restore reads the deletion records (tombstones, journals, which
//   files are whose, devices.json: ids, times and file names, no content) of EVERY snapshot newer than
//   the one it puts back with `paths`, and a newer snapshot can be another
//   hub's, or older than a folder, so the same paths are asked of all.
// - On an Err, what restore() left in the target is not to be used (the
//   caller restores into a staging folder and discards it).
// - A snapshot is data from outside (a damaged or hostile repository):
//   restore() never writes outside the target, nor through a link. A
//   snapshot entry whose path has an empty, "." or ".." segment or is
//   absolute, or that lies under a link entry, makes restore() fail
//   (NovaUpstreamError, summary "integrity"), with nothing written outside
//   the target. Core refuses any link, hard link or special file in a
//   restored tree before it goes live, as a second wall.
//
// Secrets
// - The repository is encrypted at rest: no file in it holds a backed-up
//   file's content in plain text. The key (restic's repository password) is
//   the adapter's configuration: a file path or a command it runs, never a
//   value core holds. It never appears in an error, a log line, health(),
//   a snapshot, or a command line (restic: --password-file or
//   --password-command, never the RESTIC_PASSWORD variable in a log or argv).
// - A wrong key is NovaPermissionDeniedError (reason "permission"), and
//   nothing is read or written.
//
// Integrity
// - A repository whose data was changed or damaged never restores wrong
//   bytes as if they were right: restore() of an affected snapshot fails
//   (NovaUpstreamError, summary "integrity"), and verify() reports it.
//
// A repository that is not there
// - Only init() creates one. Every other call fails and leaves nothing behind
//   (open(): NovaNotFoundError): a backup disk that is not mounted must never
//   turn into a new, empty repository under its mount point. Core calls init()
//   only until the first backup was made, or when the owner starts over
//   (core/backup/repository.ts).
//
// Snapshots
// - backup() always makes a new snapshot, also when nothing changed, and
//   answers it. snapshots() lists every snapshot, oldest first; ids are
//   stable identifiers (letters, digits, "-", at most 64).
// - An unknown snapshot id is NovaNotFoundError.
// - Snapshot info holds ids, times, source names, tags and counts only:
//   never a path, a file name or content.
//
// Optional capabilities
// - backup.forget (retention): an implementation that cannot remove old
//   snapshots answers NovaNotSupportedError("backup.forget") and says so in
//   its manifest. forget() never removes the newest snapshot.
//
// Errors are the shared taxonomy only; an unreachable repository (a remote
// that is down, a disk not mounted) is NovaUnavailableError. No error,
// log line, health() message or snapshot info ever holds the repository's
// location: a remote's can hold a credential (user:password@host), and a
// local one is a path the owner typed. Core passes an engine's error on
// with a fixed message for its code only (core/backup/service.ts
// engineError), never the engine's words.
//
// Contract suite: tests/contract/backup/. Its fixture plants raw snapshots
// (BackupFixture.plantSnapshot) to prove a malicious one is refused.

import type { Result, ServiceHealth, Timestamp } from "./primitives.ts";

/** One folder to back up, under a stable name. */
export interface BackupSource {
  /** Identifier (lower-case letters, digits, single hyphens), e.g. "memory". The folder's place in a restore. */
  name: string;
  /** Absolute path of the folder. The caller makes sure it is there: core never asks for a backup with a source folder missing (it fails that backup itself, code source-missing). */
  path: string;
  /** Paths relative to the folder (files or folders, "/"-separated) left out, with everything under them. */
  exclude?: string[];
}

export interface BackupRequest {
  /** At least one; names are unique. */
  sources: BackupSource[];
  /** Identifiers, e.g. "scheduled", "after-delete", "manual". */
  tags?: string[];
}

export interface BackupSnapshot {
  id: string;
  /** When the snapshot was taken. */
  time: Timestamp;
  /** Names of the sources it holds. */
  sources: string[];
  tags: string[];
  /** Regular files in the snapshot, when the engine reports it. */
  files?: number;
  /** Total size of those files in bytes, when the engine reports it. */
  bytes?: number;
}

export interface RestoreRequest {
  snapshotId: string;
  /** Absolute path; missing or an empty folder. */
  target: string;
  /** Only these sources. Default: all of the snapshot's. */
  sources?: string[];
  /** Only these "<source>/<relative path>" files or folders (and what is under them). */
  paths?: string[];
}

export interface RestoreSummary {
  snapshotId: string;
  /** Regular files written. */
  files: number;
  bytes: number;
}

/** How many snapshots to keep (restic's --keep-* flags). The newest is always kept. */
export interface RetentionPolicy {
  last?: number;
  daily?: number;
  weekly?: number;
  monthly?: number;
}

export interface VerifyReport {
  /** False when any data in the repository is damaged or changed. */
  ok: boolean;
  /** Snapshots that cannot be restored as they were, when the engine can tell. */
  damagedSnapshots?: string[];
}

/**
 * What an engine records for each program process it starts (restic), one
 * file per process, <pid>.json, in the folder the hub gives it (the backup
 * state folder's engine-runs). The hub reads them: a dead holder's data lock
 * is not taken over while one of them still runs, since it may be writing a
 * plain-text copy there. Written durably (fsync) before the process does any
 * work; removed when it ends by itself; kept when it was killed, so the
 * engine can tell what it left (restic: its lock).
 */
export interface BackupEngineRun {
  /** This machine's boot id (/proc/sys/kernel/random/boot_id) when it started. */
  boot: string;
  /** Its pid namespace (the link /proc/self/ns/pid). */
  pidNamespace: string;
  pid: number;
  /** When it started, in clock ticks since boot (/proc/<pid>/stat field 22). */
  started: number;
}

export interface BackupPort {
  /** Creates the repository when it does not exist; checks the key opens it. Idempotent. The only call that ever creates one. */
  init(): Promise<Result<{ created: boolean }>>;
  /**
   * Checks that the repository is there and the key opens it; changes
   * nothing. Answers the repository's own id, made with it: the same for as
   * long as it exists (a copy of it has it too), another for any other
   * repository; letters, digits, "-", at most 64 (restic: the "id" of
   * `restic cat config`). No repository there (restic exit code 10; a disk not
   * mounted looks the same) is NovaNotFoundError, a wrong key (exit code 12)
   * NovaPermissionDeniedError, one that cannot be reached NovaUnavailableError.
   */
  open(): Promise<Result<{ repositoryId: string }>>;
  backup(request: BackupRequest): Promise<Result<BackupSnapshot>>;
  /** Every snapshot, oldest first. */
  snapshots(): Promise<Result<BackupSnapshot[]>>;
  restore(request: RestoreRequest): Promise<Result<RestoreSummary>>;
  /** Checks the repository's data (restic check --read-data). */
  verify(): Promise<Result<VerifyReport>>;
  /** Removes snapshots the policy does not keep and frees their space (backup.forget). Answers the removed ids. */
  forget(policy: RetentionPolicy): Promise<Result<{ removed: string[] }>>;
  health(): Promise<ServiceHealth>;
}
