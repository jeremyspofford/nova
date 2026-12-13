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
    init(): Promise<Result<{
        created: boolean;
    }>>;
    /**
     * Checks that the repository is there and the key opens it; changes
     * nothing. Answers the repository's own id, made with it: the same for as
     * long as it exists (a copy of it has it too), another for any other
     * repository; letters, digits, "-", at most 64 (restic: the "id" of
     * `restic cat config`). No repository there (restic exit code 10; a disk not
     * mounted looks the same) is NovaNotFoundError, a wrong key (exit code 12)
     * NovaPermissionDeniedError, one that cannot be reached NovaUnavailableError.
     */
    open(): Promise<Result<{
        repositoryId: string;
    }>>;
    backup(request: BackupRequest): Promise<Result<BackupSnapshot>>;
    /** Every snapshot, oldest first. */
    snapshots(): Promise<Result<BackupSnapshot[]>>;
    restore(request: RestoreRequest): Promise<Result<RestoreSummary>>;
    /** Checks the repository's data (restic check --read-data). */
    verify(): Promise<Result<VerifyReport>>;
    /** Removes snapshots the policy does not keep and frees their space (backup.forget). Answers the removed ids. */
    forget(policy: RetentionPolicy): Promise<Result<{
        removed: string[];
    }>>;
    health(): Promise<ServiceHealth>;
}
