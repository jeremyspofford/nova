// How Nova's snapshots look inside restic, and the check that one is safe to
// restore.
//
// restic keeps each folder under its absolute path. Which of them is which
// source is in the snapshot's tags:
//   nova-backup                         made by Nova (others are left alone)
//   nova-src:<name>:<base64url(path)>   a source and its folder
//   nova-tag:<tag>                      a tag of the request

import type { BackupSnapshot, BackupSource } from "@nova/contracts/ports/backup.port";

export const MARK = "nova-backup";
export const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A restore must not go on: the snapshot is damaged or was made to do harm. */
export class UnsafeSnapshot extends Error {}

export interface ResticSnapshot {
  id: string;
  time: string;
  tags?: string[] | null;
  summary?: { total_files_processed?: number; total_bytes_processed?: number };
}

export function snapshotTags(sources: BackupSource[], tags: readonly string[]): string[] {
  return [MARK, ...sources.map((s) => `nova-src:${s.name}:${Buffer.from(s.path).toString("base64url")}`), ...tags.map((t) => `nova-tag:${t}`)];
}

/** An absolute path with nothing to resolve in it. */
const plain = (p: string): boolean => p.startsWith("/") && p.slice(1).split("/").every((s) => s !== "" && s !== "." && s !== "..") && !p.includes("\0");

export const within = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The source folders a snapshot holds, by name. */
export function sourcesOf(s: ResticSnapshot): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of s.tags ?? []) {
    const m = /^nova-src:([^:]*):([A-Za-z0-9_-]*)$/.exec(t);
    if (!m) continue;
    const path = Buffer.from(m[2]!, "base64url").toString("utf8");
    if (!IDENTIFIER.test(m[1]!) || !plain(path) || out.has(m[1]!)) throw new UnsafeSnapshot("a source that is not one");
    for (const p of out.values()) if (within(path, p) || within(p, path)) throw new UnsafeSnapshot("a source inside another");
    out.set(m[1]!, path);
  }
  return out;
}

/** Nova's snapshots out of restic's list, oldest first. */
export function novaSnapshots(list: ResticSnapshot[]): ResticSnapshot[] {
  const when = (s: ResticSnapshot) => Date.parse(s.time);
  const below = (s: ResticSnapshot) => (/\.(\d+)/.exec(s.time)?.[1] ?? "").padEnd(9, "0");
  return list.filter((s) => s.tags?.includes(MARK)).sort((a, b) => when(a) - when(b) || below(a).localeCompare(below(b)));
}

export function snapshotInfo(s: ResticSnapshot): BackupSnapshot {
  let sources: string[] = [];
  try {
    sources = [...sourcesOf(s).keys()];
  } catch {
    // listed all the same; a restore refuses it
  }
  const { total_files_processed: files, total_bytes_processed: bytes } = s.summary ?? {};
  return {
    id: s.id,
    time: new Date(s.time).toISOString(),
    sources,
    tags: (s.tags ?? []).filter((t) => t.startsWith("nova-tag:")).map((t) => t.slice(9)).filter((t) => IDENTIFIER.test(t)),
    ...(files !== undefined ? { files } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

export interface Entry {
  type: string;
  size: number;
}

/**
 * Takes a snapshot's entries as `restic ls` lists them, and refuses one a
 * restore could be led astray by: a name that is not a plain name ("..",
 * "a/b"), a name twice in a folder (a link and a folder: what is in the folder
 * would go through the link), anything inside what is not a folder, and anything
 * outside the sources. `entries`: those inside a source, by "<source>/<path>".
 */
export class SnapshotReader {
  readonly entries = new Map<string, Entry>();
  readonly #types = new Map<string, string>();
  readonly #sources: [string, string][];

  constructor(sources: Map<string, string>) {
    this.#sources = [...sources];
  }

  line(text: string): void {
    const n = JSON.parse(text) as { message_type?: string; name?: string; path?: string; type?: string; size?: number };
    if (n.message_type !== "node") return;
    const { name, path, type } = n;
    if (typeof name !== "string" || typeof path !== "string" || typeof type !== "string") throw new UnsafeSnapshot("an entry that is not one");
    if (name === "" || name === "." || name === ".." || name.includes("/") || !plain(path) || path.slice(path.lastIndexOf("/") + 1) !== name) throw new UnsafeSnapshot("a name that is not a name");
    const parent = path.slice(0, -name.length - 1);
    if (parent !== "" && this.#types.get(parent) !== "dir") throw new UnsafeSnapshot("an entry inside what is not a folder");
    // A name that is not UTF-8 is listed with U+FFFD, so two of those can look the same.
    if (this.#types.has(path)) throw new UnsafeSnapshot("a name twice");
    this.#types.set(path, type);
    for (const [source, folder] of this.#sources) {
      if (within(path, folder)) {
        if (path === folder && type !== "dir") throw new UnsafeSnapshot("a source that is not a folder");
        this.entries.set(source + path.slice(folder.length), { type, size: typeof n.size === "number" ? n.size : 0 });
        return;
      }
    }
    if (type !== "dir" || !this.#sources.some(([, folder]) => within(folder, path))) throw new UnsafeSnapshot("an entry outside the sources");
  }
}

/** A path as a restic pattern that matches it and nothing else. */
export const pattern = (path: string): string => path.replace(/[\\*?[\]]/g, "\\$&");
