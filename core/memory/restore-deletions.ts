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
//    journal, so the next backup holds them too: once per memory and kind
//    (the store writes memory.deleted itself when it finishes a carried
//    deletion; the same line in several newer roots is carried once).
// 4. A memory whose file was removed by hand (or by a sync peer) after the
//    snapshot stays removed: its file is left out of the restored tree and
//    its tombstone goes in. Left in, the store would take the pair for "the
//    owner put the file back" and serve it again (memory.port: such a
//    deletion is undone when a file holding the memory appears), and a
//    restore is not the owner putting that file back. Copies
//    (<id>.<anything>.md) stay, as they do when the file is removed; they
//    are not served.
//    Removals and revivals are ordered by time: the latest removal any newer
//    tombstone holds, against the latest memory.restored-on-disk line any
//    newer journal (or the restored one) holds. When the revival is later,
//    the file is kept. Both kinds of line are carried, every one, so that
//    holds through later restores. A restored tree with no file for such a
//    memory always gets the tombstone, also when it was revived: a journal
//    naming a memory with neither file nor tombstone would make the store
//    record a new removal, dated now, that wins over the revival. For the
//    same reason no line (3) is carried for a memory the restored tree then
//    has neither a tombstone nor a file for.
//    A file put back in the live folder that the hub has not looked at yet
//    counts as put back: file and tombstone both go in, and the store
//    revives it at its next open, as it would have without the restore.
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
import { carryJournalLines, readJournalEntries } from "./journal.ts";

/** What under the memory root holds its deletion records, relative to it. */
export const MEMORY_DELETION_PATHS = [".tombstones", ".deleting", ".journal"] as const;

const REMOVED_ON_DISK_ID = "file-removed-on-disk";
const removedOnDisk = (t: DeletedMemoryRecord) => t.deletion.requestedBy.kind === "owner" && t.deletion.requestedBy.id === REMOVED_ON_DISK_ID;
const DELETION_KINDS = new Set(["memory.delete-requested", "memory.deleted", "memory.removed-on-disk"]);
const REVIVED = "memory.restored-on-disk";
/** Kinds that can happen to one memory again and again: every line is carried, not one per memory. */
const REPEATING_KINDS = new Set(["memory.removed-on-disk", REVIVED]);
const requestedAt = (t: DeletedMemoryRecord) => Date.parse(t.deletion.requestedAt);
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
 * The files under `root` the store would serve as one of these records (by
 * record key): a .md file in the record's namespace folder whose frontmatter
 * holds its id and namespace, whatever its name, except a copy
 * (<id>.<anything>.md). With `lenient`, what cannot be read is skipped.
 */
async function recordFiles(root: string, keys: ReadonlySet<string>, lenient = false): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (keys.size === 0) return out;
  const skip = (e: unknown): undefined => {
    if (!lenient) throw e;
    return undefined;
  };
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const n of (await namesIn(dir).catch(skip)) ?? []) {
      if (n.startsWith(".")) continue;
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = await lstat(abs).catch(skip);
      if (st?.isDirectory()) await walk(abs, r);
      if (!st?.isFile() || !n.endsWith(".md")) continue;
      const text = await readSmall(abs, MAX_MEMORY_FILE_BYTES).catch(skip);
      const parsed = text === undefined ? undefined : parseMemoryFile(text);
      if (!parsed?.ok) continue;
      const { id, provenance } = parsed.file;
      const ns = provenance !== null && typeof provenance === "object" ? (provenance as { namespace?: unknown }).namespace : undefined;
      if (typeof ns !== "string" || !r.startsWith(`${ns}/`) || (n !== `${id}.md` && n.startsWith(`${id}.`))) continue;
      const key = recordKey(ns, id);
      if (keys.has(key)) out.set(key, [...(out.get(key) ?? []), abs]);
    }
  };
  await walk(root, "");
  return out;
}

/** When each memory last came back after its file was removed by hand (memory.restored-on-disk), by record key, over these roots' journals. */
async function revivals(roots: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const root of roots) {
    for (const e of await readJournalEntries(root)) {
      const ref = e["ref"] as { id?: unknown } | undefined;
      if (e["kind"] !== REVIVED || typeof e["namespace"] !== "string" || typeof ref?.id !== "string" || typeof e["time"] !== "string") continue;
      const key = recordKey(e["namespace"], ref.id);
      const at = Date.parse(e["time"]);
      if (!Number.isNaN(at)) out.set(key, Math.max(at, out.get(key) ?? 0));
    }
  }
  return out;
}

/**
 * The memories whose files were removed by hand after the snapshot (4 above):
 * leaves the files out of `stagedRoot` unless they were put back since.
 * Answers the tombstones the staged tree needs, and how many memories were
 * left out.
 */
async function leaveOutRemovedByHand(removed: readonly DeletedMemoryRecord[], staged: ReadonlyMap<string, DeletedMemoryRecord>, newerRoots: readonly string[], stagedRoot: string): Promise<{ tombstones: DeletedMemoryRecord[]; leftOut: number }> {
  const out: { tombstones: DeletedMemoryRecord[]; leftOut: number } = { tombstones: [], leftOut: 0 };
  if (removed.length === 0) return out;
  const keys = new Set(removed.map((t) => recordKey(t.namespace, t.id)));
  const inStaged = await recordFiles(stagedRoot, keys);
  const revivedAt = await revivals([...newerRoots, stagedRoot]);
  // Only the live folder has memory files among the newer roots (the others are deletion records only).
  const putBack = new Set<string>();
  for (const root of newerRoots) for (const key of (await recordFiles(root, keys, true)).keys()) putBack.add(key);
  for (const t of removed) {
    const key = recordKey(t.namespace, t.id);
    const files = inStaged.get(key) ?? [];
    if (files.length > 0 && (revivedAt.get(key) ?? -Infinity) > requestedAt(t)) continue; // put back since: it stays, with no tombstone
    if (files.length > 0 && !putBack.has(key)) {
      for (const f of files) await rm(f, { force: true });
      await rm(join(stagedRoot, ".links", `${key}.json`), { force: true }); // as the store does when such a deletion finishes
      out.leftOut++;
    }
    const had = staged.get(key);
    if (had === undefined || requestedAt(t) > requestedAt(had)) out.tombstones.push(t);
  }
  return out;
}

/**
 * Carries the deletions `newerRoot` knows into `stagedRoot` and removes what
 * they cover from it. Answers how many memories the staged tree held that
 * are deleted now.
 */
export async function carryMemoryDeletions(newerRoots: readonly string[], stagedRoot: string, o: MemoryCarrierOptions): Promise<number> {
  // The strongest deletion any newer root knows per record: an owner's or agent's beats removed-on-disk, the latest of which counts.
  const newer = new Map<string, DeletedMemoryRecord>();
  for (const root of newerRoots) {
    for (const [key, t] of await readTombstones(root, o.validate)) {
      const had = newer.get(key);
      if (had === undefined || (removedOnDisk(had) && (!removedOnDisk(t) || requestedAt(t) > requestedAt(had)))) newer.set(key, t);
    }
  }
  const staged = await readTombstones(stagedRoot, o.validate);
  const real: DeletedMemoryRecord[] = [];
  const byHand: DeletedMemoryRecord[] = [];
  for (const [key, t] of newer) {
    const s = staged.get(key);
    if (removedOnDisk(t)) {
      if (s === undefined || removedOnDisk(s)) byHand.push(t);
    } else if (s === undefined || removedOnDisk(s) || s.deletion.state === "deleting") real.push(t);
  }
  const held = await heldCount(stagedRoot, real.map((t) => ({ id: t.id, namespace: t.namespace })));
  const { tombstones, leftOut } = await leaveOutRemovedByHand(byHand, staged, newerRoots, stagedRoot);
  const carried = [...real, ...tombstones];

  if (carried.length > 0) {
    await mkdir(join(stagedRoot, ".tombstones"), { recursive: true, mode: 0o700 });
    for (const t of carried) {
      const key = recordKey(t.namespace, t.id);
      if (removedOnDisk(t)) {
        await writeStaged(join(stagedRoot, ".tombstones", `${key}.json`), `${JSON.stringify(t, null, 2)}\n`);
        continue;
      }
      // Real deletion: the store finishes it on the staged tree, with every path known for the record.
      const known = [await knownPaths(stagedRoot, key)];
      for (const root of newerRoots) known.push(await knownPaths(root, key));
      const paths = [...new Set(known.flat())].sort();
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
  const finishing = new Set(real.map((t) => `${t.namespace} ${t.id}`));
  const seen = new Set<string>();
  for (const e of await readJournalEntries(stagedRoot)) {
    const k = deletionKey(e);
    if (k) seen.add(k);
  }
  const settled = await settledHere(newerRoots, stagedRoot, o.validate);
  for (const root of newerRoots) {
    await carryJournalLines(
      root,
      stagedRoot,
      (e) => {
        const k = deletionKey(e as unknown as Record<string, unknown>);
        if (!k && e.kind !== REVIVED) return false;
        if (e.ref === undefined || !settled.has(recordKey(e.namespace, e.ref.id))) return false;
        if (REPEATING_KINDS.has(e.kind)) return true;
        if (!k || seen.has(k)) return false;
        if (e.kind === "memory.deleted" && finishing.has(k.slice("memory.deleted ".length))) return false;
        seen.add(k);
        return true;
      },
      o.validate.journal,
    );
  }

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

  return held + leftOut;
}

/** Of the memories newer journals say were deleted or came back: those `stagedRoot` has a tombstone or a file for. */
async function settledHere(newerRoots: readonly string[], stagedRoot: string, validate: MemoryValidators): Promise<Set<string>> {
  const named = new Set<string>();
  for (const root of newerRoots) {
    for (const e of await readJournalEntries(root)) {
      const ref = e["ref"] as { id?: unknown } | undefined;
      if ((deletionKey(e) !== undefined || e["kind"] === REVIVED) && typeof e["namespace"] === "string" && typeof ref?.id === "string") named.add(recordKey(e["namespace"], ref.id));
    }
  }
  const tombstones = await readTombstones(stagedRoot, validate);
  const files = await recordFiles(stagedRoot, named);
  return new Set([...named].filter((k) => tombstones.has(k) || files.has(k)));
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
  return { paths: MEMORY_DELETION_PATHS, carry: (newer: readonly string[], staged: string) => carryMemoryDeletions(newer, staged, o) };
}
