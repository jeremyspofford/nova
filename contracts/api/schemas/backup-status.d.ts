import type { Identifier, Timestamp } from "./common.ts";
/** A time of day, 24-hour HH:MM, in the schedule's time zone. */
export type ClockTime = string;
export interface BackupSchedule {
    backupAt: ClockTime;
    proofAt: ClockTime;
    /** IANA time zone, e.g. America/New_York. */
    timeZone: string;
}
/** A backup snapshot's id as the engine gives it (restic: 64 hex digits). */
export type SnapshotId = string;
export interface SnapshotRef {
    id: SnapshotId;
    time: Timestamp;
}
/** ready: it can be used. Any other: nothing is being backed up, and health is degraded. missing: none is there (a backup disk that is not connected?); Nova makes no new one once it has backed up. unreachable: it cannot be reached or listed. wrong-key: the key does not open it. damaged: its data is damaged. changed: another repository is in its place. older: it no longer holds the newest backups (emptied, or an older copy). */
export type RepositoryState = "ready" | "missing" | "unreachable" | "wrong-key" | "damaged" | "changed" | "older";
/** The backup repository as last looked at (at hub start, before every backup and restore-proof, and every few minutes). Never its location. */
export interface RepositoryStatus {
    state: RepositoryState;
    checkedAt: Timestamp;
    /** When Nova made it, new and empty. */
    createdAt?: Timestamp;
}
/** The last backup. ok: snapshotId holds it. failed: code says why (an error code from contracts/errors, or a Nova code such as engine-missing). */
export interface BackupRun {
    startedAt: Timestamp;
    finishedAt: Timestamp;
    outcome: "ok" | "failed";
    trigger: "scheduled" | "manual" | "after-delete";
    snapshotId?: SnapshotId;
    code?: Identifier;
    files?: number;
    bytes?: number;
    /** Files that changed while the backup ran; the restore-proof does not hold them against the snapshot. */
    changedDuringBackup?: number;
    /** Old snapshots the retention policy removed after this backup. */
    removedSnapshots?: number;
    /** Symbolic links in the backed-up folders. A restore refuses a snapshot that holds one, so health is degraded while any is there. */
    links?: number;
    /** Regular files with more than one name (hard links) in the backed-up folders. A restore, and the restore-proof, bring each name back as its own copy. */
    hardLinks?: number;
}
/** The last restore-proof: the snapshot restored into a scratch folder, put through the same checks a real restore runs (no symbolic link, no special file; hard links become copies), and every file checked against the manifest taken at backup time. passed: every file is there, byte for byte (sha256, size, mode), files that changed while the backup ran checked by their schema. failed: code says why (mismatch, symbolic-link, special-file, or an error code); the counts say how much did not match. */
export interface ProofRun {
    startedAt: Timestamp;
    finishedAt: Timestamp;
    outcome: "passed" | "failed";
    snapshotId?: SnapshotId;
    code?: Identifier;
    checkedFiles?: number;
    mismatched?: number;
    missing?: number;
    /** Files that changed while the backup ran and have no schema to check them by: not checked. */
    skippedChanged?: number;
    /** Files checked by their schema instead of byte for byte: they changed while the backup ran (a journal, devices.json). */
    schemaChecked?: number;
}
/** What became of a file a snapshot carries beside the data (the hub config, the SOUL file). put-back: put where the hub config says it goes, the file that was there kept beside it (.replaced-<time>), after the owner typed "put back". kept: saved in the backup state folder (restored/) for the owner to compare and put back by hand. same: the file in place already holds the same bytes. */
export type RestoredFile = "put-back" | "kept" | "same";
/** The last restore. hiddenMemories: memories the snapshot holds that were deleted later; their tombstones were carried over and their files removed. droppedMessages: chat messages the snapshot holds that were deleted later, left out. removedDevices: paired machines the snapshot holds that were unpaired later, left out. Deletions are read from every snapshot newer than the one restored (newerSnapshots) and from the folders being replaced; unreadNewerSnapshots of them could not be read, and the restore went on only because the owner passed --accept-unread-newer: deletions recorded only there may have come back. unverified: files that differ from the snapshot's manifest, restored only because the owner passed --accept-unverified. hubConfig, soulFile: what became of the hub config and the SOUL file the snapshot held. code interrupted: a restore was interrupted and --recover put everything back; newer-unread: deletion records newer than the snapshot (in a newer snapshot or the folders being replaced) could not all be read; failed: refused for it, ok: restored anyway. */
export interface RestoreRun {
    at: Timestamp;
    outcome: "ok" | "failed";
    snapshotId?: SnapshotId;
    code?: Identifier;
    hiddenMemories?: number;
    droppedMessages?: number;
    removedDevices?: number;
    /** Memories Nova had seen removed by hand (or by a sync tool) since the snapshot that came back with it. A file removed while the hub was stopped is not counted. */
    returnedMemories?: number;
    /** Memories the snapshot holds whose deletion record cannot be read: they came back hidden, and stay hidden. */
    unreadableDeletions?: number;
    /** Sources whose folder, the one being replaced, held deletion records that could not all be read (only with --accept-unread-newer). Deletions recorded only there may have come back. */
    unreadFolders?: Identifier[];
    unverified?: number;
    /** Snapshots newer than the one restored, whose deletion records were looked for. */
    newerSnapshots?: number;
    /** Of those, the ones that could not be read (only with --accept-unread-newer). */
    unreadNewerSnapshots?: number;
    hubConfig?: RestoredFile;
    soulFile?: RestoredFile;
}
/** The snapshot the last passed restore-proof checked, and when. */
export interface ProvenSnapshot {
    id: SnapshotId;
    time: Timestamp;
    provenAt: Timestamp;
}
export interface ReplacedFolder {
    source: Identifier;
    /** When the restore that replaced it ran. */
    since: Timestamp;
}
/** A restore started and has not finished. While its process (pid) runs it is in progress; once that process is gone it was interrupted: the hub does not start, and npm run hub:restore -- --recover puts back what it moved. */
export interface RestoreInProgress {
    startedAt: Timestamp;
    snapshotId?: SnapshotId;
    pid: number;
}
/** The hub runs without its data, since at (lost, or on a disk that is not connected), while the repository holds snapshots of it: newest is the newest of them, earlier how many there are up to it. Decided from the data in place whenever the hub starts. Health is degraded and retention removes nothing until the data is back or restored, or the owner keeps the hub as it is (npm run hub:restore -- --use-repository). over: the data is back, but the repository's newest snapshots are still those made without it; gone after the next backup. */
export interface StartedEmpty {
    at: Timestamp;
    earlier?: number;
    newest?: SnapshotRef;
    over?: boolean;
}
/** How Nova's backups stand (docs/plans/phase1-backup-restore.md). The hub writes it to <backup stateDir>/backup-status.json (0600, outside the data folder) after every backup, restore-proof and restore; novad's recovery page reads it, so it is there to read when the hub is down. Ids, times, counts and codes only: never a path, a file name, the repository's location (a remote location can hold a credential) or content. */
export interface BackupStatus {
    updatedAt: Timestamp;
    /** ready: a backup engine (an adapter behind ports/backup.port) is wired. missing: backups are set up in the hub config but no engine is installed, so nothing is backed up. */
    engine: "ready" | "missing";
    schedule: BackupSchedule;
    nextBackupAt?: Timestamp;
    nextProofAt?: Timestamp;
    /** How many snapshots the repository holds, as last listed. */
    snapshots: number;
    latestSnapshot?: SnapshotRef;
    repository?: RepositoryStatus;
    lastBackup?: BackupRun;
    lastProof?: ProofRun;
    lastRestore?: RestoreRun;
    provenSnapshot?: ProvenSnapshot;
    /** Snapshots made after the one the last passed restore-proof checked: never proven yet. */
    unprovenSnapshots?: number;
    /** When the restore-proof is overdue: two proof intervals (48 hours) after the last passed proof, or after the first snapshot when none has passed. Later than this, health is degraded. */
    proofStaleAt?: Timestamp;
    /** Folders a restore replaced, kept beside their place (<folder>.replaced-<time>). Deleting a memory or a message does not reach them; npm run hub:restore -- --remove-replaced removes them. Source names and times only, never a path. */
    replacedFolders?: ReplacedFolder[];
    /** Plain-text copies of the data Nova made for a while and could not remove (health is degraded until they are gone): proof-scratch, meta, restore-staging (restore-*) in the backup state folder; restoring-copy beside a data folder. Never a path. */
    leftovers?: Identifier[];
    restoreInProgress?: RestoreInProgress;
    /** true: the restore command wrote this where no status was, and no hub has started here since. snapshots and latestSnapshot are what the restore listed (0 when it could not list); nothing else is known of the backups. */
    restoreOnly?: boolean;
    /** With restoreOnly: a restore put the data in place (a later one may have failed). */
    dataRestored?: boolean;
    startedEmpty?: StartedEmpty;
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const backupStatusSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/backup-status.schema.json";
    readonly title: "BackupStatus";
    readonly description: "How Nova's backups stand (docs/plans/phase1-backup-restore.md). The hub writes it to <backup stateDir>/backup-status.json (0600, outside the data folder) after every backup, restore-proof and restore; novad's recovery page reads it, so it is there to read when the hub is down. Ids, times, counts and codes only: never a path, a file name, the repository's location (a remote location can hold a credential) or content.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["updatedAt", "engine", "schedule", "snapshots"];
    readonly properties: {
        readonly updatedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly engine: {
            readonly description: "ready: a backup engine (an adapter behind ports/backup.port) is wired. missing: backups are set up in the hub config but no engine is installed, so nothing is backed up.";
            readonly type: "string";
            readonly enum: readonly ["ready", "missing"];
        };
        readonly schedule: {
            readonly $ref: "#/$defs/BackupSchedule";
        };
        readonly nextBackupAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly nextProofAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly snapshots: {
            readonly description: "How many snapshots the repository holds, as last listed.";
            readonly type: "integer";
            readonly minimum: 0;
        };
        readonly latestSnapshot: {
            readonly $ref: "#/$defs/SnapshotRef";
        };
        readonly repository: {
            readonly $ref: "#/$defs/RepositoryStatus";
        };
        readonly lastBackup: {
            readonly $ref: "#/$defs/BackupRun";
        };
        readonly lastProof: {
            readonly $ref: "#/$defs/ProofRun";
        };
        readonly lastRestore: {
            readonly $ref: "#/$defs/RestoreRun";
        };
        readonly provenSnapshot: {
            readonly $ref: "#/$defs/ProvenSnapshot";
        };
        readonly unprovenSnapshots: {
            readonly description: "Snapshots made after the one the last passed restore-proof checked: never proven yet.";
            readonly type: "integer";
            readonly minimum: 0;
        };
        readonly proofStaleAt: {
            readonly description: "When the restore-proof is overdue: two proof intervals (48 hours) after the last passed proof, or after the first snapshot when none has passed. Later than this, health is degraded.";
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly replacedFolders: {
            readonly description: "Folders a restore replaced, kept beside their place (<folder>.replaced-<time>). Deleting a memory or a message does not reach them; npm run hub:restore -- --remove-replaced removes them. Source names and times only, never a path.";
            readonly type: "array";
            readonly maxItems: 1000;
            readonly items: {
                readonly $ref: "#/$defs/ReplacedFolder";
            };
        };
        readonly leftovers: {
            readonly description: "Plain-text copies of the data Nova made for a while and could not remove (health is degraded until they are gone): proof-scratch, meta, restore-staging (restore-*) in the backup state folder; restoring-copy beside a data folder. Never a path.";
            readonly type: "array";
            readonly maxItems: 16;
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/Identifier";
            };
        };
        readonly restoreInProgress: {
            readonly $ref: "#/$defs/RestoreInProgress";
        };
        readonly restoreOnly: {
            readonly description: "true: the restore command wrote this where no status was, and no hub has started here since. snapshots and latestSnapshot are what the restore listed (0 when it could not list); nothing else is known of the backups.";
            readonly type: "boolean";
        };
        readonly dataRestored: {
            readonly description: "With restoreOnly: a restore put the data in place (a later one may have failed).";
            readonly type: "boolean";
        };
        readonly startedEmpty: {
            readonly $ref: "#/$defs/StartedEmpty";
        };
    };
    readonly $defs: {
        readonly SnapshotId: {
            readonly title: "SnapshotId";
            readonly description: "A backup snapshot's id as the engine gives it (restic: 64 hex digits).";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 64;
            readonly pattern: "^[A-Za-z0-9-]+$";
        };
        readonly ClockTime: {
            readonly title: "ClockTime";
            readonly description: "A time of day, 24-hour HH:MM, in the schedule's time zone.";
            readonly type: "string";
            readonly pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$";
        };
        readonly BackupSchedule: {
            readonly title: "BackupSchedule";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["backupAt", "proofAt", "timeZone"];
            readonly properties: {
                readonly backupAt: {
                    readonly $ref: "#/$defs/ClockTime";
                };
                readonly proofAt: {
                    readonly $ref: "#/$defs/ClockTime";
                };
                readonly timeZone: {
                    readonly description: "IANA time zone, e.g. America/New_York.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 64;
                    readonly pattern: "^[A-Za-z0-9_+/-]+$";
                };
            };
        };
        readonly SnapshotRef: {
            readonly title: "SnapshotRef";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["id", "time"];
            readonly properties: {
                readonly id: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly time: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
        readonly RepositoryState: {
            readonly title: "RepositoryState";
            readonly description: "ready: it can be used. Any other: nothing is being backed up, and health is degraded. missing: none is there (a backup disk that is not connected?); Nova makes no new one once it has backed up. unreachable: it cannot be reached or listed. wrong-key: the key does not open it. damaged: its data is damaged. changed: another repository is in its place. older: it no longer holds the newest backups (emptied, or an older copy).";
            readonly type: "string";
            readonly enum: readonly ["ready", "missing", "unreachable", "wrong-key", "damaged", "changed", "older"];
        };
        readonly RepositoryStatus: {
            readonly title: "RepositoryStatus";
            readonly description: "The backup repository as last looked at (at hub start, before every backup and restore-proof, and every few minutes). Never its location.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["state", "checkedAt"];
            readonly properties: {
                readonly state: {
                    readonly $ref: "#/$defs/RepositoryState";
                };
                readonly checkedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly createdAt: {
                    readonly description: "When Nova made it, new and empty.";
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
        readonly BackupRun: {
            readonly title: "BackupRun";
            readonly description: "The last backup. ok: snapshotId holds it. failed: code says why (an error code from contracts/errors, or a Nova code such as engine-missing).";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["startedAt", "finishedAt", "outcome", "trigger"];
            readonly properties: {
                readonly startedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly finishedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly outcome: {
                    readonly type: "string";
                    readonly enum: readonly ["ok", "failed"];
                };
                readonly trigger: {
                    readonly type: "string";
                    readonly enum: readonly ["scheduled", "manual", "after-delete"];
                };
                readonly snapshotId: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly code: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly files: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly bytes: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly changedDuringBackup: {
                    readonly description: "Files that changed while the backup ran; the restore-proof does not hold them against the snapshot.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly removedSnapshots: {
                    readonly description: "Old snapshots the retention policy removed after this backup.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly links: {
                    readonly description: "Symbolic links in the backed-up folders. A restore refuses a snapshot that holds one, so health is degraded while any is there.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly hardLinks: {
                    readonly description: "Regular files with more than one name (hard links) in the backed-up folders. A restore, and the restore-proof, bring each name back as its own copy.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
            };
        };
        readonly ProofRun: {
            readonly title: "ProofRun";
            readonly description: "The last restore-proof: the snapshot restored into a scratch folder, put through the same checks a real restore runs (no symbolic link, no special file; hard links become copies), and every file checked against the manifest taken at backup time. passed: every file is there, byte for byte (sha256, size, mode), files that changed while the backup ran checked by their schema. failed: code says why (mismatch, symbolic-link, special-file, or an error code); the counts say how much did not match.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["startedAt", "finishedAt", "outcome"];
            readonly properties: {
                readonly startedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly finishedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly outcome: {
                    readonly type: "string";
                    readonly enum: readonly ["passed", "failed"];
                };
                readonly snapshotId: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly code: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly checkedFiles: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly mismatched: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly missing: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly skippedChanged: {
                    readonly description: "Files that changed while the backup ran and have no schema to check them by: not checked.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly schemaChecked: {
                    readonly description: "Files checked by their schema instead of byte for byte: they changed while the backup ran (a journal, devices.json).";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
            };
        };
        readonly RestoreRun: {
            readonly title: "RestoreRun";
            readonly description: "The last restore. hiddenMemories: memories the snapshot holds that were deleted later; their tombstones were carried over and their files removed. droppedMessages: chat messages the snapshot holds that were deleted later, left out. removedDevices: paired machines the snapshot holds that were unpaired later, left out. Deletions are read from every snapshot newer than the one restored (newerSnapshots) and from the folders being replaced; unreadNewerSnapshots of them could not be read, and the restore went on only because the owner passed --accept-unread-newer: deletions recorded only there may have come back. unverified: files that differ from the snapshot's manifest, restored only because the owner passed --accept-unverified. hubConfig, soulFile: what became of the hub config and the SOUL file the snapshot held. code interrupted: a restore was interrupted and --recover put everything back; newer-unread: deletion records newer than the snapshot (in a newer snapshot or the folders being replaced) could not all be read; failed: refused for it, ok: restored anyway.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["at", "outcome"];
            readonly properties: {
                readonly at: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly outcome: {
                    readonly type: "string";
                    readonly enum: readonly ["ok", "failed"];
                };
                readonly snapshotId: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly code: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly hiddenMemories: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly droppedMessages: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly removedDevices: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly returnedMemories: {
                    readonly description: "Memories Nova had seen removed by hand (or by a sync tool) since the snapshot that came back with it. A file removed while the hub was stopped is not counted.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly unreadableDeletions: {
                    readonly description: "Memories the snapshot holds whose deletion record cannot be read: they came back hidden, and stay hidden.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly unreadFolders: {
                    readonly description: "Sources whose folder, the one being replaced, held deletion records that could not all be read (only with --accept-unread-newer). Deletions recorded only there may have come back.";
                    readonly type: "array";
                    readonly maxItems: 16;
                    readonly items: {
                        readonly $ref: "common.schema.json#/$defs/Identifier";
                    };
                };
                readonly unverified: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly newerSnapshots: {
                    readonly description: "Snapshots newer than the one restored, whose deletion records were looked for.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly unreadNewerSnapshots: {
                    readonly description: "Of those, the ones that could not be read (only with --accept-unread-newer).";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly hubConfig: {
                    readonly $ref: "#/$defs/RestoredFile";
                };
                readonly soulFile: {
                    readonly $ref: "#/$defs/RestoredFile";
                };
            };
        };
        readonly RestoredFile: {
            readonly title: "RestoredFile";
            readonly description: "What became of a file a snapshot carries beside the data (the hub config, the SOUL file). put-back: put where the hub config says it goes, the file that was there kept beside it (.replaced-<time>), after the owner typed \"put back\". kept: saved in the backup state folder (restored/) for the owner to compare and put back by hand. same: the file in place already holds the same bytes.";
            readonly type: "string";
            readonly enum: readonly ["put-back", "kept", "same"];
        };
        readonly ProvenSnapshot: {
            readonly title: "ProvenSnapshot";
            readonly description: "The snapshot the last passed restore-proof checked, and when.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["id", "time", "provenAt"];
            readonly properties: {
                readonly id: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly time: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly provenAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
        readonly ReplacedFolder: {
            readonly title: "ReplacedFolder";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["source", "since"];
            readonly properties: {
                readonly source: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly since: {
                    readonly description: "When the restore that replaced it ran.";
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
        readonly StartedEmpty: {
            readonly title: "StartedEmpty";
            readonly description: "The hub runs without its data, since at (lost, or on a disk that is not connected), while the repository holds snapshots of it: newest is the newest of them, earlier how many there are up to it. Decided from the data in place whenever the hub starts. Health is degraded and retention removes nothing until the data is back or restored, or the owner keeps the hub as it is (npm run hub:restore -- --use-repository). over: the data is back, but the repository's newest snapshots are still those made without it; gone after the next backup.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["at"];
            readonly properties: {
                readonly at: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly earlier: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly newest: {
                    readonly $ref: "#/$defs/SnapshotRef";
                };
                readonly over: {
                    readonly type: "boolean";
                };
            };
        };
        readonly RestoreInProgress: {
            readonly title: "RestoreInProgress";
            readonly description: "A restore started and has not finished. While its process (pid) runs it is in progress; once that process is gone it was interrupted: the hub does not start, and npm run hub:restore -- --recover puts back what it moved.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["startedAt", "pid"];
            readonly properties: {
                readonly startedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly snapshotId: {
                    readonly $ref: "#/$defs/SnapshotId";
                };
                readonly pid: {
                    readonly type: "integer";
                    readonly minimum: 1;
                };
            };
        };
    };
};
