// Deletion wins over an older backup (ADR 0001; memory.port: "a file for a
// deleted record that comes back, e.g. restored from an old backup, stays
// hidden ... never resurrected"), and the content goes with it.
//
// When a restore brings back a snapshot older than what Nova knows now, the
// memories deleted since are in that snapshot with no tombstone. Before the
// restored tree goes live, from newer knowledge (the .tombstones/,
// .deleting/ and .journal/ of every newer snapshot, oldest first, then the
// memory folder being replaced, if it is still there):
//
// 1. The tombstone of every deletion the owner or an agent asked for is
//    carried into the restored tree where it has none, or only a weaker one
//    (removed-on-disk, or unfinished: "deleting").
// 2. A carried deletion is real deletion: it
//    goes in as "deleting" (target "store" pending), with every path the
//    restored tree knew for the record (.links/<key>.json, and the paths an
//    unfinished deletion kept in .deleting/), and the memory store itself is
//    opened on the restored tree: it finishes those deletions with exactly
//    the rules it uses for any delete() (the record's file wherever it sits,
//    copies <id>.*.md, a Syncthing conflict copy, a linked file renamed and
//    broken by hand, temp files), then marks them "deleted". So the deleted
//    content is not in the data folder after the restore, nor in the next
//    backup.
// 3. The deletion's journal lines (memory.delete-requested, memory.deleted:
//    ids only) are carried into the restored
//    journal, so the next backup holds them too: once per memory and kind
//    (the store writes memory.deleted itself when it finishes a carried
//    deletion; the same line in several newer roots is carried once).
// A memory whose file was removed by hand (or by a sync peer) after the
// snapshot comes back with it: nobody asked Nova to delete it, so that is not
// final (memory.port), and a backup is the way back from an accident (design
// note, D6). Neither its tombstone nor its journal lines are carried: a
// journal naming a memory with no file and no tombstone would make the store
// record a removal that never happened there. cameBack counts those, for the
// report. A delete() of the same memory, before or after, still wins.
//
// A deletion record that cannot be read (not JSON, another shape, a link, too
// large) keeps its memory hidden, as it does in the live store (memory.port):
// its file name says which memory it is. Nobody can say whether that deletion was
// asked for or only seen on disk, so nothing is removed: the staged tree gets
// an unreadable record under the same name (UNREADABLE), which the store
// hides the memory for and every later backup holds. A readable record in a
// later root settles it, and so does a later root that serves the memory (the
// owner un-hid it): its file linked, no deletion record or unfinished deletion. Anything else that cannot be read (the folder of
// records itself, .deleting/, a journal file) is told by unreadMemoryDeletions, and the
// restore refuses.
//
// A deletion record that is gone (.tombstones/ lost) while the journal of that
// root still holds the request (memory.delete-requested: only a delete() writes it,
// never a removal by hand) hides its memory the same way: nothing is
// removed. Not when the memory is live there again (.links/ names its
// file), nor when the restored tree's own journal already holds that request
// (what that tree serves, it serves after it). A hub that started without its
// records has noted the memory as removed by hand, and that is all anyone
// can tell then: it comes back (D6). A damaged journal LINE loses no deletion: the records are
// the tombstones.
//
// Nothing is read through a link (lstat, O_NOFOLLOW): the folder being
// replaced is the owner's and may hold anything. Nothing is logged but counts.

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { DeletedMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { FileMemoryStore, MAX_MEMORY_FILE_BYTES, parseRecordKey, recordKey, type MemoryValidators } from "./file-store.ts";
import { parseMemoryFile } from "./frontmatter.ts";
import { carryJournalLines, readJournalEntries, scanJournal } from "./journal.ts";

/** What under the memory root holds its deletion records, relative to it. */
export const MEMORY_DELETION_PATHS = [".tombstones", ".deleting", ".journal", ".links"] as const;

const REMOVED_ON_DISK_ID = "file-removed-on-disk";
const removedOnDisk = (t: DeletedMemoryRecord) => t.deletion.requestedBy.kind === "owner" && t.deletion.requestedBy.id === REMOVED_ON_DISK_ID;
const DELETION_KINDS = new Set(["memory.delete-requested", "memory.deleted"]);
const SAFE_REL = (rel: string) => rel.length > 0 && rel.length <= 4096 && !rel.includes("\0") && rel.split("/").every((s) => s !== "" && !s.startsWith("."));

export interface MemoryCarrierOptions {
  validate: MemoryValidators;
  /** The hub's device name (the journal shard of the lines the store writes while it finishes the deletions). */
  device: string;
  /** Where the store announces finished deletions (nothing listens during a restore; the store needs one). */
  bus: EventBusPort;
}

/** What stands in the staged tree for a deletion record that cannot be read: not a tombstone either, so the store keeps the memory hidden. */
const UNREADABLE = `${JSON.stringify({ unreadable: "the deletion record of this memory could not be read when a backup was restored" })}\n`;

/** A small file's text, never through a link; undefined when it is missing or cannot be read (a link, not a file, too large, no permission). */
async function readSmall(file: string, max = 1024 * 1024): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > max) return undefined;
    return await fh.readFile("utf8");
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

/** The names in a folder: [] when it is missing, undefined when it is there and cannot be listed (or is a link). */
async function listIn(dir: string): Promise<string[] | undefined> {
  try {
    return (await lstat(dir)).isDirectory() ? await readdir(dir) : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
}

/** The names in a folder, [] when it cannot be listed. */
const namesIn = async (dir: string): Promise<string[]> => (await listIn(dir)) ?? [];

/** A root's tombstones by record key, and the keys whose tombstone is there but cannot be read. */
async function readTombstones(root: string, validate: MemoryValidators): Promise<{ read: Map<string, DeletedMemoryRecord>; unreadable: Set<string> }> {
  const read = new Map<string, DeletedMemoryRecord>();
  const unreadable = new Set<string>();
  for (const n of await namesIn(join(root, ".tombstones"))) {
    if (!n.endsWith(".json")) continue;
    const key = n.slice(0, -".json".length);
    if (!parseRecordKey(key)) continue;
    unreadable.add(key);
    try {
      const v = validate.tombstone(JSON.parse((await readSmall(join(root, ".tombstones", n), 64 * 1024)) ?? ""));
      if (!v.ok || recordKey(v.value.namespace, v.value.id) !== key) continue;
      read.set(key, v.value);
      unreadable.delete(key);
    } catch {
      // not JSON
    }
  }
  return { read, unreadable };
}

/**
 * What of a memory folder's deletion records cannot be read and is not
 * carried by its name ([] when all of it can, or there is none).
 */
export async function unreadMemoryDeletions(root: string): Promise<string[]> {
  const out: string[] = [];
  if ((await listIn(join(root, ".tombstones"))) === undefined) out.push(".tombstones");
  const deleting = await listIn(join(root, ".deleting"));
  let bad = deleting === undefined;
  for (const n of deleting ?? []) {
    if (!n.endsWith(".json")) continue;
    try {
      bad ||= !Array.isArray((JSON.parse((await readSmall(join(root, ".deleting", n))) ?? "") as { paths?: unknown } | null)?.paths);
    } catch {
      bad = true;
    }
  }
  if (bad) out.push(".deleting");
  if ((await scanJournal(root)).unreadable > 0) out.push(".journal");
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
export async function carryMemoryDeletions(newerRoots: readonly string[], stagedRoot: string, o: MemoryCarrierOptions): Promise<number> {
  // Deletions the owner or an agent asked for, whatever else any newer root says of the memory.
  const newer = new Map<string, DeletedMemoryRecord>();
  const hidden = new Set<string>();
  const lost = new Set<string>(); // the request is in the journal, the record is gone
  const known = new Set((await readJournalEntries(stagedRoot)).map((e) => e["id"]));
  for (const root of newerRoots) {
    const t = await readTombstones(root, o.validate);
    const live = new Set((await namesIn(join(root, ".links"))).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length)));
    for (const e of await readJournalEntries(root)) {
      const ref = e["ref"] as { kind?: unknown; id?: unknown } | undefined;
      if (e["kind"] !== "memory.delete-requested" || known.has(e["id"]) || ref?.kind !== "memory" || typeof ref.id !== "string" || typeof e["namespace"] !== "string") continue;
      const key = recordKey(e["namespace"], ref.id);
      if (parseRecordKey(key)) lost.add(key);
    }
    // Live here: the store links a memory's file while it serves it, and a deletion leaves a record, an unfinished one its paths.
    const deleting = new Set((await namesIn(join(root, ".deleting"))).map((n) => n.slice(0, -".json".length)));
    const listed = (await listIn(join(root, ".tombstones"))) !== undefined;
    for (const key of live) {
      if (!listed || t.read.has(key) || t.unreadable.has(key) || deleting.has(key)) continue;
      lost.delete(key);
      hidden.delete(key);
    }
    for (const key of t.read.keys()) lost.delete(key);
    for (const [key, r] of t.read) {
      hidden.delete(key);
      if (!removedOnDisk(r) && !newer.has(key)) newer.set(key, r);
    }
    for (const key of t.unreadable) hidden.add(key);
  }
  const { read: staged, unreadable: stagedUnreadable } = await readTombstones(stagedRoot, o.validate);
  const carried: DeletedMemoryRecord[] = [];
  for (const [key, t] of newer) {
    const s = staged.get(key);
    if (s === undefined || removedOnDisk(s) || s.deletion.state === "deleting") carried.push(t);
  }
  for (const key of new Set([...hidden, ...lost])) {
    const s = staged.get(key);
    if (newer.has(key) || stagedUnreadable.has(key) || (s !== undefined && !removedOnDisk(s))) continue; // hidden, or deleted, already
    await mkdir(join(stagedRoot, ".tombstones"), { recursive: true, mode: 0o700 });
    await writeStaged(join(stagedRoot, ".tombstones", `${key}.json`), UNREADABLE);
  }
  const count = await heldCount(stagedRoot, carried.map((t) => ({ id: t.id, namespace: t.namespace })));

  if (carried.length > 0) {
    await mkdir(join(stagedRoot, ".tombstones"), { recursive: true, mode: 0o700 });
    for (const t of carried) {
      const key = recordKey(t.namespace, t.id);
      // Real deletion: the store finishes it on the staged tree, with every path known for the record.
      // Only paths the restored tree itself knows: what a newer root had at a path says nothing of the file there in this one.
      const paths = [...new Set(await knownPaths(stagedRoot, key))].sort();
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

  // Once per memory and kind, before the store runs: what the staged journal holds is not written again,
  // nor the memory.deleted of a deletion the store finishes below (it writes its own, after this one's
  // delete-requested, so the journal keeps the order things happened in).
  const finishing = new Set(carried.map((t) => `${t.namespace} ${t.id}`));
  const seen = new Set<string>();
  for (const e of await readJournalEntries(stagedRoot)) {
    const k = deletionKey(e);
    if (k) seen.add(k);
  }
  for (const root of newerRoots) {
    await carryJournalLines(
      root,
      stagedRoot,
      (e) => {
        const k = deletionKey(e as unknown as Record<string, unknown>);
        if (!k || seen.has(k) || e.ref === undefined || !newer.has(recordKey(e.namespace, e.ref.id))) return false;
        if (e.kind === "memory.deleted" && finishing.has(k.slice("memory.deleted ".length))) return false;
        seen.add(k);
        return true;
      },
      o.validate.journal,
    );
  }

  if (carried.length > 0) {
    // The store's open() carries every "deleting" tombstone on: the files go, then the tombstone says "deleted".
    await FileMemoryStore.open({
      root: stagedRoot,
      indexes: {},
      bus: o.bus,
      validate: o.validate,
      journal: { device: o.device, agent: "restore", project: "memory", sessionId: `restore-${Date.now().toString(36)}` },
    });
    await rm(join(stagedRoot, ".tmp"), { recursive: true, force: true });
    const { read: after } = await readTombstones(stagedRoot, o.validate);
    const unfinished = carried.filter((t) => after.get(recordKey(t.namespace, t.id))?.deletion.state !== "deleted");
    if (unfinished.length > 0) throw Object.assign(new Error("a carried memory deletion could not finish in the restored tree"), { code: "deletion-unfinished" });
  }

  return count;
}

/** How many memories `stagedRoot` holds that stay hidden because their deletion record cannot be read (after carryMemoryDeletions). */
export async function countHiddenUnread(stagedRoot: string, validate: MemoryValidators): Promise<number> {
  const { unreadable } = await readTombstones(stagedRoot, validate);
  return heldCount(stagedRoot, [...unreadable].map((k) => parseRecordKey(k)!));
}

/**
 * How many memories whose file was removed by hand come back with
 * `stagedRoot` (after carryMemoryDeletions): the newest root that knows the
 * memory holds a removed-on-disk tombstone for it, and the staged tree holds
 * its file (its id and namespace in the frontmatter, in the namespace's
 * folder, under any name but a copy's, <id>.<anything>.md). A root whose
 * journal names the memory and that has no tombstone for it has it back. A
 * file removed while the hub was stopped has no tombstone, so it is not counted.
 */
export async function countCameBack(newerRoots: readonly string[], stagedRoot: string, validate: MemoryValidators): Promise<number> {
  const gone = new Set<string>();
  for (const root of newerRoots) {
    for (const e of await readJournalEntries(root)) {
      const ref = e["ref"] as { kind?: unknown; id?: unknown } | undefined;
      if (ref?.kind === "memory" && typeof ref.id === "string" && typeof e["namespace"] === "string") gone.delete(recordKey(e["namespace"], ref.id));
    }
    for (const [key, t] of (await readTombstones(root, validate)).read) if (removedOnDisk(t)) gone.add(key);
  }
  // What the restored tree itself holds as deleted is not served, whatever files it holds.
  const held = await readTombstones(stagedRoot, validate);
  for (const [key, t] of held.read) if (!removedOnDisk(t)) gone.delete(key);
  for (const key of held.unreadable) gone.delete(key);
  if (gone.size === 0) return 0;
  const back = new Set<string>();
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const n of await namesIn(dir)) {
      if (n.startsWith(".")) continue;
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = await lstat(abs);
      if (st.isDirectory()) await walk(abs, r);
      if (!st.isFile() || !n.endsWith(".md")) continue;
      const text = await readSmall(abs, MAX_MEMORY_FILE_BYTES);
      const parsed = text === undefined ? undefined : parseMemoryFile(text);
      if (!parsed?.ok) continue;
      const { id, provenance } = parsed.file;
      const ns = provenance !== null && typeof provenance === "object" ? (provenance as { namespace?: unknown }).namespace : undefined;
      if (typeof ns !== "string" || !r.startsWith(`${ns}/`) || (n !== `${id}.md` && n.startsWith(`${id}.`))) continue;
      if (gone.has(recordKey(ns, id))) back.add(recordKey(ns, id));
    }
  };
  await walk(stagedRoot, "");
  return back.size;
}

/** "<kind> <namespace> <memory id>" of a memory deletion line; undefined for any other line. */
function deletionKey(e: Record<string, unknown>): string | undefined {
  const kind = e["kind"];
  const ref = e["ref"] as { kind?: unknown; id?: unknown } | undefined;
  if (typeof kind !== "string" || !DELETION_KINDS.has(kind) || typeof ref?.id !== "string") return undefined;
  return `${kind} ${typeof e["namespace"] === "string" ? e["namespace"] : ""} ${ref.id}`;
}

/** The memory carrier a restore runs (core/backup/restore.ts); the composition root hands in the validators and the bus. */
export function makeMemoryCarrier(o: MemoryCarrierOptions) {
  return { paths: MEMORY_DELETION_PATHS, unread: unreadMemoryDeletions, hiddenUnread: (staged: string) => countHiddenUnread(staged, o.validate), carry: (newer: readonly string[], staged: string) => carryMemoryDeletions(newer, staged, o), cameBack: (newer: readonly string[], staged: string) => countCameBack(newer, staged, o.validate) };
}
