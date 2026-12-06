// BackupService: Nova's side of backups (core; the engine is a BackupPort
// adapter, restic in production). Design: docs/plans/phase1-backup-restore.md.
//
// - backupNow(): the manifest (pass 1), the snapshot of every source plus
//   "meta" (manifest + hub config), the manifest again (pass 2: what changed
//   while the backup ran is "unstable" for this snapshot), retention.
// - proofNow(): the restore-proof. The newest snapshot is restored into a
//   scratch folder in the state folder and every file is checked against the
//   manifest it carries (sha256, size, mode; links by target). Unstable files
//   are counted, not checked. The scratch folder is removed after.
// - A schedule: a nightly backup at backupAt and a restore-proof at proofAt
//   (wall-clock times in timeZone), and, when afterDeleteMs is set, a backup
//   that long after a deletion, so the deletion is in the newest snapshot.
// - health(): the "backup" component of /health, in plain words.
// - The status file (state.ts) after every backup and proof, for /health,
//   GET /api/backup and novad's recovery page.
//
// One operation at a time: a second backup or proof while one runs is
// NovaConflictError. Logs and errors carry codes and counts only, never a
// path (paths can be names the owner typed) or the engine's key.

import { mkdirSync, rmSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NovaConflictError, NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupSnapshot, BackupSource, RetentionPolicy } from "@nova/contracts/ports/backup.port";
import type { BackupRun, BackupSchedule, BackupStatus, ProofRun } from "@nova/contracts/schemas/backup-status";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import { buildManifest, checkTree, pathKey, unstablePaths, type Manifest } from "./manifest.ts";
import { nextDailyAt } from "./schedule.ts";
import { ensureStateDir, readStatus, writePrivate, writeStatus, type StatusValidator } from "./state.ts";

/** The name of the snapshot source that carries the manifest and the hub config. Never a data source's name. */
export const META_SOURCE = "meta";

/** A backup older than this makes the backup component degraded. */
export const STALE_AFTER_MS = 26 * 3600_000;

export interface BackupServiceOptions {
  /** The engine. Absent: backups are set up but no engine is installed; nothing is backed up and health says so. */
  engine?: BackupPort;
  /** The data sources, as they are now (a folder that does not exist yet is skipped). */
  sources: () => BackupSource[];
  stateDir: string;
  schedule: BackupSchedule;
  retention?: RetentionPolicy;
  /** Back up this long after a deletion; 0 or absent: no backup after a deletion. */
  afterDeleteMs?: number;
  /** The hub config file, copied into each snapshot's meta. */
  hubConfigFile?: string;
  validateStatus: StatusValidator;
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
  #closed = false;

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
    for (const s of options.sources()) if (s.name === META_SOURCE) throw new Error(`"${META_SOURCE}" is reserved for the backup's own manifest`);
  }

  get stateDir(): string {
    return this.#o.stateDir;
  }

  /** Prepares the state folder and the repository, writes the status, and starts the schedule. */
  async start(): Promise<void> {
    ensureStateDir(this.#o.stateDir);
    rmSync(join(this.#o.stateDir, "proof-scratch"), { recursive: true, force: true });
    if (this.#o.engine) {
      const init = await this.#o.engine.init();
      if (!init.ok) this.#log(`backup: the repository cannot be opened (${init.error.code})`);
      else {
        if (init.value.created) this.#log("backup: made a new backup repository");
        await this.#refreshSnapshots();
      }
    } else {
      this.#log("backup: backups are set up but no backup engine is installed; nothing is being backed up");
    }
    this.#schedule();
    this.#save();
  }

  close(): void {
    this.#closed = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
    if (this.#afterDelete) clearTimeout(this.#afterDelete);
  }

  status(): BackupStatus {
    return structuredClone(this.#status);
  }

  async snapshots(): Promise<Result<BackupSnapshot[]>> {
    if (!this.#o.engine) return err(new NovaUnavailableError("no backup engine is installed"));
    return this.#o.engine.snapshots();
  }

  /** A deletion landed: back up after afterDeleteMs (one backup for a burst of deletions). */
  noteDeletion(): void {
    const ms = this.#o.afterDeleteMs ?? 0;
    if (ms <= 0 || this.#closed || !this.#o.engine) return;
    if (this.#afterDelete) clearTimeout(this.#afterDelete);
    this.#afterDelete = setTimeout(() => {
      this.#afterDelete = undefined;
      void this.backupNow("after-delete").then((r) => {
        // A backup already running at that moment may predate the deletion: try again later.
        if (!r.ok && r.error.code === "conflict") this.noteDeletion();
      });
    }, ms);
    this.#afterDelete.unref?.();
  }

  async backupNow(trigger: BackupRun["trigger"]): Promise<Result<BackupRun>> {
    if (this.#busy) return err(new NovaConflictError("a backup or restore-proof is already running"));
    this.#busy = true;
    const startedAt = this.#now().toISOString();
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
      const sources = this.#o.sources();
      const before = await buildManifest(sources);
      const meta = join(this.#o.stateDir, "meta");
      rmSync(meta, { recursive: true, force: true });
      mkdirSync(meta, { recursive: true, mode: 0o700 });
      const manifest: Manifest = { version: 1, createdAt: startedAt, sources: sources.map((s) => s.name), entries: before };
      writePrivate(join(meta, "manifest.json"), JSON.stringify(manifest));
      if (this.#o.hubConfigFile) {
        try {
          copyFileSync(this.#o.hubConfigFile, join(meta, "hub-config.json"));
        } catch (e) {
          this.#log(`backup: the hub config could not be copied into the snapshot (${codeOf(e)})`);
        }
      }
      const snap = await engine.backup({ sources: [...sources, { name: META_SOURCE, path: meta }], tags: [trigger] });
      if (!snap.ok) {
        this.#log(`backup: failed (${snap.error.code})`);
        done({ outcome: "failed", code: snap.error.code });
        return err(snap.error);
      }
      const after = await buildManifest(sources);
      const unstable = unstablePaths(before, after);
      mkdirSync(join(this.#o.stateDir, "snapshots"), { recursive: true, mode: 0o700 });
      writePrivate(join(this.#o.stateDir, "snapshots", `${snap.value.id}.json`), JSON.stringify({ unstable: unstable.map(pathKey) }));
      let removed = 0;
      if (this.#o.retention) {
        const f = await engine.forget(this.#o.retention);
        if (f.ok) {
          removed = f.value.removed.length;
          for (const id of f.value.removed) rmSync(join(this.#o.stateDir, "snapshots", `${id}.json`), { force: true });
        } else if (f.error.code !== "not-supported") this.#log(`backup: removing old snapshots failed (${f.error.code})`);
      }
      await this.#refreshSnapshots();
      const files = before.filter((e) => e.type === "file");
      this.#log(`backup: snapshot ${snap.value.id} (${trigger}): ${files.length} files, ${unstable.length} changed while it ran${removed ? `, ${removed} old snapshot(s) removed` : ""}`);
      return ok(
        done({
          outcome: "ok",
          snapshotId: snap.value.id,
          files: files.length,
          bytes: files.reduce((n, e) => n + (e.size ?? 0), 0),
          changedDuringBackup: unstable.length,
          ...(this.#o.retention ? { removedSnapshots: removed } : {}),
        }),
      );
    } catch (e) {
      this.#log(`backup: failed (${codeOf(e)})`);
      done({ outcome: "failed", code: codeOf(e) });
      return err(new NovaUnavailableError(`the backup could not be made (${codeOf(e)})`));
    } finally {
      this.#busy = false;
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
      const list = await engine.snapshots();
      if (!list.ok) return ok(done({ outcome: "failed", code: list.error.code }));
      const latest = list.value.at(-1);
      if (!latest) return ok(done({ outcome: "failed", code: "no-snapshot" }));
      rmSync(scratch, { recursive: true, force: true });
      const r = await engine.restore({ snapshotId: latest.id, target: scratch });
      if (!r.ok) return ok(done({ outcome: "failed", code: r.error.code, snapshotId: latest.id }));
      const verdict = await verifyRestored(scratch, this.#o.stateDir, latest.id);
      if (!verdict.ok) return ok(done({ outcome: "failed", code: verdict.code, snapshotId: latest.id }));
      const c = verdict.check;
      const passed = c.mismatched === 0 && c.missing === 0;
      return ok(
        done({
          outcome: passed ? "passed" : "failed",
          ...(passed ? {} : { code: "mismatch" }),
          snapshotId: latest.id,
          checkedFiles: c.checked,
          mismatched: c.mismatched,
          missing: c.missing,
          skippedChanged: c.skipped,
        }),
      );
    } catch (e) {
      return ok(done({ outcome: "failed", code: codeOf(e) }));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      this.#busy = false;
    }
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = this.#now().toISOString();
    const s = this.#status;
    const degraded = (message: string): ServiceHealth => ({ status: "degraded", checkedAt, message });
    if (s.engine === "missing") return degraded("backups are set up but no backup engine is installed, so nothing is being backed up");
    const last = s.lastBackup;
    if (!last) return degraded("no backup has been made yet");
    if (last.outcome === "failed") return degraded(`the last backup failed (${last.code ?? "error"})`);
    const age = this.#now().getTime() - Date.parse(last.finishedAt);
    if (age > STALE_AFTER_MS) return degraded(`the last backup is ${Math.round(age / 3600_000)} hours old`);
    const proof = s.lastProof;
    if (proof?.outcome === "failed") {
      const what = proof.code === "mismatch" ? `${(proof.mismatched ?? 0) + (proof.missing ?? 0)} file(s) did not come back as they were` : `it could not run (${proof.code ?? "error"})`;
      return degraded(`the last restore-proof failed: ${what}`);
    }
    if (!proof) return { status: "healthy", checkedAt, message: "backed up; the first restore-proof has not run yet" };
    return { status: "healthy", checkedAt };
  }

  // --- internals

  async #refreshSnapshots(): Promise<void> {
    const list = await this.#o.engine?.snapshots();
    if (!list?.ok) return;
    this.#status.snapshots = list.value.length;
    const latest = list.value.at(-1);
    if (latest) this.#status.latestSnapshot = { id: latest.id, time: latest.time };
    else delete this.#status.latestSnapshot;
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
        if (this.#now().getTime() >= next.getTime() - 1000) await run();
        if (!this.#closed) {
          plan(at, run);
          this.#save();
        }
      }, wait);
      t.unref?.();
      this.#timers.push(t);
    };
    plan("backupAt", () => this.backupNow("scheduled"));
    plan("proofAt", () => this.proofNow());
  }

  #save(): void {
    this.#status.updatedAt = this.#now().toISOString();
    try {
      writeStatus(this.#o.stateDir, this.#status, this.#o.validateStatus);
    } catch (e) {
      this.#log(`backup: the status file could not be written (${codeOf(e)})`);
    }
  }
}

/**
 * Checks a tree restored from a snapshot (<root>/<source>/..., with
 * <root>/meta/manifest.json) against the manifest it carries, skipping the
 * snapshot's unstable files (when the state folder knows them).
 */
export async function verifyRestored(
  root: string,
  stateDir: string,
  snapshotId: string,
): Promise<{ ok: true; check: Awaited<ReturnType<typeof checkTree>>; manifest: Manifest } | { ok: false; code: string }> {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, META_SOURCE, "manifest.json"), "utf8")) as Manifest;
    if (manifest.version !== 1 || !Array.isArray(manifest.entries)) return { ok: false, code: "manifest-invalid" };
  } catch {
    return { ok: false, code: "manifest-missing" };
  }
  let skip = new Set<string>();
  try {
    const u = JSON.parse(readFileSync(join(stateDir, "snapshots", `${snapshotId}.json`), "utf8")) as { unstable?: unknown };
    if (Array.isArray(u.unstable)) skip = new Set(u.unstable.filter((x): x is string => typeof x === "string"));
  } catch {
    // Not known here (another machine, a wiped state folder): every file is checked.
  }
  return { ok: true, check: await checkTree(root, manifest.entries, skip), manifest };
}
