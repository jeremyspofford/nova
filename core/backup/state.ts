// The backup state folder (<stateDir>, outside the data folder, 0700):
//
//   backup-status.json      BackupStatus (contracts/schemas/backup-status): ids, times,
//                           counts, codes. Read by novad's recovery page, so it is
//                           there when the hub is down. 0600.
//   repository.json         which repository the backups go to (repository.ts): its id and its
//                           newest snapshot's. 0600.
//   empty-hub.json          the hubs that began without their data (empty.ts). 0600.
//   snapshots/<id>.json     { unstable: [sha256 of path] }: files that changed while
//                           that snapshot was taken (never the paths). 0600.
//   meta/                   staging for the snapshot's "meta" source (manifest.json,
//                           hub-config.json); removed after each backup and at hub start.
//   proof-scratch/          the restore-proof's scratch restore; removed after each proof
//                           and at start.
//   restore-*/              a restore's staging; removed after it (and, left by a crash,
//                           by the next restore or hub start once it holds the lock).
//   restore-in-progress.json  a restore's journal of steps while it swaps folders (restore.ts):
//                           a crash leaves it, the hub refuses to start while it is there, and
//                           npm run hub:restore -- --recover puts back what was moved. 0600.
//   restore-in-progress.json.unreadable-<time>  one that could not be read, set aside by the owner (--recover).
//   restored/               the hub config and SOUL file a restore brought back, to compare.
//   data.lock               who holds the data: the hub or a restore (lock.ts). 0600.
//   data.lock.takeover-*    who may replace a dead holder's lock; gone once it is replaced.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BackupStatus } from "@nova/contracts/schemas/backup-status";
import type { Result } from "@nova/contracts/errors/result";
import type { NovaInvalidInputError } from "@nova/contracts/errors/errors";

export type StatusValidator = (input: unknown) => Result<BackupStatus, NovaInvalidInputError>;

export const STATUS_FILE = "backup-status.json";
export const MARKER_FILE = "restore-in-progress.json";

export function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** Writes a file atomically, 0600. */
export function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The status file, or undefined when it is missing or does not fit its schema. */
export function readStatus(stateDir: string, validate: StatusValidator): BackupStatus | undefined {
  try {
    const v = validate(JSON.parse(readFileSync(join(stateDir, STATUS_FILE), "utf8")));
    return v.ok ? v.value : undefined;
  } catch {
    return undefined;
  }
}

/** Validates and writes the status; a status that does not fit its schema is never written. */
export function writeStatus(stateDir: string, status: BackupStatus, validate: StatusValidator): void {
  const v = validate(status);
  if (!v.ok) throw new Error(`backup status does not fit its schema (${v.error.issues.map((i) => i.path).join(", ")})`);
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, STATUS_FILE), `${JSON.stringify(v.value, null, 2)}\n`);
}

/** Writes a file atomically and durably (fsynced, and its folder too), 0600. */
export function writeDurable(file: string, text: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    syncDir(dirname(file));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** fsyncs a folder so a rename in it survives a crash (best effort where folders cannot be opened). */
export function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not every system lets a folder be opened for fsync.
  }
}
