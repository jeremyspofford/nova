// Restore: put a snapshot back in place of the hub's data, with the hub
// stopped. Design: docs/plans/phase1-backup-restore.md ("How restore works").
//
// 1. Refused while the hub runs (its lock in the state folder names a live
//    process): the stores hold open state and would write over the restore.
// 2. The snapshot (default: the newest) is restored into a staging folder in
//    the state folder, then checked against the manifest it carries. A file
//    that does not match is a refused restore, unless the state folder no
//    longer knows which files changed while that snapshot was taken (a new
//    machine): then the restore goes on and says how many differ.
// 3. Deletion wins (ADR 0001): deletions Nova knows of that are newer than
//    the snapshot are carried into the staged tree (memory: tombstones, so
//    the memory stays hidden; chat: the deleted messages are left out). The
//    newer knowledge is the folder being replaced, when it is still there,
//    and the newest snapshot's deletion records.
// 4. Each source goes live on its own with a rename (atomic on one file
//    system; across file systems it is copied next to its place first, then
//    renamed). A folder being replaced is kept beside it as
//    "<folder>.replaced-<time>" and named in the report. If a rename fails,
//    the sources already swapped are put back.
// 5. The hub config in the snapshot is put in <stateDir>/restored/ for the
//    owner to compare; the running config is never overwritten.

import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, copyFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import type { BackupSchedule, RestoreRun } from "@nova/contracts/schemas/backup-status";
import { META_SOURCE, verifyRestored } from "./service.ts";
import { ensureStateDir, hubRunning, readStatus, writeStatus, type StatusValidator } from "./state.ts";

/** How one source carries newer deletions into a staged copy of itself. */
export interface DeletionCarrier {
  /** Paths inside the source holding its deletion records (restored from the newest snapshot to read them). */
  paths: readonly string[];
  /** Applies the deletions recorded under `newer` to `staged`; answers how many restored items they hide or drop. */
  carry(newer: string, staged: string): Promise<number>;
}

export interface RestoreOptions {
  engine: BackupPort;
  /** Where each source lives (the same sources the hub backs up). */
  sources: BackupSource[];
  stateDir: string;
  /** Default: the newest snapshot. */
  snapshotId?: string;
  /** By source name: memory's tombstones, chat's journal. */
  carriers?: Record<string, DeletionCarrier>;
  validateStatus: StatusValidator;
  /** For a status file written from scratch (the state folder was lost). */
  schedule: BackupSchedule;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface RestoreReport {
  snapshotId: string;
  snapshotTime: string;
  /** Sources put back. */
  restored: string[];
  /** Folders that were replaced, kept beside their place: [source, kept path]. */
  replaced: [string, string][];
  checkedFiles: number;
  /** Files that differ from the manifest (only when the state folder did not know the snapshot's unstable files). */
  unverified: number;
  /** Memories the snapshot holds that were deleted later: kept hidden. */
  hiddenMemories: number;
  /** Chat messages the snapshot holds that were deleted later: left out. */
  droppedMessages: number;
  /** The hub config the snapshot held, saved for comparison. */
  restoredConfig?: string;
}

const stamp = (d: Date) => d.toISOString().replace(/[:.]/g, "-");

export async function restoreFromBackup(o: RestoreOptions): Promise<Result<RestoreReport>> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  ensureStateDir(o.stateDir);
  const record = (run: Omit<RestoreRun, "at">) => {
    const prev = readStatus(o.stateDir, o.validateStatus);
    const status = prev ?? { updatedAt: now().toISOString(), engine: "ready" as const, schedule: o.schedule, snapshots: 0 };
    status.lastRestore = { at: now().toISOString(), ...run };
    status.updatedAt = now().toISOString();
    try {
      writeStatus(o.stateDir, status, o.validateStatus);
    } catch {
      log("restore: the status file could not be written");
    }
  };
  const fail = (e: NovaError, snapshotId?: string): Result<RestoreReport> => {
    log(`restore: refused or failed (${e.code})`);
    record({ outcome: "failed", code: e.code, ...(snapshotId ? { snapshotId } : {}) });
    return err(e);
  };

  if (hubRunning(o.stateDir)) return err(new NovaConflictError("the hub is running: stop it first, then restore"));
  const names = new Set(o.sources.map((s) => s.name));
  if (names.has(META_SOURCE)) return err(new NovaInvalidInputError(`"${META_SOURCE}" is not a data source`));

  const list = await o.engine.snapshots();
  if (!list.ok) return fail(list.error);
  if (list.value.length === 0) return fail(new NovaNotFoundError("the backup repository holds no snapshot"));
  const newest = list.value.at(-1)!;
  const snap = o.snapshotId === undefined ? newest : list.value.find((s) => s.id === o.snapshotId);
  if (!snap) return fail(new NovaNotFoundError("no snapshot with that id"));

  const work = join(o.stateDir, `restore-${randomBytes(6).toString("hex")}`);
  const staging = join(work, "staging");
  try {
    const r = await o.engine.restore({ snapshotId: snap.id, target: staging });
    if (!r.ok) return fail(r.error, snap.id);
    const verdict = await verifyRestored(staging, o.stateDir, snap.id);
    if (!verdict.ok) return fail(new NovaUnavailableError(`the snapshot cannot be checked (${verdict.code}); nothing was restored`), snap.id);
    const c = verdict.check;
    const knowsUnstable = existsSync(join(o.stateDir, "snapshots", `${snap.id}.json`));
    const bad = c.mismatched + c.missing;
    if (bad > 0 && knowsUnstable) {
      return fail(new NovaUnavailableError(`${bad} file(s) in the snapshot do not match what was backed up; nothing was restored`), snap.id);
    }
    const inSnapshot = o.sources.filter((s) => snap.sources.includes(s.name) && existsSync(join(staging, s.name)));

    // Deletion wins: carry newer deletions into the staged tree.
    let hiddenMemories = 0;
    let droppedMessages = 0;
    const newerSnapshot = snap.id !== newest.id ? join(work, "newest") : undefined;
    if (newerSnapshot && o.carriers) {
      const paths = inSnapshot.flatMap((s) => (o.carriers?.[s.name]?.paths ?? []).map((p) => `${s.name}/${p}`));
      if (paths.length > 0) {
        const nr = await o.engine.restore({ snapshotId: newest.id, target: newerSnapshot, paths });
        if (!nr.ok) return fail(nr.error, snap.id);
      }
    }
    for (const s of inSnapshot) {
      const carrier = o.carriers?.[s.name];
      if (!carrier) continue;
      const from = [s.path, ...(newerSnapshot ? [join(newerSnapshot, s.name)] : [])].filter((p) => existsSync(p));
      let n = 0;
      for (const f of from) n += await carrier.carry(f, join(staging, s.name));
      if (s.name === "memory") hiddenMemories += n;
      else if (s.name === "chat") droppedMessages += n;
    }

    // Each source goes live by itself; a failure puts back what was swapped.
    const at = stamp(now());
    const done: { source: BackupSource; kept?: string }[] = [];
    const replaced: [string, string][] = [];
    try {
      for (const s of inSnapshot) {
        mkdirSync(dirname(s.path), { recursive: true, mode: 0o700 });
        let from = join(staging, s.name);
        const sibling = join(dirname(s.path), `.${basename(s.path)}.restoring-${at}`);
        try {
          renameSync(from, sibling);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
          cpSync(from, sibling, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        }
        from = sibling;
        let kept: string | undefined;
        if (existsSync(s.path)) {
          kept = `${s.path}.replaced-${at}`;
          renameSync(s.path, kept);
        }
        try {
          renameSync(from, s.path);
        } catch (e) {
          if (kept) renameSync(kept, s.path);
          rmSync(from, { recursive: true, force: true });
          throw e;
        }
        done.push({ source: s, ...(kept ? { kept } : {}) });
        if (kept) replaced.push([s.name, kept]);
      }
    } catch (e) {
      for (const d of done.reverse()) {
        rmSync(d.source.path, { recursive: true, force: true });
        if (d.kept) renameSync(d.kept, d.source.path);
      }
      return fail(new NovaUnavailableError(`the restored data could not be put in place (${(e as NodeJS.ErrnoException).code ?? "error"}); everything was put back as it was`), snap.id);
    }

    let restoredConfig: string | undefined;
    const cfg = join(staging, META_SOURCE, "hub-config.json");
    if (existsSync(cfg)) {
      mkdirSync(join(o.stateDir, "restored"), { recursive: true, mode: 0o700 });
      restoredConfig = join(o.stateDir, "restored", `hub-config.${snap.id}.json`);
      copyFileSync(cfg, restoredConfig);
    }
    const unverified = knowsUnstable ? 0 : bad;
    record({ outcome: "ok", snapshotId: snap.id, hiddenMemories, droppedMessages, ...(unverified > 0 ? { code: "unverified-files" } : {}) });
    log(`restore: snapshot ${snap.id} put back (${inSnapshot.length} source(s), ${c.checked} files checked, ${unverified} unverified, ${hiddenMemories} deleted memories kept hidden, ${droppedMessages} deleted messages left out)`);
    return ok({
      snapshotId: snap.id,
      snapshotTime: snap.time,
      restored: inSnapshot.map((s) => s.name),
      replaced,
      checkedFiles: c.checked,
      unverified,
      hiddenMemories,
      droppedMessages,
      ...(restoredConfig ? { restoredConfig } : {}),
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
