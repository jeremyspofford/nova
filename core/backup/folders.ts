// What a restore leaves beside the data folders, and the check a staged
// snapshot passes before anything goes live.
//
//   <folder>.replaced-<time>      the folder a restore replaced (D4: kept, never thrown away).
//                                 Deleting a memory or a message does not reach it: health and
//                                 the status file say it is there and how old it is, and
//                                 npm run hub:restore -- --remove-replaced removes them.
//   .<folder>.restoring-<time>    a restored folder on its way in (next to its place, so the
//                                 last step is a rename on one file system). Only a crash
//                                 leaves one; removed by the next restore or hub start.
//
// A restored folder keeps the mode it was backed up with, so any of them can
// be read-only (0555), and what is in such a folder cannot be removed, nor the
// folder moved to another parent, by a user who is not root. Every tree Nova
// made is removed with removeTree, and a staged tree is worked on and put in
// place with its folders open (openFolders, placeTree), its modes set last.

import { chmod, copyFile, lstat, readdir, rename, rm } from "node:fs/promises";
import { chmodSync, constants, cpSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { BackupSource } from "@nova/contracts/ports/backup.port";

const STAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

/** The time a restore stamped into a folder name ("2026-12-06T20-29-05-529Z"), as ISO; undefined when it is not one. */
export function stampTime(stamp: string): string | undefined {
  const m = STAMP.exec(stamp);
  if (!m) return undefined;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

/** A time as a folder-name stamp. */
export const stampOf = (d: Date) => d.toISOString().replace(/[:.]/g, "-");

export interface ReplacedFolder {
  source: string;
  path: string;
  /** When the restore that replaced it ran. */
  since: string;
}

/** The replaced folders kept beside the sources' places, oldest first. */
export function findReplacedFolders(sources: readonly BackupSource[]): ReplacedFolder[] {
  const out: ReplacedFolder[] = [];
  for (const s of sources) {
    const prefix = `${basename(s.path)}.replaced-`;
    let names: string[];
    try {
      names = readdirSync(dirname(s.path));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.startsWith(prefix)) continue;
      const since = stampTime(n.slice(prefix.length));
      if (since) out.push({ source: s.name, path: join(dirname(s.path), n), since });
    }
  }
  return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(c) ? c.toLowerCase() : "error";
};

/** The machine's mount points now; undefined when they cannot be known (no /proc/self/mountinfo: not Linux). */
export type MountList = () => ReadonlySet<string> | undefined;

/** The mount points a Linux mountinfo file (/proc/self/mountinfo) lists. */
export function mountPointsIn(mountinfo: string): Set<string> {
  const out = new Set<string>();
  for (const line of mountinfo.split("\n")) {
    const at = line.split(" ")[4]; // a space, tab, newline or backslash in it is written as \ooo
    if (at) out.add(at.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}

export const systemMountPoints: MountList = () => {
  try {
    const found = mountPointsIn(readFileSync("/proc/self/mountinfo", "utf8"));
    return found.size > 0 ? found : undefined;
  } catch {
    return undefined;
  }
};

/** The mount points at or under `path`, whose own last name is not followed when it is a link (its parents are: the list holds real paths). */
export function mountsUnder(path: string, mounts: ReadonlySet<string>): string[] {
  let real = path;
  try {
    real = join(realpathSync(dirname(path)), basename(path));
  } catch {
    // no such parent: nothing is there, nor mounted there
  }
  return [...mounts].filter((m) => m === real || m.startsWith(`${real}/`)).sort();
}

const mountInTheWay = () => Object.assign(new Error("something is mounted in it"), { code: "mount-point" });

/** Calls `visit` for every folder of a tree that can be listed, links not followed; throws at one on another device. */
function walkFolders(root: string, visit: (dir: string, mode: number) => void = () => {}): void {
  const walk = (dir: string, mode: number, dev: number): void => {
    visit(dir, mode);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EACCES") return; // the removal itself says so, if it is still so then
      throw e;
    }
    for (const n of names) {
      const p = join(dir, n);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st?.isDirectory()) continue;
      if (st.dev !== dev) throw mountInTheWay();
      walk(p, st.mode, dev);
    }
  };
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (st?.isDirectory()) walk(root, st.mode, st.dev);
}

/**
 * Removes a tree Nova made (scratch, staging, a replaced folder), read-only
 * folders in it too: each is made writable first. Only folders of that tree
 * are changed or looked into: a link in it is removed, never followed, and
 * when anything is mounted at it or in it nothing is changed or removed (code
 * "mount-point"): what is mounted there is the owner's, not the tree's. A
 * mount is found in the machine's list (a bind mount of a folder on the same
 * disk looks like any folder otherwise) and by its device. Where the list
 * cannot be known, a tree that is, or may have been, a live data folder
 * (.replaced-, .restoring-) is not removed (code "mounts-unknown"); one that
 * only ever was in the state folder is (`novaOnly`: staging, proof-scratch,
 * meta). Answers why it could not be removed (a code), or undefined when it is
 * gone; never throws, so cleaning up never hides what happened before it.
 */
export function removeTree(path: string, o: { novaOnly?: boolean; mounts?: MountList } = {}): string | undefined {
  const checkMounts = () => {
    const mounts = (o.mounts ?? systemMountPoints)();
    if (mounts === undefined && !o.novaOnly) throw Object.assign(new Error("what is mounted cannot be known"), { code: "mounts-unknown" });
    if (mounts !== undefined && mountsUnder(path, mounts).length > 0) throw mountInTheWay();
  };
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    checkMounts();
    walkFolders(path);
    walkFolders(path, (dir, mode) => {
      if ((mode & 0o700) !== 0o700) chmodSync(dir, (mode & 0o777) | 0o700);
    });
    checkMounts(); // the last thing before it: opening a large tree takes a while
    rmSync(path, { recursive: true, force: true });
    return undefined;
  } catch (e) {
    return errorCode(e);
  }
}

/** The modes of every folder in a tree by its path relative to the root ("" is the root), parents first. */
export type FolderModes = ReadonlyMap<string, number>;

/** Makes every folder of a staged tree writable by its owner; answers the modes they had, for placeTree to set. */
export function openFolders(root: string): FolderModes {
  const modes = new Map<string, number>();
  const walk = (rel: string): void => {
    const dir = join(root, rel);
    const mode = lstatSync(dir).mode & 0o777;
    modes.set(rel, mode);
    if ((mode & 0o700) !== 0o700) chmodSync(dir, mode | 0o700);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(join(rel, e.name));
  };
  walk("");
  return modes;
}

/**
 * Moves a staged tree (its folders open: openFolders) to `to`, copying it when
 * that is on another file system, then gives every folder still in it the mode it
 * was backed up with, deepest first.
 */
export function placeTree(from: string, to: string, modes: FolderModes, move: typeof renameSync = renameSync): void {
  try {
    move(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
  }
  for (const [rel, mode] of [...modes].reverse()) {
    const dir = join(to, rel);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st?.isDirectory() && (st.mode & 0o777) !== mode) chmodSync(dir, mode);
  }
}

const namesOrNone = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const restoringCopies = (sources: readonly BackupSource[]) =>
  sources.flatMap((s) => namesOrNone(dirname(s.path)).filter((n) => n.startsWith(`.${basename(s.path)}.restoring-`)).map((n) => ({ source: s.name, path: join(dirname(s.path), n) })));
const stagingFolders = (stateDir: string) => namesOrNone(stateDir).filter((n) => /^restore-[0-9a-f]+$/.test(n)).map((n) => join(stateDir, n));

/** How many leftovers were removed, and how many could not be (findLeftovers says which). */
export interface Swept {
  removed: number;
  left: number;
}

function sweep(paths: readonly string[], o: { novaOnly?: boolean } = {}): Swept {
  const left = paths.filter((p) => removeTree(p, o) !== undefined).length;
  return { removed: paths.length - left, left };
}

/** Removes `.<folder>.restoring-*` folders a crash left beside the sources' places. */
export const removeRestoringLeftovers = (sources: readonly BackupSource[]): Swept => sweep(restoringCopies(sources).map((c) => c.path));

/** Removes `restore-*` staging folders a crash left in the state folder. */
export const removeStagingLeftovers = (stateDir: string): Swept => sweep(stagingFolders(stateDir), { novaOnly: true });

/** A plain-text copy of the data Nova made for a while and could not remove. */
export type Leftover = "proof-scratch" | "meta" | "restore-staging" | "restoring-copy";

/** What Nova made and should have removed, as it is on disk now (while no backup, proof or restore runs). */
export function findLeftovers(stateDir: string, sources: readonly BackupSource[]): Leftover[] {
  const names = namesOrNone(stateDir);
  return [
    ...(["proof-scratch", "meta"] as const).filter((n) => names.includes(n)),
    ...(stagingFolders(stateDir).length > 0 ? (["restore-staging"] as const) : []),
    ...(restoringCopies(sources).length > 0 ? (["restoring-copy"] as const) : []),
  ];
}

/** What findLeftovers found, in plain words, and what to do about it. No path. */
export function leftoverWords(found: readonly Leftover[]): string {
  const where: Record<Leftover, string> = {
    "proof-scratch": "proof-scratch in the backup state folder",
    meta: "meta in the backup state folder",
    "restore-staging": "restore-* in the backup state folder",
    "restoring-copy": ".<folder>.restoring-* beside a data folder",
  };
  return `a plain-text copy of your data that Nova made could not be removed (${found.map((f) => where[f]).join(", ")}); deleting a memory or a message does not reach it, so remove it by hand, once you have checked that nothing of yours is mounted inside it (findmnt)`;
}

/** Each source's place for a restore whose steps are not known: whether its folder is there, and the copies beside it. */
export function sourcePlaces(sources: readonly BackupSource[]): { source: string; path: string; there: boolean; copies: string[] }[] {
  const copies = [...findReplacedFolders(sources), ...restoringCopies(sources)];
  return sources.map((s) => ({ source: s.name, path: s.path, there: lstatSync(s.path, { throwIfNoEntry: false }) !== undefined, copies: copies.filter((c) => c.source === s.name).map((c) => c.path) }));
}

export type TreeProblem = "symbolic link" | "hard link" | "special file";

/**
 * A staged tree goes live only when it holds folders and plain files: a
 * symbolic link could carry a later write (a carrier's, a store's) out of
 * the data folder, a hard link shares its bytes with a file elsewhere, and a
 * device, fifo or socket is nothing Nova writes. Nothing is followed.
 */
export async function checkStagedTree(root: string): Promise<{ ok: true } | { ok: false; problem: TreeProblem; count: number }> {
  const found = new Map<TreeProblem, number>();
  const note = (p: TreeProblem) => found.set(p, (found.get(p) ?? 0) + 1);
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const n of names) {
      const p = join(dir, n);
      const st = await lstat(p);
      if (st.isSymbolicLink()) note("symbolic link");
      else if (st.isDirectory()) await walk(p);
      else if (!st.isFile()) note("special file");
      else if (st.nlink > 1) note("hard link");
    }
  };
  const top = await lstat(root).catch(() => undefined);
  if (top?.isSymbolicLink()) return { ok: false, problem: "symbolic link", count: 1 };
  if (top?.isDirectory()) await walk(root);
  for (const p of ["symbolic link", "hard link", "special file"] as const) {
    const count = found.get(p);
    if (count) return { ok: false, problem: p, count };
  }
  return { ok: true };
}

/**
 * Hard-linked files in a staged tree become separate copies (restic restores
 * a hard-linked pair as a hard-linked pair). Safe: each name gets its own
 * file with the same bytes and mode, so a later write to one never reaches
 * the other, nor a file outside the tree a hostile snapshot linked to (that
 * one is only read). Links and special files are left for checkStagedTree to
 * refuse. Answers how many files were copied.
 */
export async function materializeHardLinks(root: string): Promise<number> {
  let n = 0;
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return;
      throw e;
    }
    for (const name of names) {
      const p = join(dir, name);
      const st = await lstat(p);
      if (st.isDirectory()) await walk(p);
      else if (st.isFile() && st.nlink > 1) {
        const tmp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.copy`);
        const mode = (await lstat(dir)).mode & 0o777;
        try {
          if ((mode & 0o700) !== 0o700) await chmod(dir, mode | 0o700); // a read-only folder, for as long as it takes
          // COPYFILE_EXCL: never through something that appeared at tmp; the copy is a new inode.
          await copyFile(p, tmp, constants.COPYFILE_EXCL);
          await rename(tmp, p);
        } catch (e) {
          await rm(tmp, { force: true });
          throw e;
        } finally {
          if ((mode & 0o700) !== 0o700) await chmod(dir, mode);
        }
        n++;
      }
    }
  };
  const top = await lstat(root).catch(() => undefined);
  if (top?.isDirectory()) await walk(root);
  return n;
}

export type StagedTreeVerdict = { ok: true; materialized: number } | { ok: false; problem: TreeProblem | "unreadable"; count: number };

/**
 * What every staged tree goes through before it is trusted, the same for a
 * restore and the restore-proof: hard links become copies, then
 * checkStagedTree (no symbolic link, no special file, no hard link left).
 */
export async function prepareStagedTree(root: string): Promise<StagedTreeVerdict> {
  try {
    const materialized = await materializeHardLinks(root);
    const shape = await checkStagedTree(root);
    return shape.ok ? { ok: true, materialized } : shape;
  } catch {
    return { ok: false, problem: "unreadable", count: 1 };
  }
}

/** A problem's identifier for codes ("symbolic link" -> "symbolic-link"). */
export const problemCode = (p: TreeProblem | "unreadable") => p.replace(/ /g, "-");

/**
 * Why a restore cannot replace the folder at `path` (a source's, already
 * through resolveSourceRoot); undefined when it can. A restore renames the
 * live folder away and the restored one into its place: a mount point cannot
 * be renamed, and a link that points nowhere has no folder to stand for. A
 * mount inside the folder would move away with it, and what the owner mounted
 * there would be taken for part of the replaced copy.
 */
export function unrestorable(path: string, mounts: ReadonlySet<string> | undefined = systemMountPoints()): "dangling-link" | "mount-point" | "holds-mount" | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return undefined;
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return st.isSymbolicLink() ? "dangling-link" : undefined;
  }
  // Without a list of mounts (not Linux): another device than the folder it is in.
  const mounted = mounts ? mounts.has(real) : statSync(real).dev !== statSync(dirname(real)).dev;
  if (mounted) return "mount-point";
  if (mounts) return mountsUnder(real, mounts).length > 0 ? "holds-mount" : undefined;
  try {
    walkFolders(real);
    return undefined;
  } catch (e) {
    if (errorCode(e) === "mount-point") return "holds-mount";
    throw e;
  }
}

/**
 * A source whose folder is a symbolic link (the memory folder moved to
 * another disk and linked back) is backed up, and restored, as the folder it
 * points at: the real contents, never the link. A link that points nowhere
 * leaves the source as it is (missing: the backup fails). Only the folder itself is
 * resolved; links inside it stay links (a restore refuses them).
 */
export function resolveSourceRoot<T extends { path: string }>(s: T): T {
  try {
    if (!lstatSync(s.path).isSymbolicLink()) return s;
    return { ...s, path: realpathSync(s.path) };
  } catch {
    return s;
  }
}
