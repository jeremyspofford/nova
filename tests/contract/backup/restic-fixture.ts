// The real restic for the backup suite and the e2e, and raw objects written
// into a restic repository with its key, as a hostile or broken program could.
// Format: https://restic.readthedocs.io/en/stable/100_references.html
//
// There is no skipping: without restic these tests fail (npm run restic:install).

import { createCipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { ResticBackup, type ResticBackupOptions } from "@nova/adapter-backup-restic/backup";
import { findRestic } from "@nova/adapter-backup-restic/release";
import type { BackupFixture, PlantedEntry } from "./suite.ts";

const found = findRestic();
if ("problem" in found) throw new Error(`the restic tests need restic: ${found.problem}`);
export const RESTIC = found.path;

/** Runs restic itself on a test's repository. */
export function restic(repository: string, passwordFile: string, args: string[]): string {
  return execFileSync(RESTIC, ["--no-cache", ...args], { env: { RESTIC_REPOSITORY: repository, RESTIC_PASSWORD_FILE: passwordFile }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function poly1305(key: Buffer, data: Buffer): Buffer {
  const le = (b: Buffer) => BigInt(`0x${Buffer.from(b).reverse().toString("hex") || "0"}`);
  const r = le(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  let a = 0n;
  for (let i = 0; i < data.length; i += 16) a = ((a + le(Buffer.concat([data.subarray(i, i + 16), Buffer.from([1])]))) * r) % ((1n << 130n) - 5n);
  a = (a + le(key.subarray(16))) & ((1n << 128n) - 1n);
  return Buffer.from(a.toString(16).padStart(32, "0"), "hex").reverse();
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

interface MasterKey {
  mac: { k: string; r: string };
  encrypt: string;
}

/** Writes objects into a repository with its master key. */
export class RawRepository {
  readonly #dir: string;
  readonly #key: MasterKey;

  constructor(dir: string, passwordFile: string) {
    this.#dir = dir;
    this.#key = JSON.parse(restic(dir, passwordFile, ["cat", "masterkey", "--no-lock"])) as MasterKey;
  }

  /**
   * Replaces the repository's key with one that opens it as fast as scrypt
   * allows. restic makes each call take half a second, by design; a test of
   * the hub makes hundreds.
   */
  makeFast(password: string): void {
    for (const k of readdirSync(join(this.#dir, "keys"))) renameSync(join(this.#dir, "keys", k), `${this.#dir}-slow-key-${k}`);
    const salt = randomBytes(64);
    const [N, r, p] = [16, 1, 1];
    const d = scryptSync(password, salt, 64, { N, r, p });
    const b64 = (x: Buffer) => x.toString("base64");
    const own: MasterKey = { encrypt: b64(d.subarray(0, 32)), mac: { k: b64(d.subarray(32, 48)), r: b64(d.subarray(48)) } };
    const key = JSON.stringify({ created: new Date().toISOString(), username: "x", hostname: "x", kdf: "scrypt", N, r, p, salt: b64(salt), data: b64(this.#seal(Buffer.from(JSON.stringify(this.#key)), own)) });
    writeFileSync(join(this.#dir, "keys", sha(key)), key);
  }

  #seal(data: Buffer, key: MasterKey = this.#key): Buffer {
    const b = (s: string) => Buffer.from(s, "base64");
    const iv = randomBytes(16);
    const c = createCipheriv("aes-256-ctr", b(key.encrypt), iv);
    const text = Buffer.concat([c.update(data), c.final()]);
    const nonce = createCipheriv("aes-128-ecb", b(key.mac.k), null).setAutoPadding(false).update(iv);
    return Buffer.concat([iv, text, poly1305(Buffer.concat([b(key.mac.r), nonce]), text)]);
  }

  #file(kind: "index" | "snapshots" | "locks", value: unknown): string {
    const sealed = this.#seal(Buffer.from(JSON.stringify(value)));
    const id = sha(sealed);
    writeFileSync(join(this.#dir, kind, id), sealed);
    return id;
  }

  /** One pack holding one blob, and its index. Answers the blob's id. */
  #blob(type: "data" | "tree", data: Buffer): string {
    const id = sha(data);
    const body = this.#seal(data);
    const head = Buffer.alloc(37);
    head[0] = type === "data" ? 0 : 1;
    head.writeUInt32LE(body.length, 1);
    Buffer.from(id, "hex").copy(head, 5);
    const header = this.#seal(head);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    const pack = Buffer.concat([body, header, length]);
    const name = sha(pack);
    mkdirSync(join(this.#dir, "data", name.slice(0, 2)), { recursive: true });
    writeFileSync(join(this.#dir, "data", name.slice(0, 2), name), pack);
    this.#file("index", { packs: [{ id: name, blobs: [{ id, type, offset: 0, length: body.length }] }] });
    return id;
  }

  file(name: string, text: string): object {
    const data = Buffer.from(text);
    return { ...meta(name, "file", 0o600), size: data.length, content: [this.#blob("data", data)] };
  }
  link(name: string, target: string, more: object = {}): object {
    return { ...meta(name, "symlink", 0o777), linktarget: target, ...more };
  }
  dir(name: string, nodes: object[]): object {
    return { ...meta(name, "dir", 0o700), subtree: this.tree(nodes) };
  }
  tree(nodes: object[]): string {
    return this.#blob("tree", Buffer.from(`${JSON.stringify({ nodes })}\n`));
  }
  /** A snapshot of one source, "data", kept at /data. */
  snapshot(nodes: object[], tags = ["nova-backup", `nova-src:data:${Buffer.from("/data").toString("base64url")}`]): string {
    return this.#file("snapshots", { time: new Date().toISOString(), tree: this.tree(nodes), paths: ["/data"], hostname: "nova", username: "x", tags });
  }
  lock(lock: { time: Date; hostname: string; pid: number; exclusive: boolean }): string {
    return this.#file("locks", { ...lock, time: lock.time.toISOString(), username: "x", uid: 0, gid: 0 });
  }
}

const meta = (name: string, type: string, mode: number) => {
  const t = "2026-12-01T00:00:00Z";
  return { name, type, mode: type === "dir" ? mode + 2 ** 31 : type === "symlink" ? mode + 2 ** 27 : mode, mtime: t, atime: t, ctime: t, uid: process.getuid!(), gid: process.getgid!(), user: "x", inode: 1, links: 1 };
};

/** The adapter, on repositories it makes fast. */
export class FastResticBackup extends ResticBackup {
  readonly #fast: ResticBackupOptions;
  constructor(options: ResticBackupOptions) {
    super(options);
    this.#fast = options;
  }
  override async init(): ReturnType<ResticBackup["init"]> {
    const r = await super.init();
    if (r.ok && r.value.created) new RawRepository(this.#fast.repository, this.#fast.passwordFile).makeFast(readFileSync(this.#fast.passwordFile, "utf8").trim());
    return r;
  }
}

/** Entries as a tree: what comes first at a name stays, so a link and what is "under" it become a link and a folder of one name. */
function plant(raw: RawRepository, entries: PlantedEntry[]): string {
  interface Dir { links: object[]; files: object[]; dirs: Map<string, Dir> }
  const dir = (): Dir => ({ links: [], files: [], dirs: new Map() });
  const root = dir();
  const at = (path: string[]): Dir => path.reduce((d, n) => d.dirs.get(n) ?? (d.dirs.set(n, dir()), d.dirs.get(n)!), root);
  for (const e of entries) {
    // A path that is not plain is one name in the folder it starts in, as a hostile program would write it.
    const cut = e.path.split("/").findIndex((s) => s === "" || s === "." || s === "..");
    const parts = cut < 0 ? e.path.split("/") : [...e.path.split("/").slice(0, cut), e.path.split("/").slice(cut).join("/")];
    const name = parts.pop()!;
    if (e.type === "dir") at([...parts, name]);
    else if (e.type === "link") at(parts).links.push(raw.link(name, e.target!));
    else at(parts).files.push(raw.file(name, e.data ?? ""));
  }
  const nodes = (d: Dir): object[] => [...d.links, ...d.files, ...[...d.dirs].map(([name, sub]) => raw.dir(name, nodes(sub)))];
  return raw.snapshot(nodes(root));
}

export interface ResticFixture extends BackupFixture {
  port: ResticBackup;
  keyFile: string;
  base: string;
  /** Where its restic runs are recorded (run.ts). */
  runDir: string;
  /** Another adapter on the same repository. */
  make(options: Partial<ResticBackupOptions>): ResticBackup;
  raw(): RawRepository;
}

/** The folders this test's fixtures made, some 260 in each. Import this module at the top of a test file: later, the hook is not registered. */
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

export async function resticFixture(): Promise<ResticFixture> {
  const base = mkdtempSync(join(tmpdir(), "nova-backup-restic-"));
  made.push(base);
  const repoDir = join(base, "repo");
  const key = randomBytes(18).toString("base64url");
  let n = 0;
  const keyFileFor = (k: string) => {
    const f = join(base, `key-${++n}`);
    writeFileSync(f, `${k}\n`, { mode: 0o600 });
    return f;
  };
  const keyFile = keyFileFor(key);
  const runDir = join(base, "runs");
  const make = (o: Partial<ResticBackupOptions>) => new ResticBackup({ restic: RESTIC, repository: repoDir, passwordFile: keyFile, runDir, ...o });
  return {
    port: make({}),
    repoDir,
    runDir,
    key: readFileSync(keyFile, "utf8").trim(),
    keyFile,
    base,
    make,
    withKey: (other) => make({ passwordFile: keyFileFor(other) }),
    raw: () => new RawRepository(repoDir, keyFile),
    plantSnapshot: async (entries) => plant(new RawRepository(repoDir, keyFile), entries),
  };
}

/** The same, on a repository that opens fast. */
export async function fastResticFixture() {
  const f = await resticFixture();
  const port: ResticBackup = new FastResticBackup({ restic: RESTIC, repository: f.repoDir, passwordFile: f.keyFile, runDir: f.runDir });
  return { ...f, port };
}
