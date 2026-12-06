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
// names, so it is kept only inside the encrypted snapshot: the backup writes
// it to <stateDir>/meta/ (0700) for the engine to read and removes that
// folder as soon as the snapshot is taken (or failed). What stays in the
// state folder is sha256 of paths, never a path.
//
// A regular file with more than one name (a hard link, nlink > 1) is flagged
// (`links`): restic restores such a pair as a pair, and a restore and the
// restore-proof turn each name into its own copy before checking it
// (folders.ts prepareStagedTree).
//
// Checking a restored tree: a file known to have changed while the backup
// ran (unstable), or any file when that list is unknown (the newest snapshot
// on a new machine), is checked by schema when the caller has a rule for it
// (SchemaCheck: devices.json, journals, run records: files the hub rewrites
// in place), instead of by checksum; every other file by checksum.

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
  /** A regular file's link count when it has more than one name (a hard link). */
  links?: number;
}

export interface Manifest {
  version: 1;
  createdAt: string;
  sources: string[];
  entries: ManifestEntry[];
}

/** Every entry of the sources, links not followed, excludes left out. What is removed meanwhile is skipped (a source folder that was not there to begin with fails the backup: service.ts). */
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
        out.push({ path, type: "file", mode: st.mode & 0o777, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), ...(st.nlink > 1 ? { links: st.nlink } : {}) });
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

/**
 * Whether a file's bytes are valid for what it is (its schema), by its
 * manifest path: true or false, or undefined when there is no rule for that
 * path (it is then checked by checksum, or skipped when known unstable).
 */
export type SchemaCheck = (path: string, bytes: Buffer) => boolean | undefined;

export interface TreeCheck {
  /** Regular files checked (folders and links are checked too, not counted here). */
  checked: number;
  mismatched: number;
  missing: number;
  /** Unstable files with no schema rule: not checked. */
  skipped: number;
  /** Files checked by schema instead of checksum (unstable ones, or volatile ones when the unstable list is unknown). */
  schemaChecked: number;
  /** Paths that failed (for the owner's restore report on the hub machine only; never logged or stored). */
  failedPaths: string[];
}

/**
 * Checks a restored tree (laid out as <root>/<source>/...) against the
 * manifest. `unstable`: pathKeys of the files that changed while the backup
 * ran; undefined when that is not known. A file in it is checked by schema
 * when `schema` has a rule (else skipped); a file whose checksum differs is
 * accepted by schema only when `unstable` is unknown (it may have changed
 * while the backup ran); when `unstable` is known, a difference is damage.
 */
export async function checkTree(root: string, entries: readonly ManifestEntry[], unstable: ReadonlySet<string> | undefined, schema?: SchemaCheck): Promise<TreeCheck> {
  const r: TreeCheck = { checked: 0, mismatched: 0, missing: 0, skipped: 0, schemaChecked: 0, failedPaths: [] };
  const fail = (e: ManifestEntry) => {
    r.mismatched++;
    r.failedPaths.push(e.path);
  };
  for (const e of entries) {
    // The manifest comes from the snapshot: a path that would leave the restored tree is a mismatch, never looked at.
    if (typeof e.path !== "string" || e.path.split("/").some((p) => p === "" || p === "." || p === "..")) {
      if (e.type === "file") r.checked++;
      r.mismatched++;
      continue;
    }
    const known = unstable?.has(pathKey(e.path)) === true;
    if (known && e.type !== "file") {
      r.skipped++;
      continue;
    }
    if (e.type === "file") r.checked++;
    const abs = join(root, ...e.path.split("/"));
    let st;
    try {
      st = await lstat(abs);
    } catch {
      if (known) {
        // Removed while the backup ran: nothing to hold against it.
        r.checked--;
        r.skipped++;
        continue;
      }
      r.missing++;
      r.failedPaths.push(e.path);
      continue;
    }
    if (e.type === "link") {
      if (!(st.isSymbolicLink() && (await readlink(abs)) === e.target)) fail(e);
      continue;
    }
    if (e.type === "dir") {
      if (!(st.isDirectory() && (st.mode & 0o777) === e.mode)) fail(e);
      continue;
    }
    if (!st.isFile()) {
      fail(e);
      continue;
    }
    const bytes = await readFile(abs);
    const bySchema = () => {
      const v = schema?.(e.path, bytes);
      if (v === true) r.schemaChecked++;
      return v;
    };
    if (known) {
      const v = bySchema();
      if (v === false) fail(e);
      else if (v === undefined) {
        r.checked--;
        r.skipped++;
      }
      continue;
    }
    const exact = (st.mode & 0o777) === e.mode && st.size === e.size && createHash("sha256").update(bytes).digest("hex") === e.sha256;
    if (exact) continue;
    if (unstable === undefined && (st.mode & 0o777) === e.mode && bySchema() === true) continue;
    fail(e);
  }
  return r;
}
