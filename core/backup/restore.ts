// Restore: put a snapshot back in place of the hub's data, with the hub
// stopped. Design: docs/plans/phase1-backup-restore.md ("How restore works").
//
// 1. The data lock (lock.ts) is taken for the whole restore (by the restore
//    command before it asks the owner, or here): refused while the hub holds
//    it, and the hub does not start while the restore does. Leftovers of a
//    crashed restore (restore-* staging folders, .<folder>.restoring-*
//    copies) are removed first; an interrupted restore that has not been
//    recovered (restore-in-progress.json) refuses a new one.
// 2. The snapshot (default: the newest) is restored into a staging folder in
//    the state folder and prepared (folders.ts prepareStagedTree, the same as
//    the restore-proof): hard links become separate copies (restic restores
//    them as links); it goes no further when it holds a symbolic link or a
//    special file (a snapshot is data from outside: a link could carry a
//    later write out of the data folder).
// 3. Deletion records are read from EVERY snapshot newer than this one (only
//    the carriers' paths: tombstones, journals, devices.json; ids and
//    times, no content, so cheap), in order, through the same checks. A
//    newer snapshot can be another hub's (the disk was lost and the hub set
//    up again before this restore): the one before it still holds the
//    deletions. A newer snapshot that cannot be read refuses the restore
//    (code newer-unread): it could hold a deletion. The owner can go on with
//    --accept-unread-newer (acceptUnreadNewer); the report then says how
//    many were not read and that deletions recorded only there may come
//    back. The same goes for what the carriers cannot read of the records in
//    a newer snapshot or in the folders being replaced (devices.json emptied,
//    a journal damaged; a file that is not there is not one): refused unless
//    accepted. One kind needs no answer: a memory's tombstone names its
//    memory, so one that cannot be read keeps it hidden (memory carrier).
//    A snapshot the retention policy removed cannot be read. While one
//    hub (and what is restored from its backups) uses the repository nothing
//    is lost by that: what a snapshot recorded is in every later one. A hub
//    set up again from nothing on the same repository breaks that chain: its
//    snapshots do not hold the old hub's deletions, and its retention can
//    remove the old hub's last snapshot and keep an earlier one. Deletions
//    recorded only in the removed one are then unknown here. The report
//    counts the backups "still kept", and says the removed ones are not read.
// 4. It is checked against the manifest it carries. The files that changed
//    while it was taken are known from the state folder, or from a later
//    snapshot's meta (each carries the lists of the earlier ones); they are
//    checked by schema (schemaCheck), every other file byte for byte. On a
//    new machine that cannot know the newest snapshot's list, a file the hub
//    rewrites in place (devices.json, a journal) that differs is checked by
//    schema too, so the common disaster path (the newest snapshot, a wiped
//    machine) needs no flag. A file that does not match, or a missing
//    manifest, refuses the restore; the owner can pass --accept-unverified
//    (acceptUnverified) to go on anyway, and the report says how many files
//    differ.
// 5. Deletion wins (ADR 0001): every deletion Nova knows of that is newer
//    than the snapshot is carried into the staged tree by each store's
//    carrier (memory: tombstones, files removed, journal lines; chat: files
//    removed, journal lines; devices: machines unpaired since dropped, by
//    device id or key fingerprint, whatever hub key the record comes from).
//    A memory whose file was only removed by hand is not such a deletion: it
//    comes back, and the report says so (D6).
//    Newer knowledge is every newer snapshot (oldest first) and then the
//    folder being replaced, when it is still there. The deletions then stay
//    in the data and in every later backup.
// 6. Each source goes live with two renames, old -> <folder>.replaced-<time>
//    and staged -> live (the staged copy is first moved, or across file
//    systems copied, next to its place). Every step is written first to
//    <stateDir>/restore-in-progress.json; a failure puts back what was
//    moved, and so does `npm run hub:restore -- --recover` after a crash
//    (recoverInterruptedRestore). Putting back never removes a copy unless
//    the other one is verified in place: when the replaced folder is gone,
//    the restored copy stays (and is said). Replaced folders are kept and
//    named in the report.
//    Every folder of the staged tree is made writable while carriers work on
//    it and it is moved, and gets its own mode back once it is beside its
//    place (folders.ts openFolders, placeTree): any can be read-only.
//    Removing what is no longer needed never undoes or hides the outcome: it
//    is done last, and what could not be removed is said.
// 7. The hub config and SOUL file in the snapshot are put in
//    <stateDir>/restored/; the restore command offers to put them where the
//    hub config says they go (putBackRestoredFile), after the owner types
//    "put back", the file there kept beside it. Otherwise they stay there
//    for the owner to compare, and the report says so.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, copyFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import type { BackupSchedule, BackupStatus, RestoreRun } from "@nova/contracts/schemas/backup-status";
import { findLeftovers, openFolders, placeTree, prepareStagedTree, problemCode, removeRestoringLeftovers, removeStagingLeftovers, removeTree, resolveSourceRoot, sourcePlaces, mountsUnder, stampOf, systemMountPoints, unrestorable, type FolderModes, type MountList } from "./folders.ts";
import { checkRepository, knownRepository, rememberRepository } from "./repository.ts";
import type { SchemaCheck } from "./manifest.ts";
import { acquireDataLock, type DataLock } from "./lock.ts";
import { META_FILES, META_SOURCE, engineError, knownUnstable, verifyRestored } from "./service.ts";
import { hubKeyIn, publishEmpty, readEmpty } from "./empty.ts";
import { MARKER_FILE, STATUS_FILE, ensureStateDir, readStatus, syncDir, writeDurable, writeStatus, type StatusValidator } from "./state.ts";

export { checkStagedTree } from "./folders.ts";

/** How one source carries newer deletions into a staged copy of itself. */
export interface DeletionCarrier {
  /** Paths inside the source holding its deletion records (restored from every newer snapshot to read them). */
  paths: readonly string[];
  /** Applies the deletions recorded under each of `newer` (oldest first) to `staged`; answers how many restored items they removed. */
  carry(newer: readonly string[], staged: string): Promise<number>;
  /**
   * What of the deletion records under `root` (the source in a newer snapshot,
   * or the folder being replaced) is there and cannot be read: file names of
   * the store's own (".journal"), [] when all of it was read.
   */
  unread?(root: string): Promise<string[]>;
  /** After carry: how many items in `staged` stay hidden because their deletion record cannot be read. */
  hiddenUnread?(staged: string): Promise<number>;
  /** After carry: how many items newer knowledge says are gone, but not for good, come back with `staged`. */
  cameBack?(newer: readonly string[], staged: string): Promise<number>;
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
  /** Go on when a newer snapshot, or deletion records in one or in the folders being replaced, cannot be read, so deletions recorded only there may come back (--accept-unread-newer). */
  acceptUnreadNewer?: boolean;
  /** With acceptUnreadNewer: shown exactly what could not be read, when something could not; false stops the restore. Default: goes on. */
  confirmUnread?: (found: readonly UnreadDeletions[]) => Promise<boolean>;
  /** Checks a file the hub rewrites in place by its schema (manifest.ts SchemaCheck). */
  schemaCheck?: SchemaCheck;
  /** The data lock, when the caller already holds it (the restore command takes it before it asks the owner); it then releases it too. */
  lock?: DataLock;
  log?: (line: string) => void;
  now?: () => Date;
  /** Called right before the first folder is touched: from here an interruption needs --recover. */
  beforeChanges?: () => void;
  /** Test only: answer true to stop dead at a swap step, as a crash would (nothing cleaned up, the lock left). */
  crashAt?: (step: SwapStep, source: string) => boolean;
}

/** Deletion records a restore could not read. */
export interface UnreadDeletions {
  /** A newer backup, or the folder there now. */
  where: { snapshotId: string; time: string } | { folder: string };
  /** "<source>/<file>" or an error code in a backup; file names in a folder. */
  what: string[];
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
  /** Memories the snapshot holds that were deleted in Nova later: their files removed, their tombstones kept. */
  hiddenMemories: number;
  /** Memories whose files had been removed by hand since the snapshot, and are back. */
  returnedMemories: number;
  /** Chat messages the snapshot holds that were deleted later: left out. */
  droppedMessages: number;
  /** Paired machines the snapshot holds that were unpaired later: left out. */
  removedDevices: number;
  /** Snapshots newer than this one, whose deletion records were read. */
  newerSnapshots: number;
  /** Of those, the ones that could not be read (restored anyway: acceptUnreadNewer). Deletions recorded only there may have come back. */
  unreadNewerSnapshots: number;
  /** Sources whose folder, the one replaced, held deletion records that could not all be read (restored anyway: acceptUnreadNewer). */
  unreadFolders: string[];
  /** Memories the snapshot holds whose deletion record cannot be read: back, hidden. */
  unreadableDeletions: number;
  /** Hard-linked files that came back as separate copies. */
  materialized: number;
  /** The hub config the snapshot held, saved for comparison. */
  restoredConfig?: string;
  /** The SOUL file the snapshot held, saved for comparison. */
  restoredSoul?: string;
  /** What did not go as it should after the data was in place (codes, in plain words). */
  warnings: string[];
}

/** The journal of a restore's steps (<stateDir>/restore-in-progress.json). Paths, so it lives in the 0700 state folder only. */
/** What putting one folder back did. */
export type PutBack = "put-back" | "restored-kept" | "untouched" | "missing";

export interface RestoreMarker {
  version: 1;
  snapshotId: string;
  startedAt: string;
  pid: number;
  /** The restore's staging folder in the state folder. */
  work: string;
  /** Every folder had gone live: a crash after this is finished by cleaning up, not undone. */
  committed: boolean;
  /** `back`: what putting it back did, once it is done (a rerun would not see it any more). */
  steps: { source: string; path: string; sibling: string; kept?: string; step: SwapStep; back?: PutBack }[];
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

const present = (p: string) => lstatSync(p, { throwIfNoEntry: false }) !== undefined;

/**
 * Puts every folder a restore moved back as it was, by the marker's steps
 * (the last step of each source was written before it was done, so the
 * folders are looked at, not assumed). A copy is removed only when the other
 * one is verified in place: when the folder a restore replaced is gone (by
 * hand), the restored copy is put in place rather than lost. A committed
 * restore is finished instead: nothing is moved. The caller removes the
 * staging; a copy that cannot be removed does not stop the putting back (it
 * is a leftover, said as one). What was done to each folder is kept in the
 * marker before its copy goes, so a rerun (a later folder failed) still knows
 * it. Answers what happened to each source.
 */
function rollBack(m: RestoreMarker, stateDir: string): { source: string; outcome: PutBack }[] {
  const out: { source: string; outcome: PutBack }[] = [];
  if (!m.committed) {
    for (const s of [...m.steps].reverse()) {
      const live = present(s.path);
      const kept = s.kept !== undefined && present(s.kept);
      const sib = present(s.sibling);
      let outcome: PutBack;
      let drop = false; // the restored copy beside the folder goes
      if (s.back !== undefined && live) {
        outcome = s.back;
        drop = s.back !== "restored-kept" && sib;
      } else if (s.step === "copy") {
        // Nothing was moved: only the restored copy on its way in goes.
        drop = sib;
        outcome = "untouched";
      } else if ((s.step === "swap" || s.step === "done") && !sib && live) {
        // The live place holds the restored copy: it goes back beside it, and is removed last.
        if (s.kept === undefined) {
          renameSync(s.path, s.sibling); // nothing was there before
          drop = true;
          outcome = "put-back";
        } else if (kept) {
          renameSync(s.path, s.sibling);
          renameSync(s.kept, s.path);
          drop = true;
          outcome = "put-back";
        } else outcome = "restored-kept";
      } else if (live) {
        // The folder was never moved away (or is back): the restored copy beside it goes.
        drop = sib;
        outcome = "put-back";
      } else if (kept) {
        renameSync(s.kept!, s.path);
        drop = sib;
        outcome = "put-back";
      } else if (s.kept === undefined) {
        drop = sib; // nothing was there before
        outcome = "put-back";
      } else if (sib) {
        // The replaced folder is gone: the restored copy is the only one left, so it goes in place.
        renameSync(s.sibling, s.path);
        outcome = "restored-kept";
      } else outcome = "missing";
      syncDir(dirname(s.path));
      s.back = outcome;
      try {
        saveMarker(stateDir, m);
      } catch {
        // Only a rerun's words depend on it; the folders are put back all the same.
      }
      if (drop) removeTree(s.sibling);
      out.push({ source: s.source, outcome });
    }
  }
  return out.reverse();
}

function recordRestore(o: { stateDir: string; validateStatus: StatusValidator; schedule: BackupSchedule; now: () => Date; log: (l: string) => void }, change: (s: BackupStatus) => void): void {
  const prev = readStatus(o.stateDir, o.validateStatus);
  // One that cannot be read is left as it is: that it is damaged is all that is known.
  if (!prev && existsSync(join(o.stateDir, STATUS_FILE))) return o.log("restore: the status file cannot be read; left as it is");
  // No status here: nothing is known of the backups but what the restore finds (restoreOnly).
  const status: BackupStatus = prev ?? { updatedAt: o.now().toISOString(), engine: "ready", schedule: o.schedule, snapshots: 0, restoreOnly: true };
  change(status);
  status.updatedAt = o.now().toISOString();
  try {
    writeStatus(o.stateDir, status, o.validateStatus);
  } catch {
    o.log("restore: the status file could not be written");
  }
}

/** After a restore put data in place: whether it is the hub's, or an empty hub's (empty.ts). */
function noteDataInPlace(s: BackupStatus, stateDir: string, sources: readonly BackupSource[]): void {
  if (s.restoreOnly) s.dataRestored = true;
  publishEmpty(s, readEmpty(stateDir), hubKeyIn(sources.find((x) => x.name === "devices")?.path));
}

/** Records in the status the plain text that could not be removed, as it is on disk now. */
function noteLeftovers(s: BackupStatus, stateDir: string, sources: readonly BackupSource[]): void {
  const left = findLeftovers(stateDir, sources);
  if (left.length > 0) s.leftovers = left;
  else delete s.leftovers;
}

/**
 * A restore cancelled before it touched a folder (Ctrl-C): its staging and
 * its note in the status file go. Does nothing once the journal of steps is
 * there. The caller holds the data lock.
 */
export function cancelRestore(o: { stateDir: string; validateStatus: StatusValidator; schedule: BackupSchedule }): void {
  if (restoreInterrupted(o.stateDir)) return;
  removeStagingLeftovers(o.stateDir);
  if (readStatus(o.stateDir, o.validateStatus)?.restoreInProgress) recordRestore({ ...o, now: () => new Date(), log: () => {} }, (s) => delete s.restoreInProgress);
}

/** Why these sources' folders cannot be replaced by a restore of `snapshot`, in plain words; undefined when they can. */
export function cannotReplace(sources: readonly BackupSource[], snapshot: { sources: readonly string[] }, mounts: ReadonlySet<string> | undefined = systemMountPoints()): string | undefined {
  const words = {
    "dangling-link": "is a symbolic link that points nowhere; plug in or make the folder it points at, or remove the link",
    "mount-point": "is a mount point (a disk or volume is mounted there), and a restore replaces a folder by renaming it, which a mount point does not allow; unmount it, or keep the data in a folder inside the mounted disk and set the hub config to that folder",
    "holds-mount": "has something mounted inside it",
  };
  const where = (path: string) => (mounts ? ` (${mountsUnder(path, mounts).join(", ")})` : "");
  const found = sources.map(resolveSourceRoot).flatMap((s) => {
    let why: ReturnType<typeof unrestorable>;
    try {
      why = snapshot.sources.includes(s.name) ? unrestorable(s.path, mounts) : undefined;
    } catch (e) {
      return [`the ${s.name} folder cannot be looked into (${codeOf(e)}); check its permissions and those of the folders it is in`];
    }
    if (why === "holds-mount") return [`the ${s.name} folder ${words[why]}${where(s.path)}: a restore would move it away together with the folder, and what is mounted there is not Nova's to replace; unmount it, restore, then mount it again`];
    return why ? [`the ${s.name} folder ${words[why]}`] : [];
  });
  return found.length > 0 ? found.join("; ") : undefined;
}

export interface RecoverOptions {
  stateDir: string;
  sources: BackupSource[];
  validateStatus: StatusValidator;
  schedule: BackupSchedule;
  log?: (line: string) => void;
  now?: () => Date;
  /** The owner looked at the folders and wants an unreadable journal of steps set aside (outcome "unreadable" otherwise). */
  setAside?: boolean;
  /** Test only. Default: the machine's mounts. */
  mounts?: MountList;
}

/**
 * After a restore was interrupted (npm run hub:restore -- --recover): puts
 * back every folder it had moved (or, when it had put every folder in
 * place, finishes it), removes its leftovers and lets go of the lock.
 * Answers what it did. A journal of steps that cannot be read says nothing
 * of what was moved: nothing is touched (outcome "unreadable"); with
 * `setAside` (the owner saw the folders) it is renamed out of the way, unless a
 * folder is missing while a copy of it is there ("misplaced": that copy may be
 * the only one, and the next start would begin with an empty folder).
 */
export function recoverInterruptedRestore(o: RecoverOptions): Result<{ outcome: "nothing" | "rolled-back" | "finished" | "unreadable" | "misplaced" | "set-aside"; snapshotId?: string; sources: { source: string; outcome: PutBack }[] }> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  ensureStateDir(o.stateDir);
  const lock = acquireDataLock(o.stateDir, "restore", log, { recovering: true });
  if (!lock.ok) return lock;
  try {
    const m = readMarker(o.stateDir);
    if (m === "unreadable") {
      if (sourcePlaces(o.sources).some((p) => !p.there && p.copies.length > 0)) return ok({ outcome: "misplaced", sources: [] });
      if (!o.setAside) return ok({ outcome: "unreadable", sources: [] });
      try {
        renameSync(join(o.stateDir, MARKER_FILE), join(o.stateDir, `${MARKER_FILE}.unreadable-${stampOf(now())}`));
        syncDir(o.stateDir);
      } catch (e) {
        return err(new NovaUnavailableError(`the restore's journal of steps could not be set aside (${codeOf(e)})`));
      }
      recordRestore({ ...o, now, log }, (s) => {
        delete s.restoreInProgress;
        s.lastRestore = { at: now().toISOString(), outcome: "failed", code: "interrupted" };
      });
      log("restore: an unreadable journal of steps was set aside");
      return ok({ outcome: "set-aside", sources: [] });
    }
    // Never through a mount: the owner may have mounted something in a restored copy since it went live.
    const mounts = (o.mounts ?? systemMountPoints)();
    const mounted = m && !m.committed && mounts ? m.steps.flatMap((s) => [...mountsUnder(s.sibling, mounts), ...(s.step === "swap" || s.step === "done" ? mountsUnder(s.path, mounts) : [])]) : [];
    if (mounted.length > 0) return err(new NovaConflictError(`something is mounted inside a folder that has to be moved (${[...new Set(mounted)].join(", ")}); nothing was changed. Unmount it, then run --recover again`));
    let sources: { source: string; outcome: PutBack }[] = [];
    try {
      if (m) sources = rollBack(m, o.stateDir);
      clearMarker(o.stateDir);
    } catch (e) {
      return err(new NovaUnavailableError(`putting the folders back failed (${codeOf(e)}); nothing more was changed, run --recover again`));
    }
    // Only once every step is settled: a .restoring- copy can be the only data left until then.
    removeStagingLeftovers(o.stateDir);
    removeRestoringLeftovers(o.sources);
    const outcome = m === undefined ? "nothing" : m.committed ? "finished" : "rolled-back";
    recordRestore({ ...o, now, log }, (s) => {
      delete s.restoreInProgress;
      noteLeftovers(s, o.stateDir, o.sources);
      if (outcome === "finished" && m) {
        noteDataInPlace(s, o.stateDir, o.sources);
        // Unless the restore got as far as recording it itself.
        const r = s.lastRestore;
        if (r?.outcome !== "ok" || r.snapshotId !== m.snapshotId || r.at < m.startedAt) s.lastRestore = { at: now().toISOString(), outcome: "ok", snapshotId: m.snapshotId };
      }
      if (outcome === "rolled-back") s.lastRestore = { at: now().toISOString(), outcome: "failed", code: "interrupted", ...(m ? { snapshotId: m.snapshotId } : {}) };
    });
    log(`restore: recovery ${outcome}${sources.length ? ` (${sources.map((x) => `${x.source}: ${x.outcome}`).join(", ")})` : ""}`);
    return ok({ outcome, ...(m ? { snapshotId: m.snapshotId } : {}), sources });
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
  // A source folder that is a symbolic link is restored into the folder it points at.
  const opts: RestoreOptions = { ...o, sources: o.sources.map(resolveSourceRoot) };

  let lock: DataLock;
  if (o.lock) lock = o.lock;
  else {
    const taken = acquireDataLock(o.stateDir, "restore", log);
    if (!taken.ok) return taken;
    lock = taken.value;
  }
  let crashed = false;
  let work: string | undefined;
  try {
    if (restoreInterrupted(o.stateDir)) return err(new NovaConflictError("a restore was interrupted; put it back first: npm run hub:restore -- --recover"));
    removeStagingLeftovers(o.stateDir);
    removeRestoringLeftovers(opts.sources);
    const r = await restoreLocked(opts, lock, ctx, (w) => (work = w), () => (crashed = true));
    return r;
  } finally {
    if (!crashed) {
      const code = work ? removeTree(work, { novaOnly: true }) : undefined;
      if (code !== undefined) log(`restore: the staging folder holds plain text and could not be removed (${code})`);
      recordRestore(ctx, (s) => {
        delete s.restoreInProgress;
        noteLeftovers(s, o.stateDir, opts.sources);
      });
      if (!o.lock) lock.release();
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
  const fail = (e: NovaError, snapshotId?: string, code: string = e.code): Result<RestoreReport> => {
    log(`restore: refused or failed (${code})`);
    recordRestore(ctx, (s) => (s.lastRestore = { at: now().toISOString(), outcome: "failed", code, ...(snapshotId ? { snapshotId } : {}) }));
    return err(e);
  };

  const list = await o.engine.snapshots();
  if (!list.ok) return fail(engineError(list.error));
  if (list.value.length === 0) return fail(new NovaNotFoundError("the backup repository holds no snapshot"));
  const newest = list.value.at(-1)!;
  const snap = o.snapshotId === undefined ? newest : list.value.find((s) => s.id === o.snapshotId);
  if (!snap) return fail(new NovaNotFoundError("no snapshot with that id"));
  const blocked = cannotReplace(o.sources, snap);
  if (blocked) return fail(new NovaConflictError(`${blocked}. Nothing was restored`), snap.id);
  const newerList = list.value.slice(list.value.indexOf(snap) + 1);
  recordRestore(ctx, (s) => {
    s.restoreInProgress = { startedAt: lock.info.startedAt, snapshotId: snap.id, pid: process.pid };
    if (s.restoreOnly) Object.assign(s, { snapshots: list.value.length, latestSnapshot: { id: newest.id, time: newest.time } });
  });

  const work = join(o.stateDir, `restore-${randomBytes(6).toString("hex")}`);
  setWork(work);
  const staging = join(work, "staging");
  const r = await o.engine.restore({ snapshotId: snap.id, target: staging });
  if (!r.ok) return fail(engineError(r.error), snap.id);
  const shape = await prepareStagedTree(staging);
  if (!shape.ok) return fail(new NovaUnavailableError(`the snapshot holds ${shape.count} ${shape.problem}(s); a restore puts back folders and plain files only, so nothing was restored`), snap.id, problemCode(shape.problem));

  // Newer knowledge from EVERY newer snapshot (oldest first): its deletion records, and the unstable lists it carries.
  const inSnapshot = o.sources.filter((s) => snap.sources.includes(s.name) && existsSync(join(staging, s.name)));
  const newerRoots: string[] = [];
  let unread = 0;
  const unreadWhat = new Set<string>();
  const unreadList: UnreadDeletions[] = [];
  const unreadIn = async (source: string, root: string): Promise<string[]> => {
    if (!o.carriers?.[source]) return [];
    try {
      return lstatSync(root).isDirectory() ? ((await o.carriers[source].unread?.(root)) ?? []) : ["not-a-folder"];
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : [codeOf(e)];
    }
  };
  for (const [i, n] of newerList.entries()) {
    const target = join(work, `newer-${i}`);
    const paths = [
      ...(n.sources.includes(META_SOURCE) ? [`${META_SOURCE}/${META_FILES.unstable}`] : []),
      ...inSnapshot.filter((s) => n.sources.includes(s.name)).flatMap((s) => (o.carriers?.[s.name]?.paths ?? []).map((p) => `${s.name}/${p}`)),
    ];
    if (paths.length === 0) continue;
    const nr = await o.engine.restore({ snapshotId: n.id, target, paths });
    if (!nr.ok) {
      unread++;
      unreadWhat.add(engineError(nr.error).code);
      unreadList.push({ where: { snapshotId: n.id, time: n.time }, what: [`all of it (${engineError(nr.error).code})`] });
      continue;
    }
    const nshape = await prepareStagedTree(target);
    if (!nshape.ok) {
      unread++;
      unreadWhat.add(problemCode(nshape.problem));
      unreadList.push({ where: { snapshotId: n.id, time: n.time }, what: [`all of it (${problemCode(nshape.problem)})`] });
      continue;
    }
    // What of it can be read is still carried, if the owner accepts the rest.
    newerRoots.push(target);
    const what = (await Promise.all(inSnapshot.map(async (s) => (await unreadIn(s.name, join(target, s.name))).map((w) => [s.name, w] as const)))).flat();
    if (what.length > 0) {
      unread++;
      unreadList.push({ where: { snapshotId: n.id, time: n.time }, what: what.map((w) => w.join("/")) });
    }
    for (const [, w] of what) unreadWhat.add(w);
  }
  const unreadFolders: { source: string; what: string[] }[] = [];
  for (const s of inSnapshot) {
    const what = await unreadIn(s.name, s.path);
    if (what.length === 0) continue;
    unreadFolders.push({ source: s.name, what });
    unreadList.push({ where: { folder: s.name }, what });
  }
  if ((unread > 0 || unreadFolders.length > 0) && !o.acceptUnreadNewer) {
    const found = [
      ...(unread > 0 ? [`${unread} newer backup(s) could not be read (${[...unreadWhat].join(", ")})`] : []),
      ...unreadFolders.map((f) => `deletion records in the ${f.source} folder there now cannot be read (${f.what.join(", ")})`),
    ];
    return fail(
      new NovaUnavailableError(
        `${found.join("; ")}, so not every deletion made after this snapshot is known: something you deleted could come back. Nothing was restored. To restore anyway, knowing that, run the restore again with --accept-unread-newer`,
      ),
      snap.id,
      "newer-unread",
    );
  }
  if (unreadList.length > 0 && o.confirmUnread && !(await o.confirmUnread(unreadList))) return fail(new NovaConflictError("what could not be read was not accepted; nothing was restored"), snap.id, "newer-unread");

  const unstable = knownUnstable(o.stateDir, snap.id, [...newerRoots].reverse().concat(staging));
  const verdict = await verifyRestored(staging, unstable, o.schemaCheck);
  let checkedFiles = 0;
  let unverified = 0;
  if (!verdict.ok) {
    if (!o.acceptUnverified) {
      return fail(new NovaUnavailableError(`the snapshot cannot be checked (${verdict.code}): it carries no list of what it holds. Nothing was restored. To restore it anyway, unchecked, run the restore again with --accept-unverified`), snap.id, "unverified");
    }
    unverified = -1;
  } else {
    const c = verdict.check;
    checkedFiles = c.checked;
    const bad = c.mismatched + c.missing;
    if (bad > 0 && unstable !== undefined) {
      return fail(new NovaUnavailableError(`${bad} file(s) in the snapshot do not match what was backed up; nothing was restored`), snap.id, "mismatch");
    }
    if (bad > 0 && !o.acceptUnverified) {
      return fail(
        new NovaUnavailableError(
          `${bad} file(s) in the snapshot differ from its list of what it holds, and this machine does not know which files changed while that backup ran (the backup state folder is gone). Nothing was restored. If you accept that, run the restore again with --accept-unverified`,
        ),
        snap.id,
        "unverified",
      );
    }
    unverified = bad;
  }

  // Deletion wins: carry newer deletions into the staged tree.
  const carried: Record<string, number> = {};
  let returnedMemories = 0;
  let unreadableDeletions = 0;
  // Checked above with the modes they were backed up with; from here until they are in place, every folder is open.
  const modes = new Map<string, FolderModes>();
  for (const s of inSnapshot) {
    try {
      modes.set(s.name, openFolders(join(staging, s.name)));
    } catch (e) {
      return fail(new NovaUnavailableError(`the ${s.name} folder in the snapshot cannot be worked on (${codeOf(e)}); nothing was restored`), snap.id);
    }
    const carrier = o.carriers?.[s.name];
    if (!carrier) continue;
    // Oldest first: every newer snapshot, then the folder being replaced (the newest knowledge).
    try {
      const from = [...newerRoots.map((r) => join(r, s.name)), s.path].filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory());
      carried[s.name] = from.length > 0 ? await carrier.carry(from, join(staging, s.name)) : 0;
      if (s.name === "memory" && from.length > 0) returnedMemories = (await carrier.cameBack?.(from, join(staging, s.name))) ?? 0;
      unreadableDeletions += (await carrier.hiddenUnread?.(join(staging, s.name))) ?? 0;
    } catch (e) {
      return fail(new NovaUnavailableError(`deletions made after the snapshot could not be carried into the ${s.name} folder (${codeOf(e)}); nothing was restored`), snap.id);
    }
  }

  // Looked at before the owner was asked; reading the backups took a while.
  const blockedNow = cannotReplace(inSnapshot, snap);
  if (blockedNow) return fail(new NovaConflictError(`${blockedNow}. Nothing was restored`), snap.id);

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
    o.beforeChanges?.();
    saveMarker(o.stateDir, marker);
    for (const s of inSnapshot) {
      mkdirSync(dirname(s.path), { recursive: true, mode: 0o700 });
      const step: RestoreMarker["steps"][number] = { source: s.name, path: s.path, sibling: join(dirname(s.path), `.${basename(s.path)}.restoring-${at}`), step: "copy" };
      marker.steps.push(step);
      saveMarker(o.stateDir, marker);
      if (crash("copy", s.name)) return err(new NovaUnavailableError("simulated crash"));
      // On another file system it is copied (a partial copy is removed by the roll-back).
      placeTree(join(staging, s.name), step.sibling, modes.get(s.name)!);
      if (existsSync(s.path)) {
        step.kept = `${s.path}.replaced-${at}`;
        step.step = "move-old";
        saveMarker(o.stateDir, marker);
        if (crash("move-old", s.name)) return err(new NovaUnavailableError("simulated crash"));
        const why = unrestorable(s.path);
        if (why) throw Object.assign(new Error(why), { code: why });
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
    let back: { source: string; outcome: PutBack }[];
    try {
      back = rollBack(marker, o.stateDir);
      clearMarker(o.stateDir);
    } catch (e2) {
      return fail(new NovaUnavailableError(`the restored data could not be put in place (${codeOf(e)}), and putting the folders back failed too (${codeOf(e2)}): run npm run hub:restore -- --recover`), snap.id);
    }
    const odd = back.filter((b) => b.outcome === "restored-kept" || b.outcome === "missing");
    return fail(
      new NovaUnavailableError(
        odd.length === 0
          ? `the restored data could not be put in place (${codeOf(e)}); everything was put back as it was`
          : `the restored data could not be put in place (${codeOf(e)}); ${odd.map((b) => `${b.source}: ${putBackWords[b.outcome]}`).join("; ")}`,
      ),
      snap.id,
      odd.length === 0 ? undefined : "put-back-incomplete",
    );
  }

  // The data is in place. What follows can fail without undoing it: it is said, not hidden.
  const warnings: string[] = [];
  const keepCopy = (name: string, what: string): string | undefined => {
    const from = join(staging, META_SOURCE, name);
    if (!existsSync(from)) return undefined;
    const to = join(o.stateDir, "restored", name.replace(/(\.[a-z]+)$/, `.${snap.id}$1`));
    try {
      mkdirSync(join(o.stateDir, "restored"), { recursive: true, mode: 0o700 });
      rmSync(to, { force: true }); // one an earlier restore saved can be read-only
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

  // A wiped machine: from now on this is the repository its backups go to (never replaced by a new one when it is gone).
  try {
    const known = knownRepository(o.stateDir, readStatus(o.stateDir, o.validateStatus));
    if (known?.id === undefined) {
      const c = await checkRepository(o.engine, known);
      if (c.state === "ready") rememberRepository(o.stateDir, { id: c.id, newest: c.list.at(-1) });
    }
  } catch (e) {
    log(`restore: the repository could not be noted (${codeOf(e)})`);
  }

  const hiddenMemories = carried["memory"] ?? 0;
  const droppedMessages = carried["chat"] ?? 0;
  const removedDevices = carried["devices"] ?? 0;
  const unverifiedCount = Math.max(unverified, 0);
  recordRestore(ctx, (s) => {
    noteDataInPlace(s, o.stateDir, o.sources);
    s.lastRestore = {
      at: now().toISOString(),
      outcome: "ok",
      snapshotId: snap.id,
      hiddenMemories,
      droppedMessages,
      removedDevices,
      returnedMemories,
      newerSnapshots: newerList.length,
      ...(unread > 0 ? { unreadNewerSnapshots: unread } : {}),
      ...(unreadFolders.length > 0 ? { unreadFolders: unreadFolders.map((f) => f.source) } : {}),
      ...(unreadableDeletions > 0 ? { unreadableDeletions } : {}),
      ...(unverified !== 0 ? { code: unverified < 0 ? "unverified-manifest" : "unverified-files", unverified: unverifiedCount } : unread > 0 || unreadFolders.length > 0 ? { code: "newer-unread" } : {}),
      ...(restoredConfig ? { hubConfig: "kept" as const } : {}),
      ...(restoredSoul ? { soulFile: "kept" as const } : {}),
    };
  });
  log(
    `restore: snapshot ${snap.id} put back (${inSnapshot.length} source(s), ${checkedFiles} files checked, ${unverifiedCount} unverified, ${newerList.length - unread}/${newerList.length} newer snapshot(s) read, ${unreadFolders.length} replaced folder(s) not fully read, ${unreadableDeletions} memories hidden by an unreadable record, ${returnedMemories} memories removed by hand back, ${hiddenMemories} deleted memories, ${droppedMessages} deleted messages, ${removedDevices} unpaired machines left out)`,
  );
  return ok({
    snapshotId: snap.id,
    snapshotTime: snap.time,
    restored: inSnapshot.map((s) => s.name),
    replaced,
    checkedFiles,
    unverified: unverified < 0 ? -1 : unverifiedCount,
    hiddenMemories,
    returnedMemories,
    droppedMessages,
    removedDevices,
    newerSnapshots: newerList.length,
    unreadNewerSnapshots: unread,
    unreadFolders: unreadFolders.map((f) => f.source),
    unreadableDeletions,
    materialized: shape.materialized,
    ...(restoredConfig ? { restoredConfig } : {}),
    ...(restoredSoul ? { restoredSoul } : {}),
    warnings,
  });
}

/** A put-back outcome in plain words. */
export const putBackWords: Record<PutBack, string> = {
  "put-back": "put back as it was",
  "restored-kept": "the folder it replaced is gone; the restored copy was put in place",
  untouched: "not touched yet; left as it was",
  missing: "neither the folder nor the restored copy is there; nothing could be put back",
};

/**
 * Puts a file a restore brought back (<stateDir>/restored/...) where the hub
 * config says it goes, the file there now kept beside it as
 * <file>.replaced-<time> (also when it cannot be read: only "no such file"
 * means there is nothing to keep). Answers "same" when the bytes there
 * already match (nothing is moved), "put-back" otherwise. The owner asked for it (the
 * restore command's typed "put back"). When it fails, the owner's file is put
 * back in its place; if even that fails, the error says where it is (`kept`).
 */
export function putBackRestoredFile(restored: string, place: string, now: Date = new Date(), move: (from: string, to: string) => void = renameSync): { outcome: "put-back" | "same"; kept?: string } {
  const want = readFileSync(restored);
  let have: Buffer | undefined;
  try {
    have = readFileSync(place);
  } catch {
    have = undefined;
  }
  if (have !== undefined && have.equals(want)) {
    rmSync(restored, { force: true });
    return { outcome: "same" };
  }
  mkdirSync(dirname(place), { recursive: true });
  const kept = present(place) ? `${place}.replaced-${stampOf(now)}` : undefined;
  const tmp = `${place}.${randomBytes(6).toString("hex")}.restoring`;
  let moved = false;
  try {
    copyFileSync(restored, tmp);
    if (kept) move(place, kept);
    moved = kept !== undefined;
    move(tmp, place);
  } catch (e) {
    removeTree(tmp, { novaOnly: true });
    try {
      if (moved) move(kept!, place);
    } catch {
      throw Object.assign(new Error("the file could not be put back"), { code: (e as NodeJS.ErrnoException).code, kept });
    }
    throw e;
  }
  syncDir(dirname(place));
  rmSync(restored, { force: true });
  return { outcome: "put-back", ...(kept ? { kept } : {}) };
}

/** Records in the status file what became of the hub config and the SOUL file after the last restore. */
export function noteRestoredFiles(o: { stateDir: string; validateStatus: StatusValidator; schedule: BackupSchedule; now?: () => Date }, files: { hubConfig?: "put-back" | "kept" | "same"; soulFile?: "put-back" | "kept" | "same" }): void {
  const now = o.now ?? (() => new Date());
  recordRestore({ ...o, now, log: () => {} }, (s) => {
    if (s.lastRestore?.outcome === "ok") Object.assign(s.lastRestore, files);
  });
}
