// The restic adapter: contracts/ports/backup.port.ts on the restic program.
// How it maps Nova's sources: snapshot.ts. How restic is run: run.ts.
//
// Reading calls take no lock in the repository (--no-lock), so one that
// cannot be written to can still be restored from, and looking at it
// never gets in a backup's way.
//
// No error here holds restic's words, a path or the repository's location.

import { access, constants, lstat, mkdir, mkdtemp, chmod, readdir, realpath, rename, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaPermissionDeniedError, NovaTimeoutError, NovaUnavailableError, NovaUpstreamError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupPort, BackupRequest, BackupSnapshot, BackupSource, RestoreRequest, RestoreSummary, RetentionPolicy, VerifyReport } from "@nova/contracts/ports/backup.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import { dropEndedRecords, lockIsDead, parseLock } from "./locks.ts";
import { ResticRunner, type RunResult } from "./run.ts";
import { IDENTIFIER, MARK, novaSnapshots, pattern, snapshotInfo, SnapshotReader, snapshotTags, sourcesOf, UnsafeSnapshot, within, type ResticSnapshot } from "./snapshot.ts";

export interface ResticBackupOptions {
  /** The restic program (release.ts findRestic). */
  restic: string;
  /** The repository: a folder, as an absolute path (repositoryProblem). */
  repository: string;
  /** A file holding the repository's key. Read by restic only. */
  passwordFile: string;
  /** How long a look at the repository may take. Default 15 s. */
  lookMs?: number;
  /** How long a backup, a restore, a check or a clean-up may take. Default 3 hours. */
  workMs?: number;
  /** How long a restic past its limit has to end by itself. Default 5 s. */
  killAfterMs?: number;
  /**
   * A folder of this machine where each running restic is recorded, so that a
   * lock one leaves when it is killed can be removed (locks.ts). Without it, no
   * lock is ever removed: each is a conflict until the owner unlocks.
   */
  runDir?: string;
}

const NO_REPOSITORY = 10;
const LOCKED = 11;
const WRONG_KEY = 12;
/** A backup that could not read everything: restic made a snapshot all the same. */
const INCOMPLETE = 3;

/** restic's words for data that is not what it was (it has one exit code for that and everything else). */
const DAMAGED = /ciphertext verification failed|invalid data|too short|unexpected (file size|EOF)|hash mismatch|not found in (the )?(index|repository)|failed to load|(Load|LoadRaw|ReadFull|StreamPack)\((<|\\u003c)|invalid child node|node names|not ordered|duplicate node/i;
/** ... and for a disk that cannot be read or written just now, whatever else it says. */
const UNREACHABLE = /input\/output error|permission denied|stale (NFS )?file handle|no such device|transport endpoint|no space left|read-only file system/i;
const showsDamage = (stderr: string) => DAMAGED.test(stderr) && !UNREACHABLE.test(stderr);

/** Why a repository setting cannot be used; undefined when it can. Only folders so far (a copy somewhere else is the owner's decision D1). */
export function repositoryProblem(repository: string): string | undefined {
  if (!repository.startsWith("/") || repository.includes("\0")) return "backup.repository must be a folder on this machine, as a full path starting with / (a disk that is always mounted at the same place is fine)";
  return undefined;
}

const damaged = () => new NovaUpstreamError("the backup repository's data is damaged or was changed", { service: "restic", summary: "integrity" });
const wrongKey = () => new NovaPermissionDeniedError("the backup key does not open this repository", { reason: "permission" });
const isFolder = async (path: string) => (await lstat(path).catch(() => undefined))?.isDirectory() === true;

export class ResticBackup implements BackupPort {
  readonly #o: ResticBackupOptions;
  readonly #restic: ResticRunner;
  readonly #lookMs: number;
  readonly #workMs: number;
  /** A look ran out of time: until then no other one waits as long again. */
  #hungUntil = 0;

  constructor(options: ResticBackupOptions) {
    const problem = repositoryProblem(options.repository);
    if (problem) throw new Error(problem);
    this.#o = options;
    this.#lookMs = options.lookMs ?? 15_000;
    this.#workMs = options.workMs ?? 3 * 3600_000;
    this.#restic = new ResticRunner({ restic: options.restic, repository: options.repository, passwordFile: options.passwordFile, killAfterMs: options.killAfterMs ?? 5000, ...(options.runDir ? { runDir: options.runDir } : {}) });
  }

  async init(): Promise<Result<{ created: boolean }>> {
    const there = await this.open();
    if (there.ok) return ok({ created: false });
    if (there.error.code !== "not-found") return there;
    const r = await this.#restic.run(["init", "--json"], this.#lookMs);
    if (r.code !== 0) return err(this.#error(r));
    return ok({ created: true });
  }

  async open(): Promise<Result<{ repositoryId: string }>> {
    const r = await this.#look(["cat", "config", "--no-lock"]);
    if (!r.ok) return r;
    if (r.value.code === NO_REPOSITORY) return err(new NovaNotFoundError("there is no backup repository there"));
    // A repository whose making was cut off before it had a key: no key opens it, so restic says the key is wrong.
    const none = (dir: string) => readdir(join(this.#o.repository, dir)).then((k) => k.length === 0, (e: NodeJS.ErrnoException) => e.code === "ENOENT");
    const keyless = r.value.code === WRONG_KEY && (await none("keys"));
    // One that holds backups but has no key any more lost its keys: no key will open it.
    if (keyless && !(await none("snapshots"))) return err(damaged());
    if (keyless) {
      return err(new NovaUnavailableError("the backup repository there was never finished (it has no key) and holds no backup: move it away, and the hub makes a new one"));
    }
    if (r.value.code !== 0) return err(this.#error(r.value));
    try {
      const { id } = JSON.parse(r.value.stdout) as { id?: unknown };
      if (typeof id === "string" && /^[0-9a-f]{64}$/.test(id)) return ok({ repositoryId: id });
    } catch {
      // not a config
    }
    return err(damaged());
  }

  async backup(request: BackupRequest): Promise<Result<BackupSnapshot>> {
    const bad = (why: string) => err(new NovaInvalidInputError(why));
    if (request.sources.length === 0) return bad("at least one source is needed");
    if (new Set(request.sources.map((s) => s.name)).size !== request.sources.length || !request.sources.every((s) => IDENTIFIER.test(s.name))) return bad("source names must be unique identifiers");
    if (!(request.tags ?? []).every((t) => IDENTIFIER.test(t))) return bad("tags must be identifiers");
    const missing = () => err(new NovaUnavailableError("a source folder is not there"));
    const sources: BackupSource[] = [];
    for (const s of request.sources) {
      if (!(await isFolder(s.path))) return missing();
      // The path as restic and a restore go by it: no link on the way to the folder.
      const path = await realpath(s.path).catch(() => undefined);
      if (path === undefined) return missing();
      if (sources.some((o) => within(path, o.path) || within(o.path, path))) return bad("a source must not be inside another");
      sources.push({ ...s, path });
    }
    const exclude = sources.flatMap((s) => (s.exclude ?? []).map((e) => `${s.path}/${e.replace(/\/+$/, "")}`));
    let id: string | undefined;
    const r = await this.#locking(() =>
      this.#restic.run(
        ["backup", "--json", "--host", "nova", ...snapshotTags(sources, request.tags ?? []).flatMap((t) => ["--tag", t]), ...exclude.flatMap((e) => ["--exclude", pattern(e)]), "--", ...sources.map((s) => s.path)],
        this.#workMs,
        (l) => {
          const m = message(l);
          if (m["message_type"] === "summary" && typeof m["snapshot_id"] === "string") id = m["snapshot_id"];
        },
      ),
    );
    if (id !== undefined && (r.code === INCOMPLETE || !(await all(sources, (s) => isFolder(s.path))))) {
      // A snapshot with files missing must not be taken for a backup.
      const f = await this.#locking(() => this.#restic.run(["forget", id!], this.#workMs));
      return err(
        new NovaUnavailableError(
          f.code === 0
            ? "some files could not be read, so the backup was not kept"
            : `some files could not be read; the incomplete backup ${id} could not be removed and is still listed (restic forget ${id} removes it)`,
        ),
      );
    }
    if (r.code !== 0) return err(this.#error(r));
    const list = await this.snapshots();
    if (!list.ok) return list;
    const made = list.value.find((s) => s.id === id);
    return made ? ok(made) : err(new NovaUnavailableError("the backup that was made is not listed"));
  }

  async snapshots(): Promise<Result<BackupSnapshot[]>> {
    const list = await this.#list();
    return list.ok ? ok(list.value.map(snapshotInfo)) : list;
  }

  async restore(request: RestoreRequest): Promise<Result<RestoreSummary>> {
    const list = await this.#list();
    if (!list.ok) return list;
    const snap = list.value.find((s) => s.id === request.snapshotId);
    if (!snap) return err(new NovaNotFoundError("no snapshot with that id"));
    try {
      return await this.#restore(snap, request);
    } catch (e) {
      if (e instanceof UnsafeSnapshot) return err(damaged());
      const code = (e as NodeJS.ErrnoException).code;
      return err(new NovaUnavailableError(`the restore could not write its files (${typeof code === "string" ? code : "error"})`));
    }
  }

  async #restore(snap: ResticSnapshot, request: RestoreRequest): Promise<Result<RestoreSummary>> {
    const { target } = request;
    const there = await readdir(target).catch((e: NodeJS.ErrnoException) => e.code);
    if (there !== "ENOENT" && (!Array.isArray(there) || there.length > 0)) return err(new NovaConflictError("the restore target must be missing or an empty folder"));

    // All of the snapshot is checked before any of it is written. Its id is a checksum of
    // everything in it, so what is written below is what was checked.
    const sources = sourcesOf(snap);
    const reader = new SnapshotReader(sources);
    let unsafe: unknown;
    const ls = await this.#restic.run(["ls", "--json", "--no-lock", snap.id], this.#workMs, (l) => {
      try {
        reader.line(l);
      } catch (e) {
        unsafe = e;
        throw e;
      }
    });
    if (unsafe !== undefined) return err(damaged());
    if (ls.code !== 0) return err(this.#error(ls));

    const asked = request.paths?.map((p) => p.replace(/\/+$/, ""));
    const wanted = [...reader.entries].filter(
      ([path]) => (!request.sources || request.sources.includes(path.split("/")[0]!)) && (!asked || asked.some((p) => within(path, p))),
    );
    await mkdir(target, { recursive: true, mode: 0o700 });
    const files = wanted.filter(([, e]) => e.type === "file");
    const summary: RestoreSummary = { snapshotId: snap.id, files: files.length, bytes: files.reduce((n, [, e]) => n + e.size, 0) };
    if (wanted.length === 0) return ok(summary);

    const names = new Set(wanted.map(([path]) => path.split("/")[0]!));
    const absolute = (path: string) => sources.get(path.split("/")[0]!)! + path.slice(path.split("/")[0]!.length);
    const include = (asked?.filter((p) => names.has(p.split("/")[0]!) && reader.entries.has(p)) ?? [...names]).map(absolute);
    const scratch = await mkdtemp(join(target, ".restic-"));
    const r = await this.#restic.run(["restore", "--json", "--no-lock", "--exclude-xattr", "*", "--target", scratch, ...include.flatMap((p) => ["--include", pattern(p)]), snap.id], this.#workMs, () => {});
    if (r.code !== 0) {
      // Damage, or a repository that went away meanwhile (a disk unplugged): only the first is damage.
      const there = r.code === 1 ? await this.open() : undefined;
      if (there && !there.ok && there.error.code !== "upstream-error") return err(there.error.code === "not-found" ? this.#gone() : there.error);
      return err(this.#error(r));
    }

    // <scratch>/<the source's absolute path> becomes <target>/<source>.
    for (const name of names) {
      const from = scratch + sources.get(name)!;
      // The folders on the way there have the modes of the real ones, which may keep us out.
      const way: string[] = [];
      for (let d = dirname(from); d.startsWith(scratch); d = dirname(d)) way.unshift(d);
      for (const d of way) await chmod(d, 0o700);
      const { mode } = await lstat(from);
      await chmod(from, 0o700);
      await rename(from, join(target, name));
      await chmod(join(target, name), mode & 0o777);
      for (const d of way.reverse()) if (!(await rmdir(d).then(() => true, () => false))) break;
    }
    if (await isFolder(scratch)) throw new UnsafeSnapshot("something besides the sources");
    // What restic says it restored is there.
    for (const [path, e] of wanted) {
      if (path.includes("�")) continue; // not its real name
      const st = await lstat(join(target, path)).catch((x: NodeJS.ErrnoException) => x.code);
      if (st === "ENOENT" || (typeof st === "object" && e.type === "file" && st?.isFile() !== true)) throw new UnsafeSnapshot("not all of it came back");
    }
    return ok(summary);
  }

  async verify(): Promise<Result<VerifyReport>> {
    let errors: number | undefined;
    const r = await this.#locking(() =>
      this.#restic.run(["check", "--json", "--read-data"], this.#workMs, (l) => {
        const m = message(l);
        if (m["message_type"] === "summary" && typeof m["num_errors"] === "number") errors = m["num_errors"];
      }),
    );
    if (r.code === 0) return ok({ ok: errors === undefined || errors === 0 });
    if (r.code === 1) {
      // Damage, or a repository that went away meanwhile.
      const there = await this.open();
      if (!there.ok && there.error.code !== "upstream-error") return err(there.error.code === "not-found" ? this.#gone() : there.error);
      if (!there.ok || (errors ?? 0) > 0 || showsDamage(r.stderr)) return ok({ ok: false });
    }
    return err(this.#error(r));
  }

  async forget(policy: RetentionPolicy): Promise<Result<{ removed: string[] }>> {
    const keep = Object.entries({ ...policy, last: Math.max(1, policy.last ?? 0) }).filter(([, n]) => n !== undefined && n !== 0);
    if (!keep.every(([k, n]) => ["last", "daily", "weekly", "monthly"].includes(k) && Number.isSafeInteger(n) && n > 0)) return err(new NovaInvalidInputError("how many snapshots to keep must be whole numbers"));
    // Only Nova's snapshots, as one list.
    const r = await this.#locking(() => this.#restic.run(["forget", "--json", "--tag", MARK, "--group-by", "", ...keep.map(([k, n]) => `--keep-${k}=${n}`)], this.#workMs));
    if (r.code !== 0) return err(this.#error(r));
    let removed: string[] = [];
    try {
      const groups = JSON.parse(r.stdout.trim() || "[]") as { remove?: { id: string }[] | null }[];
      removed = groups.flatMap((g) => g.remove ?? []).map((s) => s.id);
    } catch {
      return err(new NovaUnavailableError("restic's answer could not be read"));
    }
    if (removed.length > 0) {
      const p = await this.#locking(() => this.#restic.run(["prune", "--json"], this.#workMs));
      if (p.code !== 0) return err(this.#error(p));
    }
    return ok({ removed });
  }

  async health(): Promise<ServiceHealth> {
    const started = Date.now();
    const r = await this.open();
    const checkedAt = new Date().toISOString();
    const shut = r.ok ? await this.#unwritable() : undefined;
    if (shut) return { status: "unhealthy", checkedAt, message: this.#error({ code: 1, stdout: "", stderr: shut, timedOut: false, timeoutMs: 0 }).message };
    if (r.ok) return { status: "healthy", checkedAt, latencyMs: Date.now() - started };
    return { status: "unhealthy", checkedAt, message: `the backup repository cannot be used (${r.error.code})` };
  }

  // --- internals

  /** A short reading call. The key file is checked first: restic has no exit code for one that is missing or empty. */
  async #look(args: string[]): Promise<Result<RunResult>> {
    const key = await stat(this.#o.passwordFile).catch(() => undefined);
    if (!key?.isFile() || key.size === 0) return err(wrongKey());
    if (Date.now() < this.#hungUntil) return err(new NovaTimeoutError("the backup repository does not answer", this.#lookMs));
    const r = await this.#restic.run(args, this.#lookMs);
    if (r.timedOut) this.#hungUntil = Date.now() + this.#lookMs;
    return ok(r);
  }

  /** Nova's snapshots, oldest first. */
  async #list(): Promise<Result<ResticSnapshot[]>> {
    const r = await this.#look(["snapshots", "--json", "--no-lock"]);
    if (!r.ok) return r;
    if (r.value.code !== 0) return err(this.#error(r.value));
    try {
      return ok(novaSnapshots(JSON.parse(r.value.stdout) as ResticSnapshot[]));
    } catch {
      return err(new NovaUnavailableError("restic's answer could not be read"));
    }
  }

  /** A call that takes a lock. One that finds a lock whose process is gone removes it and tries once more. */
  async #locking(run: () => Promise<RunResult>): Promise<RunResult> {
    const shut = await this.#unwritable();
    if (shut) return { code: 1, stdout: "", stderr: shut, timedOut: false, timeoutMs: 0 };
    const r = await run();
    return r.code === LOCKED && (await this.#removeDeadLocks()) ? run() : r;
  }

  async #removeDeadLocks(): Promise<boolean> {
    const ids = await this.#restic.run(["list", "locks", "--no-lock"], this.#lookMs);
    let any = false;
    // A record is dropped only once nothing in the repository may still need it: every lock was
    // read, and none of its process is left (one that could not be removed keeps its record).
    let allRead = ids.code === 0;
    const left = new Set<number>();
    for (const id of ids.stdout.split("\n").filter((l) => /^[0-9a-f]{64}$/.test(l))) {
      const r = await this.#restic.run(["cat", "lock", id, "--no-lock"], this.#lookMs);
      const lock = r.code === 0 ? parseLock(r.stdout) : undefined;
      if (!lock) {
        allRead = false;
        continue;
      }
      const gone = lockIsDead(lock, this.#o.runDir) && (await unlink(join(this.#o.repository, "locks", id)).then(() => true, () => false));
      if (gone) any = true;
      else left.add(lock.pid);
    }
    if (this.#o.runDir && allRead) dropEndedRecords(this.#o.runDir, left);
    return any;
  }

  /**
   * Why restic cannot write its lock, when it cannot: restic would retry for
   * about 15 minutes and then only fail. Nothing when it can, when the folder
   * is not there (restic says that better), or when the disk does not answer
   * within a few seconds (restic's own time limit then applies).
   */
  async #unwritable(): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const look = access(join(this.#o.repository, "locks"), constants.W_OK).then(
      () => undefined,
      (e: NodeJS.ErrnoException) => (e.code === "EROFS" ? "read-only file system" : e.code === "EACCES" || e.code === "EPERM" ? "locks: permission denied" : undefined),
    );
    try {
      return await Promise.race([look, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 5000)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  #gone(): NovaError {
    return new NovaUnavailableError("there is no backup repository there");
  }

  #error(r: RunResult): NovaError {
    if (r.timedOut) return new NovaTimeoutError("restic took too long", r.timeoutMs);
    switch (r.code) {
      case undefined:
        return new NovaUnavailableError(r.signal ? `restic was stopped before it finished (${r.signal})` : "restic could not be run");
      case NO_REPOSITORY:
        return this.#gone();
      case LOCKED:
        return new NovaConflictError("the backup repository is in use by another restic");
      case WRONG_KEY:
        return wrongKey();
    }
    if (/read-only file system/i.test(r.stderr)) return new NovaUnavailableError("the backup disk can only be read");
    if (/^locks: permission denied$/.test(r.stderr)) return new NovaUnavailableError("the hub may not write to the backup folder; check its permissions");
    if (showsDamage(r.stderr)) return damaged();
    if (/no space left on device/i.test(r.stderr)) return new NovaUnavailableError("the disk is full");
    return new NovaUnavailableError(`restic failed (exit ${r.code})`);
  }
}

/** A line restic wrote; nothing when it is not a message. */
function message(line: string): Record<string, unknown> {
  try {
    const m = JSON.parse(line) as unknown;
    return m !== null && typeof m === "object" ? (m as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function all<T>(items: T[], test: (item: T) => Promise<boolean>): Promise<boolean> {
  for (const i of items) if (!(await test(i))) return false;
  return true;
}
