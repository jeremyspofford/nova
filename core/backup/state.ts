// The backup state folder (<stateDir>, outside the data folder, 0700):
//
//   backup-status.json      BackupStatus (contracts/schemas/backup-status): ids, times,
//                           counts, codes. Read by novad's recovery page, so it is
//                           there when the hub is down. 0600.
//   snapshots/<id>.json     { unstable: [sha256 of path] }: files that changed while
//                           that snapshot was taken (never the paths). 0600.
//   meta/                   staging for the snapshot's "meta" source (manifest.json,
//                           hub-config.json); rebuilt for every backup.
//   proof-scratch/          the restore-proof's scratch restore; removed after each proof
//                           and at start.
//   restore-*/              a restore's staging; removed after it.
//   restored/               the hub config a restore brought back, for the owner to compare.
//   hub.lock                { pid }: the hub is running; a restore refuses while it is.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupStatus } from "@nova/contracts/schemas/backup-status";
import type { Result } from "@nova/contracts/errors/result";
import type { NovaInvalidInputError } from "@nova/contracts/errors/errors";

export type StatusValidator = (input: unknown) => Result<BackupStatus, NovaInvalidInputError>;

export const STATUS_FILE = "backup-status.json";
export const LOCK_FILE = "hub.lock";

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

/** Whether a process holds the hub lock (the hub is running). */
export function hubRunning(stateDir: string): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(readFileSync(join(stateDir, LOCK_FILE), "utf8")) as { pid?: unknown }).pid;
  } catch {
    return false;
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function takeHubLock(stateDir: string): void {
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, LOCK_FILE), `${JSON.stringify({ pid: process.pid })}\n`);
}

export function releaseHubLock(stateDir: string): void {
  try {
    const held = (JSON.parse(readFileSync(join(stateDir, LOCK_FILE), "utf8")) as { pid?: unknown }).pid;
    if (held === process.pid) rmSync(join(stateDir, LOCK_FILE), { force: true });
  } catch {
    // no lock
  }
}
