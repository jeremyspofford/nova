// Restore: put a snapshot back in place of the hub's data, with the hub
// stopped. Design: docs/plans/phase1-backup-restore.md ("How restore works").
//
// 1. The data lock (lock.ts) is taken for the whole restore: refused while
//    the hub holds it, and the hub does not start while the restore does.
//    Leftovers of a crashed restore (restore-* staging folders, .<folder>.
//    restoring-* copies) are removed first; an interrupted restore that has
//    not been recovered (restore-in-progress.json) refuses a new one.
// 2. The snapshot (default: the newest) is restored into a staging folder in
//    the state folder. It goes no further when it holds a symbolic link, a
//    hard link or a special file (a snapshot is data from outside: a link
//    could carry a later write out of the data folder).
// 3. It is checked against the manifest it carries. The files that changed
//    while it was taken are known from the state folder, or from a later
//    snapshot's meta (each carries the lists of the earlier ones). A file
//    that does not match, or a missing manifest, refuses the restore; on a
//    new machine that cannot know the newest snapshot's list, the owner can
//    pass --accept-unverified (acceptUnverified) to go on anyway, and the
//    report says how many files differ.
// 4. Deletion wins (ADR 0001): every deletion Nova knows of that is newer
//    than the snapshot is carried into the staged tree by each store's
//    carrier (memory: tombstones, files removed, journal lines; chat: files
//    removed, journal lines; devices: unpaired machines dropped). Newer
//    knowledge is the folder being replaced, when it is still there, and
//    the newest snapshot's deletion records. The deletions then stay in the
//    data and in every later backup.
// 5. Each source goes live with two renames, old -> <folder>.replaced-<time>
//    and staged -> live (the staged copy is first moved, or across file
//    systems copied, next to its place). Every step is written first to
//    <stateDir>/restore-in-progress.json; a failure puts back what was
//    moved, and so does `npm run hub:restore -- --recover` after a crash
//    (recoverInterruptedRestore). Replaced folders are kept and named in
//    the report.
// 6. The hub config and SOUL file in the snapshot are put in
//    <stateDir>/restored/ for the owner to compare; the running ones are
//    never overwritten.

import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, copyFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import type { BackupSchedule, BackupStatus, RestoreRun } from "@nova/contracts/schemas/backup-status";
import { checkStagedTree, removeRestoringLeftovers, removeStagingLeftovers, stampOf } from "./folders.ts";
import { acquireDataLock, type DataLock } from "./lock.ts";
import { META_FILES, META_SOURCE, engineError, knownUnstable, verifyRestored } from "./service.ts";
import { MARKER_FILE, ensureStateDir, readStatus, syncDir, writeDurable, writeStatus, type StatusValidator } from "./state.ts";

export { checkStagedTree } from "./folders.ts";

/** How one source carries newer deletions into a staged copy of itself. */
export interface DeletionCarrier {
  /** Paths inside the source holding its deletion records (restored from the newest snapshot to read them). */
  paths: readonly string[];
  /** Applies the deletions recorded under `newer` to `staged`; answers how many restored items they removed. */
  carry(newer: string, staged: string): Promise<number>;
}

/** The phases of one source's swap, each written to the marker before it is done. */
export type SwapStep = "copy" | "move-old" | "swap" | "done";

export interface RestoreOptions {
  engine: BackupPort;
  /** Where each source lives (the same sources the hub backs up). */
  sources: BackupSource[];
  stateDir: string;
  /** Default: the newest snapshot. */
  snapshotId?: string;
  /** By source name: memory, chat, devices. */
  carriers?: Record<string, DeletionCarrier>;
  validateStatus: StatusValidator;
  /** For a status file written from scratch (the state folder was lost). */
  schedule: BackupSchedule;
  /** Go on when files differ from the manifest and this machine cannot know why, or the manifest is missing (--accept-unverified). */
  acceptUnverified?: boolean;
  log?: (line: string) => void;
  now?: () => Date;
  /** Test only: answer true to stop dead at a swap step, as a crash would (nothing cleaned up, the lock left). */
  crashAt?: (step: SwapStep, source: string) => boolean;
}

export interface RestoreReport {
  snapshotId: string;
  snapshotTime: string;
  /** Sources put back. */
  restored: string[];
  /** Folders that were replaced, kept beside their place: [source, kept path]. */
  replaced: [string, string][];
  checkedFiles: number;
  /** Files that differ from the manifest, restored because acceptUnverified was given. */
  unverified: number;
  /** Memories the snapshot holds that were deleted later: their files removed, their tombstones kept. */
  hiddenMemories: number;
  /** Chat messages the snapshot holds that were deleted later: left out. */
  droppedMessages: number;
  /** Paired machines the snapshot holds that were unpaired later: left out. */
  removedDevices: number;
  /** The hub config the snapshot held, saved for comparison. */
  restoredConfig?: string;
  /** The SOUL file the snapshot held, saved for comparison. */
  restoredSoul?: string;
  /** What did not go as it should after the data was in place (codes, in plain words). */
  warnings: string[];
}

/** The journal of a restore's steps (<stateDir>/restore-in-progress.json). Paths, so it lives in the 0700 state folder only. */
export interface RestoreMarker {
  version: 1;
  snapshotId: string;
  startedAt: string;
  pid: number;
  /** The restore's staging folder in the state folder. */
  work: string;
  /** Every folder had gone live: a crash after this is finished by cleaning up, not undone. */
  committed: boolean;
  steps: { source: string; path: string; sibling: string; kept?: string; step: SwapStep }[];
}

const codeOf = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(c) ? c.toLowerCase() : "error";
};

function readMarker(stateDir: string): RestoreMarker | undefined | "unreadable" {
  let text: string;
  try {
    text = readFileSync(join(stateDir, MARKER_FILE), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  try {
    const m = JSON.parse(text) as RestoreMarker;
    return m.version === 1 && Array.isArray(m.steps) && typeof m.work === "string" ? m : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Whether a restore was interrupted and not recovered (the hub refuses to start then). */
export function restoreInterrupted(stateDir: string): boolean {
  return readMarker(stateDir) !== undefined;
}

const saveMarker = (stateDir: string, m: RestoreMarker) => writeDurable(join(stateDir, MARKER_FILE), `${JSON.stringify(m)}\n`);
const clearMarker = (stateDir: string) => {
  rmSync(join(stateDir, MARKER_FILE), { force: true });
  syncDir(stateDir);
};

/**
 * Puts every folder a restore moved back as it was, by the marker's steps
 * (the last step of each source was written before it was done, so the
 * folders are looked at, not assumed). A committed restore is finished
 * instead: only its staging is removed.
 */
function rollBack(m: RestoreMarker): void {
  if (!m.committed) {
    for (const s of [...m.steps].reverse()) {
      // "swap"/"done" with the staged copy gone from beside its place: the live place holds restored data.
      if ((s.step === "swap" || s.step === "done") && !existsSync(s.sibling)) rmSync(s.path, { recursive: true, force: true });
      // The replaced folder goes back wherever the live place is empty ("copy": it was never moved).
      if (s.step !== "copy" && s.kept !== undefined && existsSync(s.kept) && !existsSync(s.path)) renameSync(s.kept, s.path);
      rmSync(s.sibling, { recursive: true, force: true });
      syncDir(dirname(s.path));
    }
  }
  rmSync(m.work, { recursive: true, force: true });
}

function recordRestore(o: { stateDir: string; validateStatus: StatusValidator; schedule: BackupSchedule; now: () => Date; log: (l: string) => void }, change: (s: BackupStatus) => void): void {
  const prev = readStatus(o.stateDir, o.validateStatus);
  const status: BackupStatus = prev ?? { updatedAt: o.now().toISOString(), engine: "ready", schedule: o.schedule, snapshots: 0 };
  change(status);
  status.updatedAt = o.now().toISOString();
  try {
    writeStatus(o.stateDir, status, o.validateStatus);
  } catch {
    o.log("restore: the status file could not be written");
  }
}

export interface RecoverOptions {
  stateDir: string;
  sources: BackupSource[];
  validateStatus: StatusValidator;
  schedule: BackupSchedule;
  log?: (line: string) => void;
  now?: () => Date;
}

/**
 * After a restore was interrupted (npm run hub:restore -- --recover): puts
 * back every folder it had moved (or, when it had put every folder in
 * place, finishes it), removes its leftovers and lets go of the lock.
 * Answers what it did.
 */
export function recoverInterruptedRestore(o: RecoverOptions): Result<{ outcome: "nothing" | "rolled-back" | "finished"; snapshotId?: string }> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  ensureStateDir(o.stateDir);
  const lock = acquireDataLock(o.stateDir, "restore", log, { recovering: true });
  if (!lock.ok) return lock;
  try {
    const m = readMarker(o.stateDir);
    if (m === "unreadable") return err(new NovaUnavailableError(`the restore's journal of steps (${MARKER_FILE} in the backup state folder) cannot be read; compare each data folder with its .replaced- copy by hand`));
    try {
      if (m) rollBack(m);
      removeStagingLeftovers(o.stateDir);
      removeRestoringLeftovers(o.sources);
    } catch (e) {
      return err(new NovaUnavailableError(`putting the folders back failed (${codeOf(e)}); nothing more was changed, run --recover again`));
    }
    clearMarker(o.stateDir);
    const outcome = m === undefined ? "nothing" : m.committed ? "finished" : "rolled-back";
    recordRestore({ ...o, now, log }, (s) => {
      delete s.restoreInProgress;
      if (outcome === "rolled-back") s.lastRestore = { at: now().toISOString(), outcome: "failed", code: "interrupted", ...(m ? { snapshotId: m.snapshotId } : {}) };
    });
    log(`restore: recovery ${outcome}`);
    return ok({ outcome, ...(m ? { snapshotId: m.snapshotId } : {}) });
  } finally {
    lock.value.release();
  }
}

export async function restoreFromBackup(o: RestoreOptions): Promise<Result<RestoreReport>> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  const ctx = { stateDir: o.stateDir, validateStatus: o.validateStatus, schedule: o.schedule, now, log };
  ensureStateDir(o.stateDir);
  const names = new Set(o.sources.map((s) => s.name));
  if (names.has(META_SOURCE)) return err(new NovaInvalidInputError(`"${META_SOURCE}" is not a data source`));

  const lock = acquireDataLock(o.stateDir, "restore", log);
  if (!lock.ok) return lock;
  let crashed = false;
  let work: string | undefined;
  try {
    if (restoreInterrupted(o.stateDir)) return err(new NovaConflictError("a restore was interrupted; put it back first: npm run hub:restore -- --recover"));
    removeStagingLeftovers(o.stateDir);
    removeRestoringLeftovers(o.sources);
    const r = await restoreLocked(o, lock.value, ctx, (w) => (work = w), () => (crashed = true));
    return r;
  } finally {
    if (!crashed) {
      if (work) rmSync(work, { recursive: true, force: true });
      recordRestore(ctx, (s) => delete s.restoreInProgress);
      lock.value.release();
    }
  }
}

async function restoreLocked(
  o: RestoreOptions,
  lock: DataLock,
  ctx: Parameters<typeof recordRestore>[0],
  setWork: (w: string) => void,
  setCrashed: () => void,
): Promise<Result<RestoreReport>> {
  const { log, now } = ctx;
  const fail = (e: NovaError, snapshotId?: string): Result<RestoreReport> => {
    log(`restore: refused or failed (${e.code})`);
    recordRestore(ctx, (s) => (s.lastRestore = { at: now().toISOString(), outcome: "failed", code: e.code, ...(snapshotId ? { snapshotId } : {}) }));
    return err(e);
  };

  const list = await o.engine.snapshots();
  if (!list.ok) return fail(engineError(list.error));
  if (list.value.length === 0) return fail(new NovaNotFoundError("the backup repository holds no snapshot"));
  const newest = list.value.at(-1)!;
  const snap = o.snapshotId === undefined ? newest : list.value.find((s) => s.id === o.snapshotId);
  if (!snap) return fail(new NovaNotFoundError("no snapshot with that id"));
  recordRestore(ctx, (s) => (s.restoreInProgress = { startedAt: lock.info.startedAt, snapshotId: snap.id, pid: process.pid }));

  const work = join(o.stateDir, `restore-${randomBytes(6).toString("hex")}`);
  setWork(work);
  const staging = join(work, "staging");
  const r = await o.engine.restore({ snapshotId: snap.id, target: staging });
  if (!r.ok) return fail(engineError(r.error), snap.id);
  const shape = await checkStagedTree(staging).catch((e: unknown) => ({ ok: false as const, problem: `unreadable (${codeOf(e)})`, count: 1 }));
  if (!shape.ok) return fail(new NovaUnavailableError(`the snapshot holds ${shape.count} ${shape.problem}(s); a restore puts back folders and plain files only, so nothing was restored`), snap.id);

  // Newer knowledge from the newest snapshot: its deletion records, and the unstable lists it carries.
  const newerSnapshot = snap.id !== newest.id ? join(work, "newest") : undefined;
  const inSnapshot = o.sources.filter((s) => snap.sources.includes(s.name) && existsSync(join(staging, s.name)));
  if (newerSnapshot) {
    const paths = [`${META_SOURCE}/${META_FILES.unstable}`, ...inSnapshot.flatMap((s) => (o.carriers?.[s.name]?.paths ?? []).map((p) => `${s.name}/${p}`))];
    const nr = await o.engine.restore({ snapshotId: newest.id, target: newerSnapshot, paths });
    if (!nr.ok) return fail(engineError(nr.error), snap.id);
    const nshape = await checkStagedTree(newerSnapshot).catch(() => ({ ok: false as const, problem: "unreadable", count: 1 }));
    if (!nshape.ok) return fail(new NovaUnavailableError(`the newest snapshot holds ${nshape.count} ${nshape.problem}(s) where its deletion records are; nothing was restored`), snap.id);
  }

  const unstable = knownUnstable(o.stateDir, snap.id, newerSnapshot ? [newerSnapshot, staging] : [staging]);
  const verdict = await verifyRestored(staging, unstable);
  let checkedFiles = 0;
  let unverified = 0;
  if (!verdict.ok) {
    if (!o.acceptUnverified) {
      return fail(new NovaUnavailableError(`the snapshot cannot be checked (${verdict.code}): it carries no list of what it holds. Nothing was restored. To restore it anyway, unchecked, run the restore again with --accept-unverified`), snap.id);
    }
    unverified = -1;
  } else {
    const c = verdict.check;
    checkedFiles = c.checked;
    const bad = c.mismatched + c.missing;
    if (bad > 0 && unstable !== undefined) {
      return fail(new NovaUnavailableError(`${bad} file(s) in the snapshot do not match what was backed up; nothing was restored`), snap.id);
    }
    if (bad > 0 && !o.acceptUnverified) {
      return fail(
        new NovaUnavailableError(
          `${bad} file(s) in the snapshot differ from its list of what it holds, and this machine does not know which files changed while that backup ran (the backup state folder is gone). Nothing was restored. If you accept that, run the restore again with --accept-unverified`,
        ),
        snap.id,
      );
    }
    unverified = bad;
  }

  // Deletion wins: carry newer deletions into the staged tree.
  const carried: Record<string, number> = {};
  for (const s of inSnapshot) {
    const carrier = o.carriers?.[s.name];
    if (!carrier) continue;
    const from = [s.path, ...(newerSnapshot ? [join(newerSnapshot, s.name)] : [])].filter((p) => existsSync(p));
    try {
      for (const f of from) carried[s.name] = (carried[s.name] ?? 0) + (await carrier.carry(f, join(staging, s.name)));
    } catch (e) {
      return fail(new NovaUnavailableError(`deletions made after the snapshot could not be carried into the ${s.name} folder (${codeOf(e)}); nothing was restored`), snap.id);
    }
  }

  // Each source goes live by itself, every step journaled first; a failure puts back what was moved.
  const at = stampOf(now());
  const marker: RestoreMarker = { version: 1, snapshotId: snap.id, startedAt: lock.info.startedAt, pid: process.pid, work, committed: false, steps: [] };
  const replaced: [string, string][] = [];
  const crash = (step: SwapStep, source: string) => {
    if (o.crashAt?.(step, source)) {
      setCrashed();
      return true;
    }
    return false;
  };
  try {
    saveMarker(o.stateDir, marker);
    for (const s of inSnapshot) {
      mkdirSync(dirname(s.path), { recursive: true, mode: 0o700 });
      const step: RestoreMarker["steps"][number] = { source: s.name, path: s.path, sibling: join(dirname(s.path), `.${basename(s.path)}.restoring-${at}`), step: "copy" };
      marker.steps.push(step);
      saveMarker(o.stateDir, marker);
      if (crash("copy", s.name)) return err(new NovaUnavailableError("simulated crash"));
      try {
        renameSync(join(staging, s.name), step.sibling);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
        // Another file system: copied next to its place (a partial copy is removed by the roll-back).
        cpSync(join(staging, s.name), step.sibling, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
      }
      if (existsSync(s.path)) {
        step.kept = `${s.path}.replaced-${at}`;
        step.step = "move-old";
        saveMarker(o.stateDir, marker);
        if (crash("move-old", s.name)) return err(new NovaUnavailableError("simulated crash"));
        renameSync(s.path, step.kept);
      }
      step.step = "swap";
      saveMarker(o.stateDir, marker);
      if (crash("swap", s.name)) return err(new NovaUnavailableError("simulated crash"));
      renameSync(step.sibling, s.path);
      syncDir(dirname(s.path));
      step.step = "done";
      saveMarker(o.stateDir, marker);
      if (crash("done", s.name)) return err(new NovaUnavailableError("simulated crash"));
      if (step.kept) replaced.push([s.name, step.kept]);
    }
    marker.committed = true;
    saveMarker(o.stateDir, marker);
  } catch (e) {
    try {
      rollBack(marker);
      clearMarker(o.stateDir);
    } catch (e2) {
      return fail(new NovaUnavailableError(`the restored data could not be put in place (${codeOf(e)}), and putting the folders back failed too (${codeOf(e2)}): run npm run hub:restore -- --recover`), snap.id);
    }
    return fail(new NovaUnavailableError(`the restored data could not be put in place (${codeOf(e)}); everything was put back as it was`), snap.id);
  }

  // The data is in place. What follows can fail without undoing it: it is said, not hidden.
  const warnings: string[] = [];
  const keepCopy = (name: string, what: string): string | undefined => {
    const from = join(staging, META_SOURCE, name);
    if (!existsSync(from)) return undefined;
    const to = join(o.stateDir, "restored", name.replace(/(\.[a-z]+)$/, `.${snap.id}$1`));
    try {
      mkdirSync(join(o.stateDir, "restored"), { recursive: true, mode: 0o700 });
      copyFileSync(from, to);
      return to;
    } catch (e) {
      warnings.push(`${what} from that backup could not be saved for you to compare (${codeOf(e)})`);
      return undefined;
    }
  };
  const restoredConfig = keepCopy(META_FILES.hubConfig, "the hub config");
  const restoredSoul = keepCopy(META_FILES.soul, "the SOUL file");
  try {
    clearMarker(o.stateDir);
  } catch (e) {
    warnings.push(`the restore's journal of steps could not be removed (${codeOf(e)}); run npm run hub:restore -- --recover before starting the hub`);
  }

  const hiddenMemories = carried["memory"] ?? 0;
  const droppedMessages = carried["chat"] ?? 0;
  const removedDevices = carried["devices"] ?? 0;
  const unverifiedCount = Math.max(unverified, 0);
  recordRestore(ctx, (s) => {
    s.lastRestore = {
      at: now().toISOString(),
      outcome: "ok",
      snapshotId: snap.id,
      hiddenMemories,
      droppedMessages,
      removedDevices,
      ...(unverified !== 0 ? { code: unverified < 0 ? "unverified-manifest" : "unverified-files", unverified: unverifiedCount } : {}),
    };
  });
  log(`restore: snapshot ${snap.id} put back (${inSnapshot.length} source(s), ${checkedFiles} files checked, ${unverifiedCount} unverified, ${hiddenMemories} deleted memories, ${droppedMessages} deleted messages, ${removedDevices} unpaired machines left out)`);
  return ok({
    snapshotId: snap.id,
    snapshotTime: snap.time,
    restored: inSnapshot.map((s) => s.name),
    replaced,
    checkedFiles,
    unverified: unverified < 0 ? -1 : unverifiedCount,
    hiddenMemories,
    droppedMessages,
    removedDevices,
    ...(restoredConfig ? { restoredConfig } : {}),
    ...(restoredSoul ? { restoredSoul } : {}),
    warnings,
  });
}
