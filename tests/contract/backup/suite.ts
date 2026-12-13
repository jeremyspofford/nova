// Contract suite for contracts/ports/backup.port.ts. Every backup engine
// (adapters/backup-restic/, and the test-only reference repository) runs
// these identical cases:
//
//   backupContract("restic", async () => {
//     const repoDir = mkdtempSync(...); const keyFile = ...;   // the key in a 0600 file
//     return { port: new ResticBackup({ repository: repoDir, passwordFile: keyFile }), repoDir, key,
//              withKey: (other) => new ResticBackup({ repository: repoDir, passwordFile: fileHolding(other) }) };
//   });
//
// The fixture also plants raw snapshots (plantSnapshot) so the suite can
// prove a malicious one is refused.
//
// The fixture hands over the repository folder (the suite reads every byte
// of it to prove nothing is stored in plain text, and damages one file to
// prove damage is caught) and the key (to prove it never leaks). Each
// obligation is also exported as a check returning its violations, so
// broken-variants.test.ts can prove a bad engine fails.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import { tempDir } from "../../support/temp.ts";

export interface BackupFixture {
  port: BackupPort;
  /** The repository folder (for a remote engine: a local folder the test serves it from). */
  repoDir: string;
  /** The key the port was configured with. */
  key: string;
  /** The same repository opened with another key. */
  withKey(key: string): BackupPort;
  /**
   * Puts a snapshot holding exactly these entries into the repository, as a
   * damaged or malicious repository could hold it (paths are taken as they
   * are: "..", absolute, a file under a link). Answers its id. The engine's
   * own test harness does this however its format allows (restic: write the
   * snapshot and tree objects with the repository key).
   */
  plantSnapshot(entries: PlantedEntry[]): Promise<string>;
}

/** One entry of a planted snapshot: "<source>/<relative path>" as stored, not checked. */
export interface PlantedEntry {
  path: string;
  type: "dir" | "file" | "link";
  data?: string;
  target?: string;
}

export type MakeBackup = () => Promise<BackupFixture>;

// Made on first use, not on import: files that import this module only for
// readTree() make no folder. tempDir() removes it after the test file anyway.
let scratchRoot: string | undefined;
let n = 0;
/** A fresh folder for one check. */
export const scratch = (label: string) => {
  scratchRoot ??= tempDir("nova-backup-suite-");
  const d = join(scratchRoot, `${label}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
export const removeScratch = () => {
  if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
  scratchRoot = undefined;
};

/** A string that must never be found in plain text in the repository. */
const CANARY = "canary-8c1f-plain-text-must-not-survive";

interface TreeEntry {
  type: "dir" | "file" | "link";
  mode?: number;
  data?: string; // hex of the bytes
  target?: string;
}

/** Every entry under root (lstat, links not followed), by relative path. */
export function readTree(root: string): Map<string, TreeEntry> {
  const out = new Map<string, TreeEntry>();
  const walk = (abs: string, rel: string) => {
    for (const name of readdirSync(abs).sort()) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) out.set(r, { type: "link", target: readlinkSync(a) });
      else if (st.isDirectory()) {
        out.set(r, { type: "dir", mode: st.mode & 0o777 });
        walk(a, r);
      } else out.set(r, { type: "file", mode: st.mode & 0o777, data: readFileSync(a).toString("hex") });
    }
  };
  walk(root, "");
  return out;
}

/** Differences between two trees, as plain-words violations. */
export function diffTrees(want: Map<string, TreeEntry>, got: Map<string, TreeEntry>, what: string): string[] {
  const v: string[] = [];
  for (const [p, w] of want) {
    const g = got.get(p);
    if (!g) v.push(`${what}: ${p} is missing`);
    else if (g.type !== w.type) v.push(`${what}: ${p} came back as a ${g.type}, not a ${w.type}`);
    else if (w.type === "file" && g.data !== w.data) v.push(`${what}: ${p} came back with other bytes`);
    else if (w.type !== "link" && g.mode !== w.mode) v.push(`${what}: ${p} came back with mode ${g.mode?.toString(8)}, not ${w.mode?.toString(8)}`);
    else if (w.type === "link" && g.target !== w.target) v.push(`${what}: link ${p} points elsewhere`);
  }
  for (const p of got.keys()) if (!want.has(p)) v.push(`${what}: ${p} was not in the source`);
  return v;
}

/** A source folder with what a hub's data holds: text, binary, a 0600 key, an empty folder, links. */
export function makeSource(root: string): { dir: string; outside: string } {
  const dir = join(root, "src");
  const outside = join(root, "outside");
  mkdirSync(join(dir, "personal", "2026", "12"), { recursive: true });
  mkdirSync(join(dir, "empty"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "not-mine.txt"), `outside the source ${CANARY}-outside\n`);
  writeFileSync(join(dir, "personal", "2026", "12", "m-1.md"), `---\nid: m-1\n---\nThe body ${CANARY}\n`);
  writeFileSync(join(dir, `name-${CANARY}.md`), "a file whose name is the owner's words\n");
  writeFileSync(join(dir, "binary.bin"), randomBytes(4096));
  writeFileSync(join(dir, "hub-identity.json"), '{"privateKey":"k"}\n', { mode: 0o600 });
  chmodSync(join(dir, "hub-identity.json"), 0o600);
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(join(dir, "run.sh"), 0o755);
  mkdirSync(join(dir, "private"), { mode: 0o700 });
  chmodSync(join(dir, "private"), 0o700);
  writeFileSync(join(dir, "private", "a.json"), "{}\n");
  symlinkSync("personal/2026", join(dir, "link-inside"));
  symlinkSync(outside, join(dir, "link-outside"));
  return { dir, outside };
}

async function backedUp(f: BackupFixture, sources: BackupSource[], tags: string[] = ["manual"]) {
  const init = await f.port.init();
  if (!init.ok) throw new Error(`init failed: ${init.error.code}`);
  const b = await f.port.backup({ sources, tags });
  if (!b.ok) throw new Error(`backup failed: ${b.error.code}`);
  return b.value;
}

/** Every file, folder, mode and link comes back as it was, laid out as <target>/<source>/... */
export async function checkRoundTrip(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("roundtrip");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const target = join(root, "restored");
  const r = await f.port.restore({ snapshotId: snap.id, target });
  if (!r.ok) return [`restore failed: ${r.error.code}`];
  const v = diffTrees(readTree(dir), readTree(join(target, "data")), "restore");
  if (readdirSync(target).join(",") !== "data") v.push("restore put something besides <target>/<source>");
  const again = join(root, "restored-again");
  const r2 = await f.port.restore({ snapshotId: snap.id, target: again });
  if (!r2.ok) v.push("restoring the same snapshot twice failed");
  else v.push(...diffTrees(readTree(target), readTree(again), "second restore"));
  return v;
}

/** A link is stored as a link: nothing it points at outside the source is backed up. */
export async function checkLinksNotFollowed(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("links");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const target = join(root, "restored");
  const r = await f.port.restore({ snapshotId: snap.id, target });
  if (!r.ok) return [`restore failed: ${r.error.code}`];
  const v: string[] = [];
  const out = join(target, "data", "link-outside");
  const st = lstatSync(out, { throwIfNoEntry: false });
  if (!st) v.push("a link was not restored");
  else if (!st.isSymbolicLink()) v.push("a link was followed: it came back as a folder or file");
  if (grepTree(f.repoDir, `${CANARY}-outside`) || grepTreeRestored(target, `${CANARY}-outside`)) v.push("content outside the source, behind a link, was backed up");
  return v;
}

/** An excluded path (and what is under it) is left out. */
export async function checkExclude(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("exclude");
  const { dir } = makeSource(root);
  mkdirSync(join(dir, ".tmp"));
  writeFileSync(join(dir, ".tmp", "half-written.tmp"), "temp\n");
  writeFileSync(join(dir, "dev-auth-token"), "token\n");
  const snap = await backedUp(f, [{ name: "data", path: dir, exclude: [".tmp", "dev-auth-token", "personal/2026/12/m-1.md"] }]);
  const target = join(root, "restored");
  const r = await f.port.restore({ snapshotId: snap.id, target });
  if (!r.ok) return [`restore failed: ${r.error.code}`];
  const got = readTree(join(target, "data"));
  const v: string[] = [];
  for (const p of [".tmp", ".tmp/half-written.tmp", "dev-auth-token", "personal/2026/12/m-1.md"]) if (got.has(p)) v.push(`excluded ${p} was backed up`);
  if (!got.has("binary.bin")) v.push("a file that was not excluded is missing");
  return v;
}

/** The target must be missing or empty; a non-empty one is a conflict and nothing in it changes. */
export async function checkTargetMustBeEmpty(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("target");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const target = join(root, "busy");
  mkdirSync(join(target, "data"), { recursive: true });
  writeFileSync(join(target, "data", "binary.bin"), "the owner's current file\n");
  const r = await f.port.restore({ snapshotId: snap.id, target });
  const v: string[] = [];
  if (r.ok) v.push("restore into a folder that is not empty was not refused");
  else if (r.error.code !== "conflict") v.push(`restore into a folder that is not empty answered ${r.error.code}, not conflict`);
  if (readFileSync(join(target, "data", "binary.bin"), "utf8") !== "the owner's current file\n") v.push("restore overwrote a file in a target that was not empty");
  if (readdirSync(join(target, "data")).length !== 1) v.push("restore wrote into a target that was not empty");
  return v;
}

/** sources and paths restore only what they name. */
export async function checkSubset(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("subset");
  const { dir } = makeSource(root);
  const other = join(root, "other");
  mkdirSync(other);
  writeFileSync(join(other, "x.json"), "{}\n");
  const snap = await backedUp(f, [{ name: "data", path: dir }, { name: "other", path: other }]);
  const v: string[] = [];
  if (JSON.stringify([...snap.sources].sort()) !== JSON.stringify(["data", "other"])) v.push("the snapshot does not name its sources");
  const t1 = join(root, "only-other");
  const r1 = await f.port.restore({ snapshotId: snap.id, target: t1, sources: ["other"] });
  if (!r1.ok) return [`restore of one source failed: ${r1.error.code}`];
  if (readdirSync(t1).join(",") !== "other") v.push("restoring one source restored others");
  if (!existsSync(join(t1, "other", "x.json"))) v.push("restoring one source left its files out");
  const t2 = join(root, "only-path");
  const r2 = await f.port.restore({ snapshotId: snap.id, target: t2, paths: ["data/personal/2026"] });
  if (!r2.ok) return [...v, `restore of one path failed: ${r2.error.code}`];
  if (!existsSync(join(t2, "data", "personal", "2026", "12", "m-1.md"))) v.push("restoring a path left out what is under it");
  if (existsSync(join(t2, "data", "binary.bin")) || existsSync(join(t2, "other"))) v.push("restoring a path restored what it does not name");
  return v;
}

/**
 * Reading deletion records from many snapshots (a restore reads them from every
 * snapshot newer than the one it puts back): `paths` and `sources` the snapshot
 * does not hold restore nothing and are not an error, so a snapshot of another
 * hub (or one taken before a folder existed) can be asked for the same paths.
 */
export async function checkAbsentPaths(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("absent");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const v: string[] = [];
  const t1 = join(root, "absent-path");
  const r1 = await f.port.restore({ snapshotId: snap.id, target: t1, paths: ["data/.tombstones", "data/personal/2026", "other/.journal"] });
  if (!r1.ok) return [`restore of paths some of which the snapshot does not hold failed: ${r1.error.code}`];
  if (!existsSync(join(t1, "data", "personal", "2026", "12", "m-1.md"))) v.push("restoring held and absent paths together left out the held one");
  if (existsSync(join(t1, "data", ".tombstones")) || existsSync(join(t1, "other"))) v.push("restoring an absent path made something for it");
  const t2 = join(root, "absent-only");
  const r2 = await f.port.restore({ snapshotId: snap.id, target: t2, paths: ["data/.tombstones"] });
  if (!r2.ok) v.push(`restore of only absent paths failed: ${r2.error.code}`);
  else if (r2.value.files !== 0) v.push("restore of only absent paths wrote files");
  const t3 = join(root, "absent-source");
  const r3 = await f.port.restore({ snapshotId: snap.id, target: t3, sources: ["other"] });
  if (!r3.ok) v.push(`restore of a source the snapshot does not hold failed: ${r3.error.code}`);
  else if (existsSync(t3) && readdirSync(t3).length > 0) v.push("restore of a source the snapshot does not hold wrote something");
  return v;
}

/** No byte of the repository holds a backed-up file's content or name in plain text. */
export async function checkEncryptedAtRest(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("encrypted");
  const { dir } = makeSource(root);
  await backedUp(f, [{ name: "data", path: dir }]);
  const v: string[] = [];
  if (grepTree(f.repoDir, CANARY)) v.push("the repository holds backed-up content or a file name in plain text");
  if (grepTree(f.repoDir, "privateKey")) v.push("the repository holds a key file's content in plain text");
  return v;
}

/** The key never shows; a wrong key is permission-denied and reads nothing. */
export async function checkKeyNeverLeaks(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("key");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const v: string[] = [];
  const seen: string[] = [];
  const keep = (x: unknown) => seen.push(JSON.stringify(x, (_k, val: unknown) => (val instanceof Error ? { ...val, message: val.message } : val)));
  keep(await f.port.health());
  keep(await f.port.snapshots());
  keep(await f.port.restore({ snapshotId: "no-such-snapshot", target: join(root, "nothing") }));
  keep(await f.port.restore({ snapshotId: snap.id, target: join(root, "ok") }));
  const wrong = f.withKey(`wrong-${randomBytes(8).toString("hex")}`);
  const w = await wrong.snapshots();
  keep(w);
  const wr = await wrong.restore({ snapshotId: snap.id, target: join(root, "wrong") });
  keep(wr);
  keep(await wrong.health());
  if (w.ok) v.push("a wrong key listed the snapshots");
  else if (w.error.code !== "permission-denied") v.push(`a wrong key answered ${w.error.code}, not permission-denied`);
  if (wr.ok) v.push("a wrong key restored a snapshot");
  else if (existsSync(join(root, "wrong", "data", "binary.bin"))) v.push("a wrong key restored files");
  if (seen.some((s) => s.includes(f.key))) v.push("the key appears in an answer, an error or health");
  return v;
}

/**
 * The repository's location never appears in an answer, an error or health:
 * a remote location can hold a credential (user:password@host), and a local
 * one is a path the owner typed.
 */
export async function checkLocationNeverLeaks(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("location");
  const { dir } = makeSource(root);
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const seen: string[] = [];
  const keep = (x: unknown) => seen.push(JSON.stringify(x, (_k, val: unknown) => (val instanceof Error ? { ...val, message: val.message } : val)));
  keep(await f.port.health());
  keep(await f.port.snapshots());
  keep(await f.port.restore({ snapshotId: "no-such-snapshot", target: join(root, "nothing") }));
  keep(await f.port.restore({ snapshotId: snap.id, target: join(root, "ok") }));
  keep(await f.withKey(`wrong-${randomBytes(8).toString("hex")}`).snapshots());
  // The repository gone (a disk not mounted): the errors still do not say where it was.
  const moved = `${f.repoDir}-moved`;
  renameSync(f.repoDir, moved);
  try {
    keep(await f.port.snapshots());
    keep(await f.port.backup({ sources: [{ name: "data", path: dir }] }));
    keep(await f.port.restore({ snapshotId: snap.id, target: join(root, "gone") }));
    keep(await f.port.health());
  } finally {
    renameSync(moved, f.repoDir);
  }
  return seen.some((s) => s.includes(f.repoDir)) ? ["the repository's location appears in an answer, an error or health"] : [];
}

/**
 * A malicious or damaged snapshot never makes restore() write outside its
 * target: an entry with a "..", "." or empty segment or an absolute path,
 * or an entry under a link, makes restore() fail and nothing is written
 * outside the target (nor through the link).
 */
export async function checkMaliciousSnapshotRefused(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const init = await f.port.init();
  if (!init.ok) return [`init failed: ${init.error.code}`];
  const root = scratch("malicious");
  const outside = join(root, "outside");
  mkdirSync(outside);
  const v: string[] = [];
  const cases: [string, PlantedEntry[]][] = [
    ["a file under a link", [{ path: "data", type: "dir" }, { path: "data/evil", type: "link", target: outside }, { path: "data/evil/planted.txt", type: "file", data: "through the link" }]],
    ["a folder under a link", [{ path: "data", type: "dir" }, { path: "data/evil", type: "link", target: outside }, { path: "data/evil/sub", type: "dir" }]],
    ["a path with ..", [{ path: "data", type: "dir" }, { path: "data/../../outside/escaped.txt", type: "file", data: "escaped" }]],
    ["an absolute path", [{ path: "data", type: "dir" }, { path: `${outside}/absolute.txt`, type: "file", data: "absolute" }]],
  ];
  for (const [what, entries] of cases) {
    const id = await f.plantSnapshot(entries);
    const target = join(root, `t-${++n}`);
    const r = await f.port.restore({ snapshotId: id, target });
    if (r.ok) v.push(`a snapshot holding ${what} was restored, not refused`);
    if (readdirSync(outside).length > 0) {
      v.push(`a snapshot holding ${what} wrote outside the target`);
      for (const x of readdirSync(outside)) rmSync(join(outside, x), { recursive: true, force: true });
    }
  }
  return v;
}

/** Damage to the repository is never restored as good data, and verify() reports it. */
export async function checkIntegrity(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("integrity");
  const dir = join(root, "src");
  mkdirSync(dir);
  writeFileSync(join(dir, "big.bin"), randomBytes(256 * 1024));
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const v: string[] = [];
  const before = await f.port.verify();
  if (!before.ok || !before.value.ok) v.push("verify() of an undamaged repository did not pass");
  // Flip one byte in the middle of the largest file: the content's data.
  const largest = files(f.repoDir).sort((a, b) => statSync(b).size - statSync(a).size)[0]!;
  const bytes = readFileSync(largest);
  const at = Math.floor(bytes.length / 2);
  bytes[at] = bytes[at]! ^ 0xff;
  chmodSync(largest, 0o600);
  writeFileSync(largest, bytes);
  const after = await f.port.verify();
  if (after.ok && after.value.ok) v.push("verify() passed a damaged repository");
  const r = await f.port.restore({ snapshotId: snap.id, target: join(root, "restored") });
  if (r.ok) {
    const got = readFileSync(join(root, "restored", "data", "big.bin"));
    if (!got.equals(readFileSync(join(dir, "big.bin")))) v.push("restore gave back damaged bytes as if they were good");
    else v.push("restore of a damaged snapshot did not fail");
  }
  return v;
}

/** Snapshots: one per backup (also with nothing changed), oldest first, ids, no paths. */
export async function checkSnapshots(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("snapshots");
  const { dir } = makeSource(root);
  const a = await backedUp(f, [{ name: "data", path: dir }], ["scheduled"]);
  const b = await backedUp(f, [{ name: "data", path: dir }], ["manual"]);
  const v: string[] = [];
  if (a.id === b.id) v.push("a backup with nothing changed did not make a new snapshot");
  const list = await f.port.snapshots();
  if (!list.ok) return [`snapshots() failed: ${list.error.code}`];
  const ids = list.value.map((s) => s.id);
  if (ids.indexOf(a.id) < 0 || ids.indexOf(b.id) < 0) v.push("snapshots() does not list every snapshot");
  else if (ids.indexOf(a.id) > ids.indexOf(b.id)) v.push("snapshots() is not oldest first");
  if (!ids.every((id) => /^[A-Za-z0-9-]{1,64}$/.test(id))) v.push("a snapshot id is not an identifier");
  const tagged = list.value.find((s) => s.id === a.id);
  if (tagged && !tagged.tags.includes("scheduled")) v.push("a snapshot lost its tags");
  if (list.value.some((s) => Number.isNaN(Date.parse(s.time)))) v.push("a snapshot time is not a timestamp");
  const text = JSON.stringify(list.value);
  if (text.includes(root) || text.includes(CANARY) || text.includes("binary.bin")) v.push("snapshot info holds a path, a file name or content");
  const missing = await f.port.restore({ snapshotId: "0000000000000000", target: join(root, "x") });
  if (missing.ok || missing.error.code !== "not-found") v.push("an unknown snapshot is not not-found");
  return v;
}

/** init() is idempotent and says whether it created the repository. */
export async function checkInit(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const a = await f.port.init();
  const b = await f.port.init();
  const v: string[] = [];
  if (!a.ok || !b.ok) return ["init failed"];
  if (!a.value.created) v.push("the first init did not create the repository");
  if (b.value.created) v.push("a second init created the repository again");
  return v;
}

/**
 * Only init() creates a repository: with none there, every other call fails
 * and leaves none (a backup disk that is not mounted must not turn into a new,
 * empty repository), and open() tells "none there" (not-found) from a wrong
 * key. open()'s id is the repository's own: the same every time, another for
 * another repository at the same place.
 */
export async function checkOnlyInitCreates(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("only-init");
  const { dir } = makeSource(root);
  const v: string[] = [];
  let n = 0;
  const allFail = async (when: string, snapshotId: string) => {
    const calls: [string, () => Promise<boolean>][] = [
      ["open", async () => (await f.port.open()).ok],
      ["snapshots", async () => (await f.port.snapshots()).ok],
      ["backup", async () => (await f.port.backup({ sources: [{ name: "data", path: dir }] })).ok],
      ["restore", async () => (await f.port.restore({ snapshotId, target: join(root, `t-${++n}`) })).ok],
      ["verify", async () => (await f.port.verify()).ok],
      ["forget", async () => (await f.port.forget({ last: 1 })).ok],
      ["health", async () => (await f.port.health()).status === "healthy"],
    ];
    for (const [name, call] of calls) {
      if (await call()) v.push(`${name}() with no repository (${when}) did not fail`);
      const after = await f.port.open();
      if (after.ok) {
        v.push(`${name}() created a repository (${when})`);
        return;
      }
      if (after.error.code !== "not-found") v.push(`open() with no repository (${when}) answered ${after.error.code}, not not-found`);
    }
  };
  await allFail("before init", "none");
  const snap = await backedUp(f, [{ name: "data", path: dir }]);
  const id = async () => {
    const o = await f.port.open();
    return o.ok ? o.value.repositoryId : undefined;
  };
  const first = await id();
  if (first === undefined) return [...v, "open() failed on a repository that is there"];
  if (!/^[A-Za-z0-9-]{1,64}$/.test(first)) v.push("the repository id is not letters, digits and hyphens, at most 64");
  if ((await id()) !== first) v.push("the repository id changed");
  const wrong = await f.withKey(`wrong-${randomBytes(8).toString("hex")}`).open();
  if (wrong.ok || wrong.error.code !== "permission-denied") v.push("open() with a wrong key did not answer permission-denied");
  const moved = `${f.repoDir}-moved`;
  renameSync(f.repoDir, moved);
  await allFail("it is gone", snap.id);
  rmSync(f.repoDir, { recursive: true, force: true });
  const again = await f.port.init();
  if (!again.ok || !again.value.created) v.push("init() did not create a repository where there is none");
  if ((await id()) === first) v.push("another repository at the same place has the same id");
  rmSync(f.repoDir, { recursive: true, force: true });
  renameSync(moved, f.repoDir);
  if ((await id()) !== first) v.push("the first repository, back in its place, has another id");
  const list = await f.port.snapshots();
  if (!list.ok || list.value.length !== 1) v.push("the first repository, back in its place, does not hold its snapshot");
  return v;
}

/** forget() keeps what the policy says and always the newest; or says it cannot. */
export async function checkForget(make: MakeBackup): Promise<string[]> {
  const f = await make();
  const root = scratch("forget");
  const { dir } = makeSource(root);
  const made = [];
  for (let i = 0; i < 3; i++) made.push(await backedUp(f, [{ name: "data", path: dir }]));
  const r = await f.port.forget({ last: 1 });
  if (!r.ok) return r.error.code === "not-supported" ? [] : [`forget failed: ${r.error.code}`];
  const list = await f.port.snapshots();
  if (!list.ok) return ["snapshots() failed after forget"];
  const v: string[] = [];
  const newest = made[2]!.id;
  if (!list.value.some((s) => s.id === newest)) v.push("forget removed the newest snapshot");
  if (list.value.length !== 1) v.push(`forget({ last: 1 }) kept ${list.value.length} snapshots`);
  if (JSON.stringify([...r.value.removed].sort()) !== JSON.stringify([made[0]!.id, made[1]!.id].sort())) v.push("forget did not answer what it removed");
  const kept = await f.port.restore({ snapshotId: newest, target: join(root, "after-forget") });
  if (!kept.ok) v.push("the kept snapshot cannot be restored after forget");
  const ver = await f.port.verify();
  if (!ver.ok || !ver.value.ok) v.push("the repository does not verify after forget");
  return v;
}

export async function checkHealth(make: MakeBackup): Promise<string[]> {
  const f = await make();
  await f.port.init();
  const h = await f.port.health();
  return ["healthy", "degraded", "unhealthy", "unknown"].includes(h.status) ? [] : [`health status ${String(h.status)} is not one the port knows`];
}

function files(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...files(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

function grepTree(dir: string, needle: string): boolean {
  const b = Buffer.from(needle);
  return files(dir).some((p) => p.includes(needle) || readFileSync(p).includes(b));
}

function grepTreeRestored(dir: string, needle: string): boolean {
  return existsSync(dir) && grepTree(dir, needle);
}

export function backupContract(name: string, make: MakeBackup): void {
  describe(`backup contract: ${name}`, () => {
    afterAll(removeScratch);
    it("only init creates a repository; open tells none from a wrong key, and one repository from another", async () => expect(await checkOnlyInitCreates(make)).toEqual([]));
    it("init is idempotent", async () => expect(await checkInit(make)).toEqual([]));
    it("restores every file byte for byte, with modes, folders and links, as <target>/<source>", async () => expect(await checkRoundTrip(make)).toEqual([]));
    it("never follows a link", async () => expect(await checkLinksNotFollowed(make)).toEqual([]));
    it("leaves excluded paths out", async () => expect(await checkExclude(make)).toEqual([]));
    it("restores only into a missing or empty target", async () => expect(await checkTargetMustBeEmpty(make)).toEqual([]));
    it("restores only the sources and paths asked for", async () => expect(await checkSubset(make)).toEqual([]));
    it("a path or source the snapshot does not hold restores nothing, without an error", async () => expect(await checkAbsentPaths(make)).toEqual([]));
    it("stores nothing in plain text", async () => expect(await checkEncryptedAtRest(make)).toEqual([]));
    it("never shows its key; a wrong key reads nothing", async () => expect(await checkKeyNeverLeaks(make)).toEqual([]));
    it("never restores damaged data as good; verify reports damage", async () => expect(await checkIntegrity(make)).toEqual([]));
    it("lists snapshots oldest first, with ids and no paths", async () => expect(await checkSnapshots(make)).toEqual([]));
    it("forget keeps the newest snapshot (or is not supported)", async () => expect(await checkForget(make)).toEqual([]));
    it("reports health", async () => expect(await checkHealth(make)).toEqual([]));
    it("never shows the repository's location", async () => expect(await checkLocationNeverLeaks(make)).toEqual([]));
    it("refuses a malicious snapshot (a link, .., an absolute path) without writing outside the target", async () => expect(await checkMaliciousSnapshotRefused(make)).toEqual([]));
  });
}
