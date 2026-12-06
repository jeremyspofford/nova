// Deletion wins over an older backup (ADR 0001; memory.port: "a file for a
// deleted record that comes back, e.g. restored from an old backup, stays
// hidden ... never resurrected"), and the content goes with it.
//
// When a restore brings back a snapshot older than what Nova knows now, the
// memories deleted since are in that snapshot with no tombstone. Before the
// restored tree goes live, from newer knowledge (the memory folder being
// replaced, if it is still there, and the newest snapshot's .tombstones/,
// .deleting/ and .journal/):
//
// 1. Every tombstone is carried into the restored tree where it has none, or
//    where it has only a weaker one: an owner's or agent's deletion replaces
//    a removed-on-disk or unfinished ("deleting") tombstone, never the other
//    way round.
// 2. A carried deletion the owner or an agent asked for is real deletion: it
//    goes in as "deleting" (target "store" pending), with every path the
//    restored tree knew for the record (.links/<key>.json, and the paths an
//    unfinished deletion kept in .deleting/), and the memory store itself is
//    opened on the restored tree: it finishes those deletions with exactly
//    the rules it uses for any delete() (the record's file wherever it sits,
//    copies <id>.*.md, a Syncthing conflict copy, a linked file renamed and
//    broken by hand, temp files), then marks them "deleted". So the deleted
//    content is not in the data folder after the restore, nor in the next
//    backup.
// 3. The deletion's journal lines (memory.delete-requested, memory.deleted,
//    memory.removed-on-disk: ids only) are carried into the restored
//    journal, so the next backup holds them too.
// A removed-on-disk deletion is carried as it is: the store hides the memory
// and, as always for those, leaves the owner's copies alone.
//
// Nothing is read through a link (lstat, O_NOFOLLOW): the folder being
// replaced is the owner's and may hold anything. Nothing is logged but counts.

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { DeletedMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { FileMemoryStore, parseRecordKey, recordKey, type MemoryValidators } from "./file-store.ts";
import { carryJournalLines } from "./journal.ts";

/** What under the memory root holds its deletion records, relative to it. */
export const MEMORY_DELETION_PATHS = [".tombstones", ".deleting", ".journal"] as const;

const REMOVED_ON_DISK_ID = "file-removed-on-disk";
const removedOnDisk = (t: DeletedMemoryRecord) => t.deletion.requestedBy.kind === "owner" && t.deletion.requestedBy.id === REMOVED_ON_DISK_ID;
const DELETION_KINDS = new Set(["memory.delete-requested", "memory.deleted", "memory.removed-on-disk"]);
const SAFE_REL = (rel: string) => rel.length > 0 && rel.length <= 4096 && !rel.includes("\0") && rel.split("/").every((s) => s !== "" && !s.startsWith("."));

export interface MemoryCarrierOptions {
  validate: MemoryValidators;
  /** The hub's device name (the journal shard of the lines the store writes while it finishes the deletions). */
  device: string;
  /** Where the store announces finished deletions (nothing listens during a restore; the store needs one). */
  bus: EventBusPort;
}

/** A small file's text, never through a link; undefined when it is missing, a link or not a file. */
async function readSmall(file: string, max = 1024 * 1024): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > max) return undefined;
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/** The names in a folder, [] when it is missing or a link. */
async function namesIn(dir: string): Promise<string[]> {
  const st = await lstat(dir).catch(() => undefined);
  if (!st?.isDirectory()) return [];
  return readdir(dir);
}

async function readTombstones(root: string, validate: MemoryValidators): Promise<Map<string, DeletedMemoryRecord>> {
  const out = new Map<string, DeletedMemoryRecord>();
  for (const n of await namesIn(join(root, ".tombstones"))) {
    if (!n.endsWith(".json")) continue;
    const key = n.slice(0, -".json".length);
    if (!parseRecordKey(key)) continue;
    const text = await readSmall(join(root, ".tombstones", n), 64 * 1024);
    if (text === undefined) continue;
    try {
      const v = validate.tombstone(JSON.parse(text));
      if (v.ok && recordKey(v.value.namespace, v.value.id) === key) out.set(key, v.value);
    } catch {
      // not JSON: not knowledge
    }
  }
  return out;
}

/** Paths a record's .links/<key>.json or .deleting/<key>.json names (root-relative, safe ones only). */
async function knownPaths(root: string, key: string): Promise<string[]> {
  const out: string[] = [];
  const links = await readSmall(join(root, ".links", `${key}.json`));
  try {
    const files = links === undefined ? [] : (JSON.parse(links) as { files?: { path?: unknown }[] }).files ?? [];
    for (const f of files) if (typeof f?.path === "string" && SAFE_REL(f.path)) out.push(f.path);
  } catch {
    // unreadable: the store's own search still finds the record's files by id
  }
  const deleting = await readSmall(join(root, ".deleting", `${key}.json`));
  try {
    const paths = deleting === undefined ? [] : (JSON.parse(deleting) as { paths?: unknown[] }).paths ?? [];
    for (const p of paths) if (typeof p === "string" && SAFE_REL(p)) out.push(p);
  } catch {
    // as above
  }
  return out;
}

/** Writes a file in the staged tree atomically (0600). */
async function writeStaged(file: string, text: string): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
  const { rename } = await import("node:fs/promises");
  await rename(tmp, file);
}

/** How many of these records the staged tree holds a file for (by the "id:" line, inside the namespace's folder). */
async function heldCount(stagedRoot: string, keys: { id: string; namespace: string }[]): Promise<number> {
  if (keys.length === 0) return 0;
  const want = new Map<string, string[]>();
  for (const k of keys) want.set(k.id, [...(want.get(k.id) ?? []), k.namespace]);
  const held = new Set<string>();
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const n of await namesIn(dir)) {
      if (n.startsWith(".")) continue;
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = await lstat(abs);
      if (st.isDirectory()) await walk(abs, r);
      else if (st.isFile() && n.endsWith(".md")) {
        const head = ((await readSmall(abs, 64 * 1024 * 1024)) ?? "").slice(0, 4096);
        const m = /^id:\s*"?([A-Za-z0-9_-]{1,128})"?\s*$/m.exec(head);
        for (const ns of (m ? want.get(m[1]!) : undefined) ?? []) if (r.startsWith(`${ns}/`)) held.add(`${m![1]}@${ns}`);
      }
    }
  };
  await walk(stagedRoot, "");
  return held.size;
}

/**
 * Carries the deletions `newerRoot` knows into `stagedRoot` and removes what
 * they cover from it. Answers how many memories the staged tree held that
 * are deleted now.
 */
export async function carryMemoryDeletions(newerRoot: string, stagedRoot: string, o: MemoryCarrierOptions): Promise<number> {
  const newer = await readTombstones(newerRoot, o.validate);
  const staged = await readTombstones(stagedRoot, o.validate);
  const carried: DeletedMemoryRecord[] = [];
  for (const [key, t] of newer) {
    const s = staged.get(key);
    const stronger = s === undefined || (!removedOnDisk(t) && (removedOnDisk(s) || s.deletion.state === "deleting"));
    if (stronger) carried.push(t);
  }
  const real = carried.filter((t) => !removedOnDisk(t));
  const count = await heldCount(stagedRoot, carried.map((t) => ({ id: t.id, namespace: t.namespace })));

  if (carried.length > 0) {
    await mkdir(join(stagedRoot, ".tombstones"), { recursive: true, mode: 0o700 });
    for (const t of carried) {
      const key = recordKey(t.namespace, t.id);
      if (removedOnDisk(t)) {
        await writeStaged(join(stagedRoot, ".tombstones", `${key}.json`), `${JSON.stringify(t, null, 2)}\n`);
        continue;
      }
      // Real deletion: the store finishes it on the staged tree, with every path known for the record.
      const paths = [...new Set([...(await knownPaths(stagedRoot, key)), ...(await knownPaths(newerRoot, key))])].sort();
      if (paths.length > 0) {
        await mkdir(join(stagedRoot, ".deleting"), { recursive: true, mode: 0o700 });
        await writeStaged(join(stagedRoot, ".deleting", `${key}.json`), `${JSON.stringify({ key, paths })}\n`);
      }
      const reopened: DeletedMemoryRecord = {
        id: t.id,
        namespace: t.namespace,
        deletion: { state: "deleting", requestedAt: t.deletion.requestedAt, requestedBy: t.deletion.requestedBy, pending: ["store"] },
      };
      await writeStaged(join(stagedRoot, ".tombstones", `${key}.json`), `${JSON.stringify(reopened, null, 2)}\n`);
    }
  }

  await carryJournalLines(newerRoot, stagedRoot, (e) => DELETION_KINDS.has(e.kind), o.validate.journal);

  if (real.length > 0) {
    // The store's open() carries every "deleting" tombstone on: the files go, then the tombstone says "deleted".
    await FileMemoryStore.open({
      root: stagedRoot,
      indexes: {},
      bus: o.bus,
      validate: o.validate,
      journal: { device: o.device, agent: "restore", project: "memory", sessionId: `restore-${Date.now().toString(36)}` },
    });
    await rm(join(stagedRoot, ".tmp"), { recursive: true, force: true });
    const after = await readTombstones(stagedRoot, o.validate);
    const unfinished = real.filter((t) => after.get(recordKey(t.namespace, t.id))?.deletion.state !== "deleted");
    if (unfinished.length > 0) throw Object.assign(new Error("a carried memory deletion could not finish in the restored tree"), { code: "deletion-unfinished" });
  }
  return count;
}

/** The memory carrier a restore runs (core/backup/restore.ts); the composition root hands in the validators and the bus. */
export function makeMemoryCarrier(o: MemoryCarrierOptions) {
  return { paths: MEMORY_DELETION_PATHS, carry: (newer: string, staged: string) => carryMemoryDeletions(newer, staged, o) };
}
