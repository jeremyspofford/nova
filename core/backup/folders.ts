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

import { copyFile, lstat, readdir, rename, rm } from "node:fs/promises";
import { constants, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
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

/** Removes `.<folder>.restoring-*` folders a crash left beside the sources' places. Answers how many. */
export function removeRestoringLeftovers(sources: readonly BackupSource[]): number {
  let n = 0;
  for (const s of sources) {
    const prefix = `.${basename(s.path)}.restoring-`;
    let names: string[];
    try {
      names = readdirSync(dirname(s.path));
    } catch {
      continue;
    }
    for (const x of names) {
      if (!x.startsWith(prefix)) continue;
      rmSync(join(dirname(s.path), x), { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

/** Removes `restore-*` staging folders a crash left in the state folder. Answers how many. */
export function removeStagingLeftovers(stateDir: string): number {
  let n = 0;
  let names: string[];
  try {
    names = readdirSync(stateDir);
  } catch {
    return 0;
  }
  for (const x of names) {
    if (!/^restore-[0-9a-f]+$/.test(x)) continue;
    rmSync(join(stateDir, x), { recursive: true, force: true });
    n++;
  }
  return n;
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
        try {
          // COPYFILE_EXCL: never through something that appeared at tmp; the copy is a new inode.
          await copyFile(p, tmp, constants.COPYFILE_EXCL);
          await rename(tmp, p);
        } catch (e) {
          await rm(tmp, { force: true });
          throw e;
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

/** The mount points a Linux mountinfo file (/proc/self/mountinfo) lists. */
export function mountPointsIn(mountinfo: string): Set<string> {
  const out = new Set<string>();
  for (const line of mountinfo.split("\n")) {
    const at = line.split(" ")[4]; // a space, tab, newline or backslash in it is written as \ooo
    if (at) out.add(at.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}

function systemMountPoints(): Set<string> | undefined {
  try {
    return mountPointsIn(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Why a restore cannot replace the folder at `path` (a source's, already
 * through resolveSourceRoot); undefined when it can. A restore renames the
 * live folder away and the restored one into its place: a mount point cannot
 * be renamed, and a link that points nowhere has no folder to stand for.
 */
export function unrestorable(path: string, mounts: ReadonlySet<string> | undefined = systemMountPoints()): "dangling-link" | "mount-point" | undefined {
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
  return mounted ? "mount-point" : undefined;
}

/**
 * A source whose folder is a symbolic link (the memory folder moved to
 * another disk and linked back) is backed up, and restored, as the folder it
 * points at: the real contents, never the link. A link that points nowhere
 * leaves the source as it is (missing: skipped). Only the folder itself is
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
