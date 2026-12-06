// The backup manifest: every file, folder and link of the backed-up sources,
// with each file's size, mode and sha256, taken when the backup is made. It
// goes INTO the snapshot (source "meta", meta/manifest.json), encrypted with
// everything else, so a restore can be checked byte for byte against what
// was there: the restore-proof and every real restore do.
//
// A file the hub changes while the backup runs (a journal line appended, a
// memory written) cannot be held against the snapshot: the manifest is taken
// twice, before and after, and a path that differs between the two is
// "unstable". Those paths are kept out of the snapshot's check; the hub keeps
// their sha256-of-path (never the path) in <stateDir>/snapshots/<id>.json.
//
// Paths are "<source>/<relative path>". The manifest holds the owner's file
// names, so it lives only inside the encrypted snapshot, never in plain text.

import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { BackupSource } from "@nova/contracts/ports/backup.port";

export interface ManifestEntry {
  path: string;
  type: "dir" | "file" | "link";
  /** Permission bits (mode & 0o777); not for links. */
  mode?: number;
  size?: number;
  sha256?: string;
  target?: string;
}

export interface Manifest {
  version: 1;
  createdAt: string;
  sources: string[];
  entries: ManifestEntry[];
}

/** Every entry of the sources, links not followed, excludes left out. A source folder that does not exist is skipped. */
export async function buildManifest(sources: readonly BackupSource[]): Promise<ManifestEntry[]> {
  const out: ManifestEntry[] = [];
  for (const s of sources) {
    const excluded = new Set((s.exclude ?? []).map((e) => e.replace(/\/+$/, "")));
    const walk = async (abs: string, rel: string): Promise<void> => {
      let st;
      try {
        st = await lstat(abs);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // removed meanwhile
        throw e;
      }
      const path = rel === "" ? s.name : `${s.name}/${rel}`;
      if (st.isSymbolicLink()) out.push({ path, type: "link", target: await readlink(abs) });
      else if (st.isDirectory()) {
        out.push({ path, type: "dir", mode: st.mode & 0o777 });
        for (const n of (await readdir(abs)).sort()) {
          const r = rel === "" ? n : `${rel}/${n}`;
          if (!excluded.has(r)) await walk(join(abs, n), r);
        }
      } else if (st.isFile()) {
        let data: Buffer;
        try {
          data = await readFile(abs);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
          throw e;
        }
        out.push({ path, type: "file", mode: st.mode & 0o777, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
      }
    };
    await walk(s.path, "");
  }
  return out;
}

const same = (a: ManifestEntry, b: ManifestEntry) =>
  a.type === b.type && a.mode === b.mode && a.size === b.size && a.sha256 === b.sha256 && a.target === b.target;

/** Paths that differ between two passes over the same sources (changed, added or removed while the backup ran). */
export function unstablePaths(before: readonly ManifestEntry[], after: readonly ManifestEntry[]): string[] {
  const a = new Map(before.map((e) => [e.path, e]));
  const b = new Map(after.map((e) => [e.path, e]));
  const out = new Set<string>();
  for (const [p, e] of a) {
    const f = b.get(p);
    if (!f || !same(e, f)) out.add(p);
  }
  for (const p of b.keys()) if (!a.has(p)) out.add(p);
  return [...out].sort();
}

/** sha256 of a path: what the hub keeps outside the snapshot, never the path itself. */
export const pathKey = (p: string) => createHash("sha256").update(p).digest("hex");

export interface TreeCheck {
  /** Regular files checked (folders and links are checked too, not counted here). */
  checked: number;
  mismatched: number;
  missing: number;
  skipped: number;
  /** Paths that failed (for the owner's restore report on the hub machine only; never logged or stored). */
  failedPaths: string[];
}

/** Checks a restored tree (laid out as <root>/<source>/...) against the manifest. Entries whose pathKey is in `skip` are not checked. */
export async function checkTree(root: string, entries: readonly ManifestEntry[], skip: ReadonlySet<string>): Promise<TreeCheck> {
  const r: TreeCheck = { checked: 0, mismatched: 0, missing: 0, skipped: 0, failedPaths: [] };
  for (const e of entries) {
    if (skip.has(pathKey(e.path))) {
      r.skipped++;
      continue;
    }
    if (e.type === "file") r.checked++;
    // The manifest comes from the snapshot: a path that would leave the restored tree is a mismatch, never looked at.
    if (typeof e.path !== "string" || e.path.split("/").some((p) => p === "" || p === "." || p === "..")) {
      r.mismatched++;
      continue;
    }
    const abs = join(root, ...e.path.split("/"));
    let st;
    try {
      st = await lstat(abs);
    } catch {
      r.missing++;
      r.failedPaths.push(e.path);
      continue;
    }
    let good: boolean;
    if (e.type === "link") good = st.isSymbolicLink() && (await readlink(abs)) === e.target;
    else if (e.type === "dir") good = st.isDirectory() && (st.mode & 0o777) === e.mode;
    else {
      good = st.isFile() && (st.mode & 0o777) === e.mode && st.size === e.size;
      if (good) good = createHash("sha256").update(await readFile(abs)).digest("hex") === e.sha256;
    }
    if (!good) {
      r.mismatched++;
      r.failedPaths.push(e.path);
    }
  }
  return r;
}
