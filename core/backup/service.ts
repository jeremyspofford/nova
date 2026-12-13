// BackupService: Nova's side of backups (core; the engine is a BackupPort
// adapter, restic in production). Design: docs/plans/phase1-backup-restore.md.
//
// - backupNow(): the manifest (pass 1), the snapshot of every source plus
//   "meta" (manifest, hub config, the SOUL file when it lives outside memory,
//   and the unstable lists of the earlier snapshots), the manifest again
//   (pass 2: what changed while the backup ran is "unstable" for this
//   snapshot), retention. The unstable lists ride in the next snapshot's meta
//   so a restore on a new machine (no state folder) can still check every
//   snapshot but the newest fully. A source whose folder is a symbolic link
//   is backed up as the folder it points at (folders.ts resolveSourceRoot).
//   The meta staging folder is removed once the snapshot is taken: the
//   manifest (file names), the config and the SOUL file live in the
//   encrypted snapshot only, never in plain text in the state folder.
// - proofNow(): the restore-proof. The newest snapshot is restored into a
//   scratch folder in the state folder, goes through the same staged-tree
//   checks a real restore runs (prepareStagedTree: hard links become copies;
//   a symbolic link or special file fails it, as it refuses a restore), and
//   every file is checked against the manifest it carries (sha256, size,
//   mode; links by target). Unstable files are checked by schema where a
//   rule exists (schemaCheck), else counted. The scratch folder is removed
//   after.
// - A schedule: a nightly backup at backupAt and a restore-proof at proofAt
//   (wall-clock times in timeZone); one that finds another operation running
//   tries again with back-off the same day (retryDelaysMs). When
//   afterDeleteMs is set, a backup that long after a deletion, so the
//   deletion is in the newest snapshot; it is noted in the state folder
//   (after-delete-pending, a time only) until a backup taken after it
//   succeeds, so one still pending when the hub stops runs first at the next
//   start.
// - The repository (repository.ts): looked at when the hub starts, before every
//   backup and proof, and every few minutes (checkMs). One that is gone, is
//   another one or lost its newest snapshots is never replaced nor backed up
//   to: health says so until it is back, and the backup it missed is made then.
// - health(): the "backup" component of /health, in plain words: a backup
//   older than a day, a failed backup or proof, no proof passed for two proof
//   intervals (48 hours), snapshots made since the last passed proof, links in
//   the backed-up folders (a restore refuses them), folders a restore
//   replaced that are still kept (deletion does not reach them), plain
//   text Nova made that it could not remove (degraded until it is gone), a
//   repository that cannot be used, and a hub that runs without its data
//   while the repository holds backups of it (empty.ts; no snapshot is
//   removed then, nor for a week after the data is back). Every case: the design note's table.
// - Cleaning up never throws: a scratch folder that cannot be removed is said
//   (the log, health, the status), and the service goes on.
// - The status file (state.ts) after every backup and proof, for /health,
//   GET /api/backup and novad's recovery page.
//
// One operation at a time: a second backup or proof while one runs is
// NovaConflictError. Logs and errors carry codes and counts only, never a
// path (paths can be names the owner typed), the repository's location or the
// engine's key. An engine's error is never passed on as the engine worded it:
// engineError() answers a fixed message for its code.

import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NovaConflictError, NovaNotFoundError, NovaPermissionDeniedError, NovaUnavailableError, NovaUpstreamError, NovaNotSupportedError, NovaInvalidInputError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupSnapshot, BackupSource, RetentionPolicy } from "@nova/contracts/ports/backup.port";
import { checkRepository, knownRepository, rememberRepository, repositoryWords, type RepositoryCheck } from "./repository.ts";
import type { BackupRun, BackupSchedule, BackupStatus, ProofRun } from "@nova/contracts/schemas/backup-status";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import { buildManifest, checkTree, pathKey, unstablePaths, type Manifest, type SchemaCheck } from "./manifest.ts";
import { nextDailyAt } from "./schedule.ts";
import { publishEmpty, readEmpty, runsEmpty, writeEmpty, type EmptyHub } from "./empty.ts";
import { ensureStateDir, readStatus, writePrivate, writeStatus, type StatusValidator } from "./state.ts";
import { findLeftovers, findReplacedFolders, leftoverWords, type Leftover, prepareStagedTree, problemCode, removeTree, resolveSourceRoot } from "./folders.ts";

/** The name of the snapshot source that carries the manifest and the hub config. Never a data source's name. */
export const META_SOURCE = "meta";

/** A backup older than this makes the backup component degraded. */
export const STALE_AFTER_MS = 26 * 3600_000;

/** No restore-proof passed for this long (two daily proof intervals): health is degraded. */
export const PROOF_STALE_AFTER_MS = 48 * 3600_000;

/** Waits before a scheduled run that found another operation running tries again (about 7 hours in all: the same day). */
export const RETRY_DELAYS_MS = [1, 2, 5, 10, 20, 30, 60, 120, 180].map((m) => m * 60_000);

/** How long close() waits for a backup or restore-proof that is running. */
export const CLOSE_WAIT_MS = 20_000;

/** How often the repository is looked at while it can be used, and while it cannot. */
export const CHECK_MS = { ready: 15 * 60_000, bad: 60_000 };

/** A new repository Nova made is mentioned in health for this long. */
const NEW_REPOSITORY_MS = 7 * 86_400_000;

/** Nothing is removed from the repository for this long after the hub's data came back. */
const KEEP_ALL_MS = 7 * 86_400_000;

/** A run dated this much later than now: the clock was moved back. */
const CLOCK_SLACK_MS = 3600_000;

/** Why the backup disk cannot be written, and the way out (asked before whether it is full: a read-only disk may be nearly full too). */
const CANNOT_WRITE = {
  "read-only": "the backup disk can only be read, so nothing is being backed up: mount it writable again (is it write-protected, or did the system remount it after errors?); restoring still works",
  "no-permission": "the hub may not write to the backup folder, so nothing is being backed up: give the user the hub runs as write access to it; restoring still works",
} as const;

/** What a full backup disk is, and the way out. */
const DISK_FULL = "the backup disk is full, so nothing is being backed up: make room on it (or connect a bigger one); backups go on by themselves at the next backup. Removing old backups needs some room too (see adapters/backup-restic/README.md)";

/** The state folder's note that a deletion waits for its backup (an ISO time, nothing else). */
export const AFTER_DELETE_PENDING = "after-delete-pending";

/** Meta files a snapshot carries besides the manifest. */
export const META_FILES = { manifest: "manifest.json", hubConfig: "hub-config.json", soul: "soul.md", unstable: "unstable.json" } as const;

/**
 * An engine's error as Nova passes it on: the same code, a fixed message.
 * The engine's own words can hold the repository's location (a remote's can
 * hold a credential) or a path, so they never reach a log, the API or the
 * status file.
 */
export function engineError(e: NovaError): NovaError {
  switch (e.code) {
    case "permission-denied":
      return new NovaPermissionDeniedError("the backup key does not open the backup repository", { reason: "permission" });
    case "not-found":
      return new NovaNotFoundError("no snapshot with that id");
    case "conflict":
      return new NovaConflictError("the backup engine refused: something is in the way (conflict)");
    case "upstream-error":
      return new NovaUpstreamError("the backup repository's data is damaged or was changed", { service: "backup", summary: "integrity" });
    case "not-supported":
      return new NovaNotSupportedError("the backup engine cannot do that", "backup");
    case "invalid-input":
      return new NovaInvalidInputError("the backup engine refused the request (invalid-input)");
    default:
      return new NovaUnavailableError(`the backup repository cannot be reached (${e.code})`);
  }
}

export interface BackupServiceOptions {
  /** The engine. Absent: backups are set up but no engine is installed; nothing is backed up and health says so. */
  engine?: BackupPort;
  /** Whether the disk the backups go to is full; asked when a backup failed as unavailable. */
  diskFull?: () => Promise<boolean>;
  /** Why the backup folder cannot be written, if it cannot; asked when a backup failed as unavailable, before diskFull. */
  cannotWrite?: () => Promise<keyof typeof CANNOT_WRITE | undefined>;
  /** Why there is no engine, in plain words (no path, no location): said by health and the log. */
  noEngine?: string;
  /** Something about the engine health says beside everything else (restic not checked against its release). */
  engineNote?: string;
  /** The data sources, as they are now. Each folder must be there (the hub makes them all when it starts): a missing one fails the backup, so it is never left out quietly. */
  sources: () => BackupSource[];
  stateDir: string;
  schedule: BackupSchedule;
  retention?: RetentionPolicy;
  /** Back up this long after a deletion; 0 or absent: no backup after a deletion. */
  afterDeleteMs?: number;
  /** The hub config file, copied into each snapshot's meta. */
  hubConfigFile?: string;
  /** The SOUL file when it lives outside every backed-up folder, copied into each snapshot's meta. */
  soulFile?: string;
  validateStatus: StatusValidator;
  /** Rules that check a file the hub rewrites in place by its schema (devices.json, journals, run records). */
  schemaCheck?: SchemaCheck;
  /** Default RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
  /** Default CHECK_MS. */
  checkMs?: { ready: number; bad: number };
  log?: (line: string) => void;
  now?: () => Date;
}

const codeOf = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.toLowerCase()) ? c.toLowerCase() : "error";
};

export class BackupService {
  readonly #o: BackupServiceOptions;
  readonly #log: (l: string) => void;
  readonly #now: () => Date;
  #busy = false;
  #status: BackupStatus;
  #timers: NodeJS.Timeout[] = [];
  #afterDelete: NodeJS.Timeout | undefined;
  /** When the oldest deletion not yet in a snapshot was noted (persisted in AFTER_DELETE_PENDING). */
  #pendingSince: string | undefined;
  /** Deletions noted so far: a backup covers those noted before it started, and no others. */
  #deletions = 0;
  /** Told when the running backup or restore-proof ends. */
  #idle: (() => void)[] = [];
  #wakers = new Set<() => void>();
  #closed = false;
  /** Repository checks run one after another. */
  #checking: Promise<unknown> = Promise.resolve();
  /** The repository could not be used and can be now: what it missed is made up for. */
  #cameBack = false;
  #looking = false;
  #saveFailed: string | undefined;
  /** The hubs that began here without their data, and the key of the one that runs (empty.ts). */
  #empty: EmptyHub | undefined;
  #hub: string | undefined;

  constructor(options: BackupServiceOptions) {
    this.#o = options;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => new Date());
    const prev = readStatus(options.stateDir, options.validateStatus);
    this.#status = {
      ...(prev ?? { snapshots: 0 }),
      updatedAt: this.#now().toISOString(),
      engine: options.engine ? "ready" : "missing",
      schedule: options.schedule,
    };
    delete this.#status.restoreOnly; // a hub runs here now
    delete this.#status.dataRestored;
    for (const s of options.sources()) if (s.name === META_SOURCE) throw new Error(`"${META_SOURCE}" is reserved for the backup's own manifest`);
  }

  get stateDir(): string {
    return this.#o.stateDir;
  }

  /** The key of the hub that starts (hubKeyIn), known before start(). beganEmpty: its data was not there, and it has just made that key. */
  hubKey(hub: string | undefined, beganEmpty: boolean): void {
    this.#hub = hub;
    this.#empty = readEmpty(this.#o.stateDir);
    if (hub !== undefined && (beganEmpty || this.#empty)) {
      const now = this.#now().toISOString();
      const e = this.#empty;
      if (beganEmpty) {
        // Lost again: the newest snapshot of the data is still the one known from the first time.
        this.#empty = { version: 1, at: now, hubs: [...(e?.newest ? e.hubs : []), hub], ...(e?.newest ? { earlier: e.earlier ?? 0, newest: e.newest } : {}) };
      } else if (!runsEmpty(e, hub)) e!.backAt ??= now;
      else if (e!.backAt !== undefined) {
        e!.at = now;
        delete e!.backAt;
        delete e!.saved;
      }
      this.#saveEmpty();
    }
    publishEmpty(this.#status, this.#empty, hub);
    if (beganEmpty || this.#empty) this.#save(); // before a store makes new data
  }

  #saveEmpty(): void {
    try {
      ensureStateDir(this.#o.stateDir);
      writeEmpty(this.#o.stateDir, this.#empty);
    } catch (e) {
      this.#log(`backup: whether the hub has its data could not be noted (${codeOf(e)})`);
    }
  }

  /** Old snapshots may be removed: never while one of the data, or of what was there without it, may still be needed. */
  #mayForget(): boolean {
    const e = this.#empty;
    if (!e?.newest || !e.earlier) return true;
    if (runsEmpty(e, this.#hub) || e.backAt === undefined) return false;
    const now = this.#now();
    if (Date.parse(e.backAt) > now.getTime()) {
      e.backAt = now.toISOString(); // the clock was wrong then: a week from now
      this.#saveEmpty();
    }
    return now.getTime() - Date.parse(e.backAt) > KEEP_ALL_MS;
  }

  /** Prepares the state folder and the repository, writes the status, and starts the schedule. */
  async start(): Promise<void> {
    ensureStateDir(this.#o.stateDir);
    // Plain text a crash in the middle of a backup or a proof left: the data lock is ours, so nothing else is using it.
    for (const n of ["proof-scratch", "meta"] as const) this.#cleanUp(n);
    // No restore runs beside the hub: a note of one is of a restore that died before it moved anything.
    delete this.#status.restoreInProgress;
    if (this.#o.engine) {
      await this.#check();
      this.#watch();
    } else {
      this.#log(`backup: nothing is being backed up: ${this.#o.noEngine ?? "backups are set up but no backup engine is installed"}`);
    }
    this.#schedule();
    this.#save();
    // A deletion's backup that was still pending when the hub last stopped runs first.
    this.#pendingSince = this.#readPending();
    if (this.#pendingSince !== undefined && this.#o.engine) {
      this.#log("backup: a deletion's backup was pending when the hub stopped; backing up now");
      this.#quietly(this.#afterDeleteBackup());
    }
  }

  /**
   * Stops the schedule, and waits (at most waitMs) for a backup or
   * restore-proof that is running: it reads the data the hub's lock protects.
   * Answers whether none is running any more. A deletion's backup still
   * waiting stays noted in the state folder and runs at the next start.
   */
  async close(waitMs: number = CLOSE_WAIT_MS): Promise<boolean> {
    this.#closed = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
    if (this.#afterDelete) clearTimeout(this.#afterDelete);
    for (const w of this.#wakers) w();
    this.#wakers.clear();
    if (!this.#busy) return true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.idle(), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
    return !this.#busy;
  }

  /** Resolves once no backup or restore-proof is running. */
  idle(): Promise<void> {
    return this.#busy ? new Promise((r) => this.#idle.push(r)) : Promise.resolve();
  }

  /** The end of a backup or restore-proof: its plain-text folder goes, and whatever comes of that, the service is free again. */
  #ended(folder: "proof-scratch" | "meta"): void {
    const left = !this.#cleanUp(folder);
    this.#busy = false;
    if (left || this.#status.leftovers) this.#save();
    for (const r of this.#idle.splice(0)) r();
  }

  /** Removes a plain-text folder of the state folder; answers whether it is gone (health and the status say when it is not). */
  #cleanUp(folder: "proof-scratch" | "meta"): boolean {
    const code = removeTree(join(this.#o.stateDir, folder), { novaOnly: true });
    if (code !== undefined) this.#log(`backup: ${folder} in the backup state folder holds plain text and could not be removed (${code})`);
    return code === undefined;
  }

  /** Work nobody waits for (a timer's): what it throws is logged, never an unhandled rejection that ends the hub. */
  #quietly(work: Promise<unknown>): Promise<void> {
    return work.then(
      () => {},
      (e: unknown) => this.#log(`backup: a scheduled run failed (${codeOf(e)})`),
    );
  }

  /** Removes a small file of the state folder; a failure is logged, never thrown. */
  #dropFile(...path: string[]): void {
    try {
      rmSync(join(this.#o.stateDir, ...path), { force: true });
    } catch (e) {
      this.#log(`backup: a file of the backup state folder could not be removed (${codeOf(e)})`);
    }
  }

  status(): BackupStatus {
    return structuredClone(this.#status);
  }

  async snapshots(): Promise<Result<BackupSnapshot[]>> {
    if (!this.#o.engine) return err(new NovaUnavailableError("no backup engine is installed"));
    if (this.#busy) {
      const r = await this.#o.engine.snapshots();
      return r.ok ? r : err(engineError(r.error));
    }
    const c = await this.#check();
    if (!this.#closed) this.#save();
    return c.state === "ready" ? ok(c.list) : err(this.#unusable(c).error);
  }

  /** A deletion landed: back up after afterDeleteMs (one backup for a burst of deletions). */
  noteDeletion(): void {
    const ms = this.#o.afterDeleteMs ?? 0;
    if (ms <= 0 || this.#closed || !this.#o.engine) return;
    this.#deletions++;
    if (this.#pendingSince === undefined) {
      this.#pendingSince = this.#now().toISOString();
      try {
        writePrivate(join(this.#o.stateDir, AFTER_DELETE_PENDING), `${this.#pendingSince}\n`);
      } catch (e) {
        this.#log(`backup: the pending deletion backup could not be noted (${codeOf(e)})`);
      }
    }
    if (this.#afterDelete) clearTimeout(this.#afterDelete);
    this.#afterDelete = setTimeout(() => {
      this.#afterDelete = undefined;
      this.#quietly(this.#afterDeleteBackup());
    }, ms);
    this.#afterDelete.unref?.();
  }

  async #afterDeleteBackup(): Promise<void> {
    const r = await this.backupNow("after-delete");
    // A backup already running at that moment may predate the deletion: try again later.
    if (!r.ok && r.error.code === "conflict" && !this.#closed) {
      if ((this.#o.afterDeleteMs ?? 0) > 0) this.noteDeletion();
      else await this.#withRetry(() => this.backupNow("after-delete"));
    }
  }

  #readPending(): string | undefined {
    try {
      const t = readFileSync(join(this.#o.stateDir, AFTER_DELETE_PENDING), "utf8").trim();
      return Number.isNaN(Date.parse(t)) ? new Date(0).toISOString() : t;
    } catch {
      return undefined;
    }
  }

  /**
   * A scheduled backup or restore-proof: when another operation is running,
   * tries again after each of retryDelaysMs (the same day), then gives up
   * until the next scheduled time.
   */
  async runScheduled(which: "backup" | "proof"): Promise<Result<BackupRun | ProofRun>> {
    return this.#withRetry<BackupRun | ProofRun>(() => (which === "backup" ? this.backupNow("scheduled") : this.proofNow()));
  }

  async #withRetry<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
    let r = await run();
    for (const ms of this.#o.retryDelaysMs ?? RETRY_DELAYS_MS) {
      if (r.ok || r.error.code !== "conflict" || this.#closed) return r;
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        t.unref?.();
        function done() {
          clearTimeout(t);
          resolve();
        }
        this.#wakers.add(done);
      });
      if (this.#closed) return r;
      r = await run();
    }
    return r;
  }

  async backupNow(trigger: BackupRun["trigger"]): Promise<Result<BackupRun>> {
    if (this.#busy) return err(new NovaConflictError("a backup or restore-proof is already running"));
    this.#busy = true;
    const startedAt = this.#now().toISOString();
    const deletions = this.#deletions;
    const meta = join(this.#o.stateDir, "meta");
    const done = (run: Omit<BackupRun, "startedAt" | "finishedAt" | "trigger">): BackupRun => {
      const full: BackupRun = { startedAt, finishedAt: this.#now().toISOString(), trigger, ...run };
      this.#status.lastBackup = full;
      this.#save();
      return full;
    };
    try {
      const engine = this.#o.engine;
      if (!engine) {
        done({ outcome: "failed", code: "engine-missing" });
        return err(new NovaUnavailableError("no backup engine is installed, so nothing can be backed up"));
      }
      const repository = await this.#check();
      if (repository.state !== "ready") {
        const u = this.#unusable(repository);
        this.#log(`backup: failed (${u.code})`);
        done({ outcome: "failed", code: u.code });
        return err(u.error);
      }
      const sources = this.#o.sources().map(resolveSourceRoot);
      const missing = sources.filter((s) => !existsSync(s.path)).map((s) => s.name);
      if (missing.length > 0) {
        this.#log(`backup: failed (source-missing: ${missing.join(", ")})`);
        done({ outcome: "failed", code: "source-missing" });
        return err(new NovaUnavailableError(`${missing.map((n) => `the ${n} folder is not there`).join("; ")} (is a disk not plugged in, or not mounted?); nothing was backed up`));
      }
      const before = await buildManifest(sources);
      if (!this.#cleanUp("meta")) throw Object.assign(new Error("in the way"), { code: "cleanup-failed" });
      mkdirSync(meta, { recursive: true, mode: 0o700 });
      const manifest: Manifest = { version: 1, createdAt: startedAt, sources: sources.map((s) => s.name), entries: before };
      writePrivate(join(meta, "manifest.json"), JSON.stringify(manifest));
      for (const [file, name, what] of [
        [this.#o.hubConfigFile, META_FILES.hubConfig, "the hub config"],
        [this.#o.soulFile, META_FILES.soul, "the SOUL file"],
      ] as const) {
        if (!file) continue;
        try {
          copyFileSync(file, join(meta, name));
        } catch (e) {
          this.#log(`backup: ${what} could not be copied into the snapshot (${codeOf(e)})`);
        }
      }
      writePrivate(join(meta, META_FILES.unstable), JSON.stringify(this.#knownUnstable()));
      const snap = await engine.backup({ sources: [...sources, { name: META_SOURCE, path: meta }], tags: [trigger] });
      if (!snap.ok) {
        const shut = snap.error.code === "unavailable" ? await this.#o.cannotWrite?.().catch(() => undefined) : undefined;
        if (shut) {
          this.#log(`backup: failed (${shut})`);
          done({ outcome: "failed", code: shut });
          return err(new NovaUnavailableError(CANNOT_WRITE[shut]));
        }
        if (snap.error.code === "unavailable" && (await this.#o.diskFull?.().catch(() => false))) {
          this.#log("backup: failed (disk-full)");
          done({ outcome: "failed", code: "disk-full" });
          return err(new NovaUnavailableError(DISK_FULL));
        }
        this.#log(`backup: failed (${snap.error.code})`);
        done({ outcome: "failed", code: snap.error.code });
        return err(engineError(snap.error));
      }
      this.#remember(repository.id, snap.value);
      if (this.#empty && !runsEmpty(this.#empty, this.#hub)) {
        this.#empty.newest = { id: snap.value.id, time: snap.value.time }; // of the data
        this.#empty.earlier ??= 1;
        this.#empty.saved = true;
        this.#saveEmpty();
      }
      const after = await buildManifest(sources);
      const unstable = unstablePaths(before, after);
      mkdirSync(join(this.#o.stateDir, "snapshots"), { recursive: true, mode: 0o700 });
      writePrivate(join(this.#o.stateDir, "snapshots", `${snap.value.id}.json`), JSON.stringify({ unstable: unstable.map(pathKey) }));
      let removed = 0;
      const mayForget = this.#mayForget();
      if (this.#o.retention && mayForget) {
        const f = await engine.forget(this.#o.retention);
        if (f.ok) {
          removed = f.value.removed.length;
          for (const id of f.value.removed) this.#dropFile("snapshots", `${id}.json`);
        } else if (f.error.code !== "not-supported") this.#log(`backup: removing old snapshots failed (${f.error.code})`);
      }
      await this.#refreshSnapshots(repository.id);
      const files = before.filter((e) => e.type === "file");
      const links = before.filter((e) => e.type === "link").length;
      const hardLinks = files.filter((e) => (e.links ?? 1) > 1).length;
      if (links > 0) this.#log(`backup: ${links} symbolic link(s) in the backed-up folders; a restore refuses a snapshot that holds one`);
      // A deletion noted while this backup ran may not be in it: that one stays pending.
      if (this.#pendingSince !== undefined && deletions === this.#deletions) {
        this.#pendingSince = undefined;
        this.#dropFile(AFTER_DELETE_PENDING);
      }
      this.#log(`backup: snapshot ${snap.value.id} (${trigger}): ${files.length} files, ${unstable.length} changed while it ran${removed ? `, ${removed} old snapshot(s) removed` : ""}`);
      return ok(
        done({
          outcome: "ok",
          snapshotId: snap.value.id,
          files: files.length,
          bytes: files.reduce((n, e) => n + (e.size ?? 0), 0),
          changedDuringBackup: unstable.length,
          ...(links > 0 ? { links } : {}),
          ...(hardLinks > 0 ? { hardLinks } : {}),
          ...(this.#o.retention && mayForget ? { removedSnapshots: removed } : {}),
        }),
      );
    } catch (e) {
      this.#log(`backup: failed (${codeOf(e)})`);
      done({ outcome: "failed", code: codeOf(e) });
      return err(new NovaUnavailableError(`the backup could not be made (${codeOf(e)})`));
    } finally {
      // The manifest (file names), the config and the SOUL file live in the encrypted snapshot only.
      this.#ended("meta");
    }
  }

  /** The restore-proof: restore the newest snapshot into scratch and check it against its manifest. */
  async proofNow(): Promise<Result<ProofRun>> {
    if (this.#busy) return err(new NovaConflictError("a backup or restore-proof is already running"));
    this.#busy = true;
    const startedAt = this.#now().toISOString();
    const scratch = join(this.#o.stateDir, "proof-scratch");
    const done = (run: Omit<ProofRun, "startedAt" | "finishedAt">): ProofRun => {
      const full: ProofRun = { startedAt, finishedAt: this.#now().toISOString(), ...run };
      this.#status.lastProof = full;
      this.#save();
      this.#log(`backup: restore-proof ${full.outcome}${full.code ? ` (${full.code})` : ""}${full.snapshotId ? ` for ${full.snapshotId}` : ""}: ${full.checkedFiles ?? 0} checked, ${full.mismatched ?? 0} mismatched, ${full.missing ?? 0} missing, ${full.skippedChanged ?? 0} skipped`);
      return full;
    };
    try {
      const engine = this.#o.engine;
      if (!engine) return ok(done({ outcome: "failed", code: "engine-missing" }));
      const repository = await this.#check();
      if (repository.state !== "ready") return ok(done({ outcome: "failed", code: this.#unusable(repository).code }));
      const latest = repository.list.at(-1);
      if (!latest) return ok(done({ outcome: "failed", code: "no-snapshot" }));
      if (!this.#cleanUp("proof-scratch")) throw Object.assign(new Error("in the way"), { code: "cleanup-failed" });
      const r = await engine.restore({ snapshotId: latest.id, target: scratch });
      if (!r.ok) return ok(done({ outcome: "failed", code: r.error.code, snapshotId: latest.id }));
      // The same checks a real restore runs before anything goes live.
      const shape = await prepareStagedTree(scratch);
      if (!shape.ok) return ok(done({ outcome: "failed", code: problemCode(shape.problem), snapshotId: latest.id }));
      const verdict = await verifyRestored(scratch, knownUnstable(this.#o.stateDir, latest.id, [scratch]), this.#o.schemaCheck);
      if (!verdict.ok) return ok(done({ outcome: "failed", code: verdict.code, snapshotId: latest.id }));
      const c = verdict.check;
      const passed = c.mismatched === 0 && c.missing === 0;
      if (passed) {
        this.#status.provenSnapshot = { id: latest.id, time: latest.time, provenAt: this.#now().toISOString() };
        this.#listed(repository.list);
      }
      return ok(
        done({
          outcome: passed ? "passed" : "failed",
          ...(passed ? {} : { code: "mismatch" }),
          snapshotId: latest.id,
          checkedFiles: c.checked,
          mismatched: c.mismatched,
          missing: c.missing,
          skippedChanged: c.skipped,
          ...(c.schemaChecked > 0 ? { schemaChecked: c.schemaChecked } : {}),
        }),
      );
    } catch (e) {
      return ok(done({ outcome: "failed", code: codeOf(e) }));
    } finally {
      this.#ended("proof-scratch");
    }
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = this.#now().toISOString();
    this.#refreshFolders();
    const s = this.#status;
    const notes: string[] = [];
    const unproven = s.unprovenSnapshots ?? 0;
    if (unproven > 0 && s.provenSnapshot) notes.push(`${unproven} newer snapshot(s) not proven yet (the next restore-proof checks the newest)`);
    const replaced = s.replacedFolders ?? [];
    if (replaced.length > 0) {
      notes.push(
        `${replaced.length} folder(s) replaced by a restore are kept (the oldest since ${replaced[0]!.since.slice(0, 10)}); deleting a memory or a message does not reach them: npm run hub:restore -- --remove-replaced removes them`,
      );
    }
    const hard = s.lastBackup?.outcome === "ok" ? (s.lastBackup.hardLinks ?? 0) : 0;
    if (hard > 0) notes.push(`${hard} hard-linked file(s) in the backed-up folders: a restore brings each name back as its own copy`);
    if (this.#o.engineNote) notes.push(this.#o.engineNote);
    const withNotes = (m: string) => [m, ...notes].join("; ");
    if (s.leftovers) notes.push(leftoverWords(s.leftovers as Leftover[]));
    const degraded = (message: string): ServiceHealth => ({ status: "degraded", checkedAt, message: withNotes(message) });
    if (s.engine === "missing") return degraded(this.#o.noEngine ? `nothing is being backed up: ${this.#o.noEngine}` : "backups are set up but no backup engine is installed, so nothing is being backed up");
    const made = s.repository?.createdAt;
    if (made && this.#now().getTime() - Date.parse(made) < NEW_REPOSITORY_MS) notes.push(`a new backup repository was made on ${made.slice(0, 10)}; if you had backups before, check that the right backup disk is connected`);
    if (s.repository && s.repository.state !== "ready") return degraded(repositoryWords[s.repository.state]);
    if (this.#saveFailed) return degraded(`the backup status file cannot be saved (${this.#saveFailed}): is the disk full? The recovery page shows old information`);
    const lost = lostData(s);
    if (lost) {
      return degraded(
        `the hub started without its data on ${s.startedEmpty!.at.slice(0, 10)}: is the disk with its data connected? If not, stop the hub, connect it and start the hub again. Only if the data is gone, stop the hub and restore the newest backup from before (${lost.earlier} are there), of ${lost.newest.time} (npm run hub:restore -- --snapshot ${lost.newest.id}); to keep the hub as it is now: npm run hub:restore -- --use-repository. No backup is removed until then`,
      );
    }
    const last = s.lastBackup;
    if (!last) return degraded(s.snapshots === 0 ? "no backup has been made yet" : s.lastRestore?.outcome === "ok" ? "no backup has been made since the restore" : `no backup has been made from here yet; the backup repository holds ${s.snapshots}`);
    if (last.outcome === "failed" && last.code === "disk-full") return degraded(DISK_FULL);
    if (last.outcome === "failed" && (last.code === "read-only" || last.code === "no-permission")) return degraded(CANNOT_WRITE[last.code]);
    if (last.outcome === "failed") return degraded(`the last backup failed (${last.code === "source-missing" ? "source-missing: a data folder is not there; is its disk connected?" : (last.code ?? "error")})`);
    const ahead = [last.finishedAt, s.lastProof?.finishedAt, s.provenSnapshot?.provenAt].some((t) => t !== undefined && Date.parse(t) > this.#now().getTime() + CLOCK_SLACK_MS);
    if (ahead) return degraded("the last backup or restore-proof is dated in the future: the clock was moved back, so whether one is overdue cannot be told until the next one");
    const age = this.#now().getTime() - Date.parse(last.finishedAt);
    if (age > STALE_AFTER_MS) return degraded(`the last backup is ${Math.round(age / 3600_000)} hours old`);
    if (s.startedEmpty?.over) return degraded(`no backup has been made since the hub's data came back; the newest of it is of ${s.startedEmpty.newest!.time} (npm run hub:restore -- --snapshot ${s.startedEmpty.newest!.id})`);
    if (last.links) return degraded(`${last.links} symbolic link(s) in the backed-up folders: a restore refuses a snapshot that holds one; replace them with the files they point at`);
    const proof = s.lastProof;
    if (proof?.outcome === "failed") {
      const what =
        proof.code === "mismatch"
          ? `${(proof.mismatched ?? 0) + (proof.missing ?? 0)} file(s) did not come back as they were`
          : proof.code === "symbolic-link"
            ? "the snapshot holds a symbolic link, and a restore refuses one; replace each link in the backed-up folders with the file it points at, then back up again"
            : proof.code === "special-file"
              ? "the snapshot holds a special file (a pipe, socket or device), and a restore refuses one; remove it from the backed-up folders, then back up again"
              : `it could not run (${proof.code ?? "error"})`;
      return degraded(`the last restore-proof failed: ${what}`);
    }
    if (s.proofStaleAt && this.#now().getTime() > Date.parse(s.proofStaleAt)) {
      const since = s.provenSnapshot ? Math.round((this.#now().getTime() - Date.parse(s.provenSnapshot.provenAt)) / 3600_000) : undefined;
      return degraded(since !== undefined ? `no restore-proof has passed for ${since} hours` : "no restore-proof has passed since the first backup, two days ago or more");
    }
    if (s.leftovers) return { status: "degraded", checkedAt, message: notes.join("; ") };
    if (!proof) return { status: "healthy", checkedAt, message: withNotes("backed up; the first restore-proof has not run yet") };
    return notes.length > 0 ? { status: "healthy", checkedAt, message: notes.join("; ") } : { status: "healthy", checkedAt };
  }

  // --- internals

  /** Looks at the repository, and takes over what it holds when it is the right one. Makes one only when no backup was ever made from here. */
  #check(): Promise<RepositoryCheck> {
    const run = this.#checking.then(() => this.#checkNow());
    this.#checking = run.catch(() => {});
    return run;
  }

  async #checkNow(): Promise<RepositoryCheck> {
    const engine = this.#o.engine!;
    const known = knownRepository(this.#o.stateDir, this.#status);
    let createdAt = this.#status.repository?.createdAt;
    let c: RepositoryCheck | undefined;
    if (!known) {
      try {
        const init = await engine.init();
        if (!init.ok) this.#log(`backup: the repository cannot be opened (${init.error.code})`);
        else if (init.value.created) {
          createdAt = this.#now().toISOString();
          this.#log("backup: made a new backup repository");
        }
      } catch {
        c = { state: "unreachable", error: undefined };
      }
    }
    c ??= await checkRepository(engine, known);
    if (this.#closed) return c;
    const was = this.#status.repository?.state;
    this.#status.repository = { state: c.state, checkedAt: this.#now().toISOString(), ...(createdAt ? { createdAt } : {}) };
    if (c.state !== (was ?? "ready")) this.#log(c.state === "ready" ? "backup: the repository can be used again" : `backup: the repository cannot be used (${c.state})`);
    if (c.state !== "ready") return c;
    if (was !== undefined && was !== "ready") this.#cameBack = true;
    const newest = c.list.at(-1);
    const empty = this.#empty;
    if (empty && empty.earlier === undefined) {
      // The first look since the hub began empty, before it backed anything up here: what is there is from before.
      empty.earlier = c.list.length;
      if (newest) empty.newest = { id: newest.id, time: newest.time };
      this.#saveEmpty();
    } else if (empty && !empty.newest && this.#now().getTime() - Date.parse(empty.at) > NEW_REPOSITORY_MS) {
      // A first start, with no backup from before.
      this.#empty = undefined;
      this.#saveEmpty();
    }
    this.#listed(c.list);
    if (newest) this.#remember(c.id, newest);
    return c;
  }

  #remember(id: string, newest: { id: string; time: string }): void {
    try {
      rememberRepository(this.#o.stateDir, { id, newest });
    } catch (e) {
      this.#log(`backup: the repository could not be noted (${codeOf(e)})`);
    }
  }

  /** Why a repository that is not ready stops a backup or proof: a code for its run, and the error. */
  #unusable(c: Exclude<RepositoryCheck, { state: "ready" }>): { code: string; error: NovaError } {
    const gone = c.state === "missing" || c.state === "changed" || c.state === "older";
    const error = c.state === "wrong-key" || c.state === "damaged" ? engineError(c.error!) : new NovaUnavailableError(repositoryWords[c.state]);
    return { code: gone ? `repository-${c.state}` : (c.error?.code ?? "unavailable"), error };
  }

  /** Looks at the repository every so often; once it is back, makes up for the backup and the proof that failed without it. */
  #watch(): void {
    if (this.#closed) return;
    const ms = this.#o.checkMs ?? CHECK_MS;
    const t = setTimeout(
      async () => {
        this.#timers = this.#timers.filter((x) => x !== t);
        if (this.#closed) return;
        // A long backup, also one that this looking starts: the status still says the hub saves it.
        if (this.#busy || this.#looking) this.#save();
        else {
          this.#looking = true;
          void this.#quietly(this.#look()).finally(() => (this.#looking = false));
        }
        this.#watch();
      },
      this.#status.repository?.state === "ready" && !this.#cameBack ? ms.ready : ms.bad,
    );
    t.unref?.();
    this.#timers.push(t);
  }

  async #look(): Promise<void> {
    const c = await this.#check();
    if (this.#closed) return;
    this.#save();
    if (c.state !== "ready" || !this.#cameBack) return;
    this.#cameBack = false;
    const last = this.#status.lastBackup;
    if (last && (last.outcome === "failed" || this.#now().getTime() - Date.parse(last.finishedAt) > STALE_AFTER_MS)) await this.runScheduled("backup");
    if (this.#status.lastProof?.outcome === "failed" && !this.#closed) await this.runScheduled("proof");
  }

  async #refreshSnapshots(repositoryId: string): Promise<void> {
    const list = await this.#o.engine?.snapshots();
    if (!list?.ok) return;
    this.#listed(list.value);
    const newest = list.value.at(-1);
    if (newest) this.#remember(repositoryId, newest);
  }

  #listed(list: BackupSnapshot[]): void {
    this.#status.snapshots = list.length;
    const latest = list.at(-1);
    if (latest) this.#status.latestSnapshot = { id: latest.id, time: latest.time };
    else delete this.#status.latestSnapshot;
    const e = this.#empty;
    if (e?.newest) {
      const at = list.findIndex((x) => x.id === e.newest!.id);
      const earlier = at >= 0 ? at + 1 : list.filter((x) => x.time <= e.newest!.time).length;
      if (earlier !== e.earlier) {
        e.earlier = earlier;
        this.#saveEmpty();
      }
    }
    publishEmpty(this.#status, e, this.#hub);
    // Snapshots made after the one the last passed proof checked have never been proven.
    const proven = this.#status.provenSnapshot;
    const provenAt = proven ? list.findIndex((x) => x.id === proven.id) : -1;
    this.#status.unprovenSnapshots = provenAt >= 0 ? list.length - 1 - provenAt : proven ? list.filter((x) => x.time > proven.time).length : list.length;
    // A proof is due within two proof intervals of the last one that passed (or of the first snapshot).
    const base = proven?.provenAt ?? list[0]?.time;
    if (base) this.#status.proofStaleAt = new Date(Date.parse(base) + PROOF_STALE_AFTER_MS).toISOString();
    else delete this.#status.proofStaleAt;
  }

  /** The replaced folders a restore left beside the sources (no paths: the source and since when), and plain text that could not be removed. */
  #refreshFolders(): void {
    const found = findReplacedFolders(this.#o.sources());
    if (found.length > 0) this.#status.replacedFolders = found.map((f) => ({ source: f.source, since: f.since }));
    else delete this.#status.replacedFolders;
    if (this.#busy) return; // what is there now is in use
    const left = findLeftovers(this.#o.stateDir, this.#o.sources());
    if (left.length > 0) this.#status.leftovers = left;
    else delete this.#status.leftovers;
  }

  /** The unstable lists the state folder knows, by snapshot id (they ride in the next snapshot's meta). */
  #knownUnstable(): Record<string, string[]> {
    const dir = join(this.#o.stateDir, "snapshots");
    const out: Record<string, string[]> = {};
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return out;
    }
    for (const n of names) {
      if (!/^[A-Za-z0-9-]{1,64}\.json$/.test(n)) continue;
      try {
        const u = (JSON.parse(readFileSync(join(dir, n), "utf8")) as { unstable?: unknown }).unstable;
        if (Array.isArray(u)) out[n.slice(0, -5)] = u.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x));
      } catch {
        // an unreadable list is not knowledge
      }
    }
    return out;
  }

  #schedule(): void {
    if (!this.#o.engine || this.#closed) return;
    const plan = (at: "backupAt" | "proofAt", run: () => Promise<unknown>) => {
      const next = nextDailyAt(this.#now(), this.#o.schedule[at], this.#o.schedule.timeZone);
      if (at === "backupAt") this.#status.nextBackupAt = next.toISOString();
      else this.#status.nextProofAt = next.toISOString();
      // Long waits are re-armed in steps: a timer longer than 24.8 days overflows.
      const wait = Math.min(Math.max(0, next.getTime() - this.#now().getTime()), 6 * 3600_000);
      const t = setTimeout(async () => {
        this.#timers = this.#timers.filter((x) => x !== t);
        if (this.#closed) return;
        if (this.#now().getTime() >= next.getTime() - 1000) await this.#quietly(run());
        if (!this.#closed) {
          plan(at, run);
          this.#save();
        }
      }, wait);
      t.unref?.();
      this.#timers.push(t);
    };
    plan("backupAt", () => this.runScheduled("backup"));
    plan("proofAt", () => this.runScheduled("proof"));
  }

  #save(): void {
    this.#status.updatedAt = this.#now().toISOString();
    this.#refreshFolders();
    try {
      writeStatus(this.#o.stateDir, this.#status, this.#o.validateStatus);
      this.#saveFailed = undefined;
    } catch (e) {
      this.#saveFailed = codeOf(e);
      this.#log(`backup: the status file could not be written (${codeOf(e)})`);
    }
  }
}

/** The backups from before the hub started without its data; undefined when it did not, or none is there. */
export function lostData(s: BackupStatus | undefined): { earlier: number; newest: { id: string; time: string } } | undefined {
  const e = s?.startedEmpty;
  return e?.newest && e.earlier && !e.over ? { earlier: e.earlier, newest: e.newest } : undefined;
}

/**
 * The unstable list of a snapshot (pathKeys of the files that changed while
 * it was taken), from the state folder, else from the meta/unstable.json of
 * restored trees (a later snapshot carries the lists of the earlier ones).
 * Undefined when nothing knows it (the newest snapshot on a new machine).
 */
export function knownUnstable(stateDir: string, snapshotId: string, restoredRoots: readonly string[] = []): Set<string> | undefined {
  const keys = (u: unknown) => new Set(Array.isArray(u) ? u.filter((x): x is string => typeof x === "string") : []);
  try {
    const u = JSON.parse(readFileSync(join(stateDir, "snapshots", `${snapshotId}.json`), "utf8")) as { unstable?: unknown };
    if (Array.isArray(u.unstable)) return keys(u.unstable);
  } catch {
    // not known here (another machine, a wiped state folder)
  }
  for (const root of restoredRoots) {
    try {
      const all = JSON.parse(readFileSync(join(root, META_SOURCE, META_FILES.unstable), "utf8")) as Record<string, unknown>;
      if (Object.hasOwn(all, snapshotId) && Array.isArray(all[snapshotId])) return keys(all[snapshotId]);
    } catch {
      // that snapshot carries no lists
    }
  }
  return undefined;
}

/**
 * Checks a tree restored from a snapshot (<root>/<source>/..., with
 * <root>/meta/manifest.json) against the manifest it carries, skipping the
 * snapshot's unstable files by schema (or not at all) when they are known
 * (`unstable`); when they are not, every file is checked, a volatile one by
 * schema when its checksum differs (manifest.ts checkTree).
 */
export async function verifyRestored(
  root: string,
  unstable: ReadonlySet<string> | undefined,
  schema?: SchemaCheck,
): Promise<{ ok: true; check: Awaited<ReturnType<typeof checkTree>>; manifest: Manifest } | { ok: false; code: string }> {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, META_SOURCE, META_FILES.manifest), "utf8")) as Manifest;
    if (manifest.version !== 1 || !Array.isArray(manifest.entries)) return { ok: false, code: "manifest-invalid" };
  } catch {
    return { ok: false, code: "manifest-missing" };
  }
  return { ok: true, check: await checkTree(root, manifest.entries, unstable, schema), manifest };
}
