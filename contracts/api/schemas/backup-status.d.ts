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
}
/** The last restore-proof: the snapshot restored into a scratch folder and every file checked against the manifest taken at backup time. passed: every file is there, byte for byte (sha256, size, mode). failed: code says why; the counts say how much did not match. */
export interface ProofRun {
    startedAt: Timestamp;
    finishedAt: Timestamp;
    outcome: "passed" | "failed";
    snapshotId?: SnapshotId;
    code?: Identifier;
    checkedFiles?: number;
    mismatched?: number;
    missing?: number;
    /** Files that changed while the backup ran, not checked. */
    skippedChanged?: number;
}
/** The last restore. hiddenMemories: memories the snapshot holds that were deleted later, kept hidden (their tombstones carried over). droppedMessages: chat messages the snapshot holds that were deleted later, left out. */
export interface RestoreRun {
    at: Timestamp;
    outcome: "ok" | "failed";
    snapshotId?: SnapshotId;
    code?: Identifier;
    hiddenMemories?: number;
    droppedMessages?: number;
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
    lastBackup?: BackupRun;
    lastProof?: ProofRun;
    lastRestore?: RestoreRun;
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
        readonly lastBackup: {
            readonly $ref: "#/$defs/BackupRun";
        };
        readonly lastProof: {
            readonly $ref: "#/$defs/ProofRun";
        };
        readonly lastRestore: {
            readonly $ref: "#/$defs/RestoreRun";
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
            };
        };
        readonly ProofRun: {
            readonly title: "ProofRun";
            readonly description: "The last restore-proof: the snapshot restored into a scratch folder and every file checked against the manifest taken at backup time. passed: every file is there, byte for byte (sha256, size, mode). failed: code says why; the counts say how much did not match.";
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
                    readonly description: "Files that changed while the backup ran, not checked.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
            };
        };
        readonly RestoreRun: {
            readonly title: "RestoreRun";
            readonly description: "The last restore. hiddenMemories: memories the snapshot holds that were deleted later, kept hidden (their tombstones carried over). droppedMessages: chat messages the snapshot holds that were deleted later, left out.";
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
            };
        };
    };
};
