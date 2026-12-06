// TEST-ONLY reference implementation of contracts/ports/backup.port.ts. It
// exists to prove the backup contract suite can be passed and to run the
// wipe-and-restore proof (tests/e2e/backup-restore.test.ts) before the real
// engine lands. It is NOT Nova's backup engine: that is restic, behind
// adapters/backup-restic/ (Track B). Never wire this into a running hub.
//
// Layout of a repository folder:
//   config.json              { version, salt, check }: scrypt salt and an encrypted key check
//   objects/<mac>            one encrypted file content, named by its keyed hash
//   snapshots/<id>.snap      one encrypted snapshot (its file list)
//
// Encryption: AES-256-GCM per object (random 12-byte IV, tag checked on
// read), keys from scrypt(key, salt). Object names are an HMAC of the content
// under a second key, so equal content is stored once and a name says
// nothing without the key. The key is read from a file on each use, never
// held in an error or a message.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaPermissionDeniedError, NovaUnavailableError, NovaUpstreamError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type {
  BackupPort,
  BackupRequest,
  BackupSnapshot,
  RestoreRequest,
  RestoreSummary,
  RetentionPolicy,
  VerifyReport,
} from "@nova/contracts/ports/backup.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";

const SERVICE = "backup-reference";
const KEY_CHECK = "nova-backup-reference-key-check";
const IDENT = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface Entry {
  /** "<source>/<relative path>" with "/" separators; the source folder itself is "<source>". */
  path: string;
  type: "dir" | "file" | "link";
  mode: number;
  object?: string;
  size?: number;
  target?: string;
}

interface SnapshotFile extends BackupSnapshot {
  seq: number;
  entries: Entry[];
}

interface Keys {
  enc: Buffer;
  mac: Buffer;
}

class Integrity extends Error {}

export interface ReferenceRepoOptions {
  /** The repository folder. */
  repository: string;
  /** A file holding the key (one line). Never the key itself. */
  passwordFile: string;
  /** BROKEN ON PURPOSE (broken-variants.test.ts only): restore entries as they are, through links and "..". */
  unsafeRestore?: boolean;
}

export class ReferenceBackupRepo implements BackupPort {
  readonly #o: ReferenceRepoOptions;

  constructor(options: ReferenceRepoOptions) {
    this.#o = options;
  }

  async init(): Promise<Result<{ created: boolean }>> {
    return this.#guard(() => {
      const cfg = join(this.#o.repository, "config.json");
      if (existsSync(cfg)) {
        this.#keys();
        return { created: false };
      }
      mkdirSync(join(this.#o.repository, "objects"), { recursive: true, mode: 0o700 });
      mkdirSync(join(this.#o.repository, "snapshots"), { recursive: true, mode: 0o700 });
      const salt = randomBytes(16);
      const keys = derive(this.#password(), salt);
      const check = encrypt(keys.enc, Buffer.from(KEY_CHECK));
      writeFileSync(cfg, JSON.stringify({ version: 1, salt: salt.toString("base64"), check: check.toString("base64") }), { mode: 0o600 });
      return { created: true };
    });
  }

  async open(): Promise<Result<{ repositoryId: string }>> {
    return this.#guard(() => {
      const cfg = join(this.#o.repository, "config.json");
      if (!existsSync(cfg)) throw new NovaNotFoundError("there is no backup repository there");
      this.#keys();
      return { repositoryId: Buffer.from((JSON.parse(readFileSync(cfg, "utf8")) as { salt: string }).salt, "base64").toString("hex") };
    });
  }

  async backup(request: BackupRequest): Promise<Result<BackupSnapshot>> {
    if (request.sources.length === 0) return err(new NovaInvalidInputError("at least one source is needed"));
    const names = new Set<string>();
    for (const s of request.sources) {
      if (!IDENT.test(s.name) || names.has(s.name)) return err(new NovaInvalidInputError("source names must be unique identifiers"));
      names.add(s.name);
    }
    for (const t of request.tags ?? []) if (!IDENT.test(t)) return err(new NovaInvalidInputError("tags must be identifiers"));
    return this.#guard(() => {
      const keys = this.#keys();
      const entries: Entry[] = [];
      let files = 0;
      let bytes = 0;
      for (const s of request.sources) {
        const excluded = new Set((s.exclude ?? []).map((e) => e.replace(/\/+$/, "")));
        const walk = (abs: string, rel: string) => {
          const st = lstatSync(abs);
          const path = rel === "" ? s.name : `${s.name}/${rel}`;
          if (st.isSymbolicLink()) {
            entries.push({ path, type: "link", mode: st.mode & 0o777, target: readlinkSync(abs) });
          } else if (st.isDirectory()) {
            entries.push({ path, type: "dir", mode: st.mode & 0o777 });
            for (const n of readdirSync(abs).sort()) {
              const r = rel === "" ? n : `${rel}/${n}`;
              if (excluded.has(r)) continue;
              walk(join(abs, n), r);
            }
          } else if (st.isFile()) {
            const data = readFileSync(abs);
            const id = createHmac("sha256", keys.mac).update(data).digest("hex");
            const file = join(this.#o.repository, "objects", id);
            if (!existsSync(file)) writeAtomic(file, encrypt(keys.enc, data));
            entries.push({ path, type: "file", mode: st.mode & 0o777, object: id, size: data.length });
            files++;
            bytes += data.length;
          }
          // Sockets, fifos and devices are not backed up.
        };
        walk(s.path, "");
      }
      const existing = this.#readSnapshots(keys);
      const snap: SnapshotFile = {
        id: randomBytes(16).toString("hex"),
        time: new Date().toISOString(),
        sources: request.sources.map((s) => s.name),
        tags: [...(request.tags ?? [])],
        files,
        bytes,
        seq: existing.reduce((m, x) => Math.max(m, x.seq), 0) + 1,
        entries,
      };
      writeAtomic(join(this.#o.repository, "snapshots", `${snap.id}.snap`), encrypt(keys.enc, Buffer.from(JSON.stringify(snap))));
      return info(snap);
    });
  }

  async snapshots(): Promise<Result<BackupSnapshot[]>> {
    return this.#guard(() => this.#readSnapshots(this.#keys()).map(info));
  }

  async restore(request: RestoreRequest): Promise<Result<RestoreSummary>> {
    return this.#guard(() => {
      const keys = this.#keys();
      const snap = this.#readSnapshots(keys).find((s) => s.id === request.snapshotId);
      if (!snap) throw new NovaNotFoundError("no snapshot with that id");
      const target = resolve(request.target);
      if (existsSync(target)) {
        if (!statSync(target).isDirectory() || readdirSync(target).length > 0) throw new NovaConflictError("the restore target must be missing or an empty folder");
      }
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const wanted = (e: Entry) => {
        const source = e.path.split("/")[0]!;
        if (request.sources && !request.sources.includes(source)) return false;
        if (request.paths) {
          return request.paths.some((p) => {
            const q = p.replace(/\/+$/, "");
            // Everything under a wanted path, and the folders leading to it.
            return e.path === q || e.path.startsWith(`${q}/`) || (e.type === "dir" && q.startsWith(`${e.path}/`));
          });
        }
        return true;
      };
      const chosen = snap.entries.filter(wanted);
      // A snapshot is data from outside: every entry must stay inside the target, and none may
      // lie under a link (a restored link would carry the next write out of the target).
      if (!this.#o.unsafeRestore) {
        const links = new Set(snap.entries.filter((e) => e.type === "link").map((e) => e.path));
        for (const e of chosen) {
          const abs = resolve(target, ...e.path.split("/"));
          if (e.path.split("/").some((p) => p === ".." || p === "." || p === "") || !(abs === target || abs.startsWith(target + sep))) {
            throw new Integrity("a snapshot entry points outside the target");
          }
          const seg = e.path.split("/");
          for (let i = 1; i < seg.length; i++) if (links.has(seg.slice(0, i).join("/"))) throw new Integrity("a snapshot entry lies under a link");
        }
      }
      let files = 0;
      let bytes = 0;
      const dirs: Entry[] = [];
      for (const e of chosen) {
        const abs = this.#o.unsafeRestore ? join(target, e.path) : resolve(target, ...e.path.split("/"));
        if (!this.#o.unsafeRestore) {
          // Belt and braces: no folder on the way may be a link, whatever the list said.
          const seg = e.path.split("/");
          for (let i = 1; i < seg.length; i++) {
            const st = lstatSync(join(target, ...seg.slice(0, i)), { throwIfNoEntry: false });
            if (st?.isSymbolicLink()) throw new Integrity("a snapshot entry lies under a link");
          }
        }
        if (e.type === "dir") {
          mkdirSync(abs, { recursive: true, mode: 0o700 });
          dirs.push(e);
        } else if (e.type === "link") {
          mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
          symlinkSync(e.target!, abs);
        } else {
          mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
          const data = this.#readObject(keys, e.object!);
          writeFileSync(abs, data, { mode: 0o600, flag: this.#o.unsafeRestore ? "w" : "wx" });
          chmodSync(abs, e.mode);
          files++;
          bytes += data.length;
        }
      }
      // Folder modes last, deepest first, so a read-only folder does not stop its own contents.
      for (const d of dirs.sort((a, b) => b.path.length - a.path.length)) {
        const abs = resolve(target, ...d.path.split("/"));
        if (abs === target || abs.startsWith(target + sep)) chmodSync(abs, d.mode);
      }
      return { snapshotId: snap.id, files, bytes };
    });
  }

  /** Test harness only (BackupFixture.plantSnapshot): a snapshot holding exactly these entries, unchecked. */
  async plantSnapshot(entries: { path: string; type: "dir" | "file" | "link"; data?: string; target?: string }[]): Promise<string> {
    const r = await this.#guard(() => {
      const keys = this.#keys();
      const out: Entry[] = entries.map((e) => {
        if (e.type !== "file") return { path: e.path, type: e.type, mode: 0o700, ...(e.target !== undefined ? { target: e.target } : {}) };
        const data = Buffer.from(e.data ?? "");
        const id = createHmac("sha256", keys.mac).update(data).digest("hex");
        const file = join(this.#o.repository, "objects", id);
        if (!existsSync(file)) writeAtomic(file, encrypt(keys.enc, data));
        return { path: e.path, type: "file", mode: 0o600, object: id, size: data.length };
      });
      const existing = this.#readSnapshots(keys);
      const snap: SnapshotFile = {
        id: randomBytes(16).toString("hex"),
        time: new Date().toISOString(),
        sources: [...new Set(entries.map((e) => e.path.split("/")[0]!).filter((x) => IDENT.test(x)))],
        tags: [],
        seq: existing.reduce((m, x) => Math.max(m, x.seq), 0) + 1,
        entries: out,
      };
      writeAtomic(join(this.#o.repository, "snapshots", `${snap.id}.snap`), encrypt(keys.enc, Buffer.from(JSON.stringify(snap))));
      return snap.id;
    });
    if (!r.ok) throw r.error;
    return r.value;
  }

  async verify(): Promise<Result<VerifyReport>> {
    return this.#guard(() => {
      const keys = this.#keys();
      let okAll = true;
      const damaged: string[] = [];
      const dir = join(this.#o.repository, "snapshots");
      for (const n of readdirSync(dir)) {
        let snap: SnapshotFile;
        try {
          snap = JSON.parse(decrypt(keys.enc, readFileSync(join(dir, n))).toString("utf8")) as SnapshotFile;
        } catch {
          okAll = false;
          continue;
        }
        for (const e of snap.entries) {
          if (e.type !== "file") continue;
          try {
            this.#readObject(keys, e.object!);
          } catch {
            okAll = false;
            if (!damaged.includes(snap.id)) damaged.push(snap.id);
          }
        }
      }
      return { ok: okAll && damaged.length === 0, ...(damaged.length > 0 ? { damagedSnapshots: damaged } : {}) };
    });
  }

  async forget(policy: RetentionPolicy): Promise<Result<{ removed: string[] }>> {
    return this.#guard(() => {
      const keys = this.#keys();
      const all = this.#readSnapshots(keys).reverse(); // newest first
      const keep = new Set<string>();
      if (all[0]) keep.add(all[0].id);
      all.slice(0, policy.last ?? 0).forEach((s) => keep.add(s.id));
      const bucket = (n: number | undefined, key: (d: Date) => string) => {
        if (!n) return;
        const seen = new Set<string>();
        for (const s of all) {
          const k = key(new Date(s.time));
          if (seen.has(k)) continue;
          seen.add(k);
          if (seen.size > n) break;
          keep.add(s.id);
        }
      };
      bucket(policy.daily, (d) => d.toISOString().slice(0, 10));
      bucket(policy.weekly, (d) => `${d.getUTCFullYear()}-${Math.floor((d.getTime() / 86_400_000 + 3) / 7)}`);
      bucket(policy.monthly, (d) => d.toISOString().slice(0, 7));
      const removed = all.filter((s) => !keep.has(s.id)).map((s) => s.id);
      for (const id of removed) rmSync(join(this.#o.repository, "snapshots", `${id}.snap`), { force: true });
      // Prune: objects no kept snapshot uses.
      const used = new Set(this.#readSnapshots(keys).flatMap((s) => s.entries.filter((e) => e.object).map((e) => e.object!)));
      for (const n of readdirSync(join(this.#o.repository, "objects"))) if (!used.has(n)) rmSync(join(this.#o.repository, "objects", n), { force: true });
      return { removed };
    });
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = new Date().toISOString();
    const r = await this.#guard(() => {
      this.#keys();
      return true;
    });
    if (r.ok) return { status: "healthy", checkedAt };
    return { status: "unhealthy", checkedAt, message: `the backup repository cannot be used (${r.error.code})` };
  }

  // --- internals

  #password(): Buffer {
    try {
      return Buffer.from(readFileSync(this.#o.passwordFile, "utf8").replace(/\r?\n$/, ""));
    } catch {
      throw new NovaUnavailableError("the backup key file cannot be read");
    }
  }

  #keys(): Keys {
    let cfg: { salt: string; check: string };
    try {
      cfg = JSON.parse(readFileSync(join(this.#o.repository, "config.json"), "utf8")) as { salt: string; check: string };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw code === "ENOENT" ? new NovaUnavailableError("there is no backup repository there (run init first)") : new NovaUnavailableError(`the backup repository cannot be read (${code ?? "invalid"})`);
    }
    const keys = derive(this.#password(), Buffer.from(cfg.salt, "base64"));
    let check: Buffer;
    try {
      check = decrypt(keys.enc, Buffer.from(cfg.check, "base64"));
    } catch {
      throw new NovaPermissionDeniedError("the backup key does not open this repository", { reason: "permission" });
    }
    if (!timingSafeEqual(check, Buffer.from(KEY_CHECK))) throw new NovaPermissionDeniedError("the backup key does not open this repository", { reason: "permission" });
    return keys;
  }

  #readSnapshots(keys: Keys): SnapshotFile[] {
    const dir = join(this.#o.repository, "snapshots");
    const out: SnapshotFile[] = [];
    for (const n of readdirSync(dir)) {
      if (!n.endsWith(".snap")) continue;
      out.push(JSON.parse(decrypt(keys.enc, readFileSync(join(dir, n))).toString("utf8")) as SnapshotFile);
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  #readObject(keys: Keys, id: string): Buffer {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Integrity("bad object id");
    let raw: Buffer;
    try {
      raw = readFileSync(join(this.#o.repository, "objects", id));
    } catch {
      throw new Integrity("missing object");
    }
    const data = decrypt(keys.enc, raw);
    const mac = createHmac("sha256", keys.mac).update(data).digest("hex");
    if (mac !== id) throw new Integrity("object does not match its name");
    return data;
  }

  async #guard<T>(fn: () => T): Promise<Result<T>> {
    try {
      return ok(fn());
    } catch (e) {
      if (isNovaError(e)) return err(e);
      if (e instanceof Integrity || (e instanceof Error && /unable to authenticate|Unsupported state/i.test(e.message))) {
        return err(new NovaUpstreamError("the backup repository's data is damaged or was changed", { service: SERVICE, summary: "integrity" }));
      }
      const code = (e as NodeJS.ErrnoException).code;
      return err(new NovaUnavailableError(`the backup repository could not be used (${typeof code === "string" ? code : "error"})`));
    }
  }
}

function isNovaError(e: unknown): e is NovaError {
  return e instanceof Error && typeof (e as { code?: unknown }).code === "string" && typeof (e as { toWire?: unknown }).toWire === "function";
}

function derive(password: Buffer, salt: Buffer): Keys {
  const k = scryptSync(password, salt, 64, { N: 1 << 14, r: 8, p: 1 });
  return { enc: k.subarray(0, 32), mac: k.subarray(32) };
}

function encrypt(key: Buffer, data: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

function decrypt(key: Buffer, raw: Buffer): Buffer {
  if (raw.length < 28) throw new Integrity("too short");
  const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}

function writeAtomic(file: string, data: Buffer): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

function info(s: SnapshotFile): BackupSnapshot {
  return { id: s.id, time: s.time, sources: [...s.sources], tags: [...s.tags], files: s.files ?? 0, bytes: s.bytes ?? 0 };
}

/** A fresh reference repository in a temp folder, its key in a 0600 file: the suite's fixture shape. */
export async function referenceFixture(
  options: { unsafeRestore?: boolean } = {},
): Promise<{ port: ReferenceBackupRepo; repoDir: string; key: string; keyFile: string; withKey(key: string): ReferenceBackupRepo; plantSnapshot(entries: Parameters<ReferenceBackupRepo["plantSnapshot"]>[0]): Promise<string> }> {
  const base = mkdtempSync(join(tmpdir(), "nova-backup-ref-"));
  const repoDir = join(base, "repo");
  const key = randomBytes(18).toString("base64url");
  let n = 0;
  const keyFileFor = (k: string) => {
    const f = join(base, `key-${++n}`);
    writeFileSync(f, `${k}\n`, { mode: 0o600 });
    return f;
  };
  const keyFile = keyFileFor(key);
  const port = new ReferenceBackupRepo({ repository: repoDir, passwordFile: keyFile, ...(options.unsafeRestore ? { unsafeRestore: true } : {}) });
  return {
    port,
    repoDir,
    key,
    keyFile,
    withKey: (other) => new ReferenceBackupRepo({ repository: repoDir, passwordFile: keyFileFor(other), ...(options.unsafeRestore ? { unsafeRestore: true } : {}) }),
    plantSnapshot: (entries) => port.plantSnapshot(entries),
  };
}
