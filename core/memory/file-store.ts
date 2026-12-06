// The memory store: Nova's implementation of contracts/ports/memory.port.ts.
// The guarantees are documented on the port; this file keeps them.
//
// On disk (all under one memory root):
//
//   <root>/<namespace path>/<yyyy>/<mm>/<id>.md            one file per record (the truth);
//                                                           where Nova writes; a record moved or renamed by hand
//                                                           may sit anywhere inside its namespace's folder, under any name
//   <root>/.journal/<device>/<agent>/<project>/<date>.jsonl  append-only journal (journal.ts)
//   <root>/.tombstones/<key>.json                           deletion tombstones (no content)
//   <root>/.deleting/<key>.json                             while a deletion asked for is unfinished: the paths
//                                                           the store knew for the record (no content); removed
//                                                           when the deletion's "store" target confirms
//   <root>/.links/<key>.json                                which files are the record's: their paths and file
//                                                           identities (device, inode, birth time); no content, but
//                                                           a path can be a name the owner typed, so never journaled
//                                                           or logged. Removed when the record's deletion finishes
//   <root>/.tmp/<key>.<random>.tmp                          temp files for atomic writes (emptied on open)
//
// A record is (namespace, id): the same id in two namespaces is two
// independent records. <key> is `<id>@<namespace, "/" written as ".">`
// (neither an id nor a namespace can hold "@" or "."), e.g.
// pin@personal.json, pin@client.acme.json. Every map below is keyed by it.
//
// Folders starting with "." are never treated as memory (that also skips
// .obsidian, Obsidian's .trash and Syncthing's .stversions: Nova never looks
// inside them, deletion included). The record format is in frontmatter.ts.
// Indexes are derived: on open() every index is rebuilt from the files.
//
// "Could not read" is never "gone". Only ENOENT means a file or folder is
// absent. Any other error (EACCES, EIO, ...) makes the path "unreadable": it
// is reported by scan() and health(), the records under it are not served,
// none of them is tombstoned, and a deletion that cannot search its whole
// namespace folder stays "deleting". A .tombstones/ folder that cannot be
// read stops open(): starting without it could serve deleted records again.
//
// Symbolic links are never followed at any depth: every path component under
// the root is lstat'ed before Nova reads, writes or removes through it, and a
// link is reported (scan) and blocks what lies behind it.
//
// Change detection: each file's (inode, size, mtime, ctime) is remembered; a
// file whose stat moved is re-read and compared by SHA-256 of its bytes, and
// only a changed hash counts as an edit. list/search/scan look at the
// folders of the caller's scope first; read looks at its one file, and when
// the id is not known yet (a file added, moved or renamed by hand) looks for
// a file holding it in the scope's folders.
//
// Identity: a record is the id in its file's frontmatter, not the file's
// name. Which id a file holds is catalogued by (device, inode, size, mtime),
// which a rename keeps, so finding a renamed file reads only files not seen
// before. A file named <id>.<anything>.md holding that id is a copy.
//
// Links: which files are a record's is also kept on disk (.links/), by path
// and by file identity (device, inode, birth time), so a record's file that
// a hand edit renamed and broke (it no longer parses, is too big, its
// frontmatter is gone) is still that record's file after a restart:
// reported, not served, removed by a delete of the record, and never taken
// for a deletion. A file with no frontmatter is never a memory unless it is
// linked; a broken file whose "id:" line names a record Nova knows in the
// folder's namespace is that record's file. On open, no record is taken
// for removed while a file in its namespace folder cannot be parsed.
//
// A record's namespace is the one its provenance names, not the folder: a
// child namespace's folder lies inside its parent's. Scans report and serve
// each record to its own namespace only, and a scan never touches (reads
// into the catalog, re-indexes, journals or announces) another namespace's
// record: a parent's file inside a child's folder is the parent's.
//
// A file gone from its path is a move while a file holding its id (in its
// namespace) is left anywhere under the root, and otherwise a deletion that removes no file
// (the owner removed it; copies they kept stay theirs). That deletion was
// not asked for, so it is undone when a file holding the id appears again
// (renamed back, an editor's unlink-then-write, a sync tool's
// delete-before-create): journal line memory.restored-on-disk.
//
// Deletion asked for through delete() is real and checked: the "store"
// target is confirmed only after a search of the record's whole namespace folder finds
// no file for the record (one whose frontmatter holds its id and namespace,
// under any name, copies such as <id>.orig.md included; a Syncthing conflict
// copy <id>.sync-conflict-*.md that holds no other memory, even one that
// cannot be parsed), nor any file of the
// record misfiled elsewhere under the root, no folder in it was unreadable, no
// path the store knew for the record when the deletion was asked for is left
// (a file renamed by hand whose frontmatter no longer parses, is too big, or
// names no valid id is still that record's file), and no temp file
// for it is left in .tmp/. Nothing else is removed: a plain note or another
// memory whose file name starts with the id is not the record's file.
// A delete() of a memory removed only because its
// file vanished is a real deletion too: it removes the copies that the
// vanished-file deletion left to the owner. On open(), a memory the journal
// knows whose files are all gone (removed while the hub was down) becomes
// such a vanished-file deletion; and a delete() of an id with no live record
// and no tombstone still looks for copies it left in the caller's
// namespaces (and asks the journal), so a copy is never left behind by a
// "not found". A Syncthing conflict copy is matched only in the namespace's
// own folder, never inside a child namespace's folder.
//
// Scan reports a file only to a caller whose namespaces hold its folder and
// the namespace its frontmatter names; files in no namespace's folder only to
// the owner. Errors returned by read/write carry the id and codes, never a path. A deletion that
// could not finish (a read-only folder, a crash) stays "deleting", is not
// served, and is carried on by the next delete() or the next open().
//
// Limits: one memory file is at most maxFileBytes (default 1 MiB). A bigger
// file on disk is reported and never read whole, so the in-memory catalog
// and every index hold at most that much per record.
//
// Logs and errors returned to callers carry error codes (EACCES, ENOSPC),
// never Node's message: it names the absolute path, and a path can be a
// file or folder name the owner typed.
//
// The journal is history, not truth. A journal line that cannot be appended
// after the change it records has landed does not turn that change into a
// failure: the line is kept in order in memory, health() reports
// "degraded", and every later call retries it first.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  NovaConflictError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaPermissionDeniedError,
  NovaUnavailableError,
  isNovaError,
  type NovaError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { MemoryDeletedEvent, MemoryWrittenEvent } from "@nova/contracts/events/base-events";
import type { EventEnvelope } from "@nova/contracts/events/envelope";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { MemoryIndexPort } from "@nova/contracts/ports/memory-index.port";
import type {
  MemoryFileProblem,
  MemoryListOptions,
  MemoryPort,
  MemoryRecordOptions,
  MemoryScanOptions,
  MemoryScanReport,
  MemoryScope,
  MemorySearchHit,
  MemorySearchQuery,
  MemorySummary,
  MemoryWriteInput,
} from "@nova/contracts/ports/memory.port";
import type { Actor, Namespace, Provenance, ServiceHealth } from "@nova/contracts/schemas/common";
import type { DeletedMemoryRecord, DeletionState, DeletionTarget, LiveMemoryRecord, MemoryEdit } from "@nova/contracts/schemas/memory-record";
import { hasFrontmatter, MAX_FRONTMATTER_BYTES, parseMemoryFile, serializeMemoryFile, sniffId, type ExtraKeys } from "./frontmatter.ts";
import { inNamespaces, words } from "./grep-index.ts";
import { Journal, type JournalValidator } from "./journal.ts";

type Validator<T> = (input: unknown) => Result<T, NovaError>;

export interface MemoryValidators {
  record: Validator<LiveMemoryRecord>;
  tombstone: Validator<DeletedMemoryRecord>;
  journal: JournalValidator;
}

export interface FileMemoryStoreOptions {
  root: string;
  /** Every derived index, by name. Each write/delete reaches all of them. */
  indexes: Record<string, MemoryIndexPort>;
  bus: EventBusPort;
  /** Schema validators, injected by the composition root. */
  validate: MemoryValidators;
  /** Journal shard and session for this store's entries. */
  journal: { device: string; agent: string; project: string; sessionId: string };
  now?: () => Date;
  log?: (line: string) => void;
  /** Largest memory file Nova writes or reads, in bytes. Default MAX_MEMORY_FILE_BYTES. */
  maxFileBytes?: number;
}

/** One memory file is at most 1 MiB: bigger writes are refused, bigger files on disk are reported, not read. */
export const MAX_MEMORY_FILE_BYTES = 1024 * 1024;

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Ids the hub API uses as route words (/api/memory/search, /api/memory/scan); no memory may take them. */
export const RESERVED_IDS: ReadonlySet<string> = new Set(["search", "scan"]);
const validId = (id: string) => ID.test(id) && !RESERVED_IDS.has(id);
const SHA256 = /^[0-9a-f]{64}$/;
/** A journal ref path (journal-entry.schema.json, JournalRef.path). */
const JOURNAL_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const LINK_PROBLEM = "a symbolic link: Nova never follows links, so nothing behind it is served, written or deleted";
const cannotRead = (code: string) =>
  `cannot be read (${code}); the memories in it are not served until it can be, and none of them is treated as deleted`;
const YEAR = /^\d{4}$/;
const MONTH = /^(0[1-9]|1[0-2])$/;
/**
 * A record's key: (namespace, id) as `<id>@<namespace with "/" as ".">`. Used
 * for every map and for the tombstone, .deleting and temp file names, so the
 * same id in two namespaces never shares anything.
 */
export const recordKey = (namespace: string, id: string) => `${id}@${namespace.replaceAll("/", ".")}`;
/** The (namespace, id) a key names, or null. */
export function parseRecordKey(key: string): { namespace: string; id: string } | null {
  const at = key.indexOf("@");
  if (at < 1) return null;
  const id = key.slice(0, at);
  const namespace = key.slice(at + 1).replaceAll(".", "/");
  return ID.test(id) && NAMESPACE.test(namespace) ? { namespace, id } : null;
}
/** A path in no namespace's folder: a file at the root, or under a top folder whose name is not a namespace (or a dot-folder). */
const TOP_NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const inNoNamespace = (rel: string) => !rel.includes("/") || !TOP_NAMESPACE.test(rel.slice(0, rel.indexOf("/")));
/** A Syncthing conflict copy of <id>.md: <id>.sync-conflict-<date>-<time>-<device>.md. */
const isSyncConflictOf = (name: string, id: string) => name.startsWith(`${id}.sync-conflict-`) && name.endsWith(".md");
/** Who a deletion is attributed to when the file was removed on disk rather than through the port. */
const REMOVED_ON_DISK: Actor = { kind: "owner", id: "file-removed-on-disk" };

interface FileEntry {
  rel: string;
  namespace: Namespace;
  /**
   * The memory's id: its frontmatter id, or, while the file cannot be parsed,
   * the id it held before, the record it is linked to (.links/), or the
   * known record its "id:" line names. "" for a file that holds no memory (a
   * note, a copy). A file with an id is that record's file (a deletion target).
   */
  id: string;
  sig: string;
  sha: string;
  record?: LiveMemoryRecord;
  extra: ExtraKeys;
  problem?: string;
  /** The namespace the file's own provenance names, when it parses and names one (a note or copy too). */
  provNs?: string;
  /** Its frontmatter could not be read (it does not parse, or the file is too big): it may be any memory's. */
  unparsed?: true;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const sigOf = (s: { ino: number; size: number; mtimeMs: number; ctimeMs: number }) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
/** A file's own identity (device, inode, birth time): kept by a rename and an edit in place, not by a new file at the path. */
const fileIdOf = (s: { dev: number; ino: number; birthtimeMs: number }) => `${s.dev}:${s.ino}:${Math.round(s.birthtimeMs)}`;
/** A function that lets the event loop run once every `n` calls, so a long scan never holds it (a /health call waits). */
const breather = (n = 16) => {
  let calls = 0;
  return async () => {
    if (++calls % n === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };
};
/** A file's content identity without its path or ctime, both of which a rename changes. */
const contentKey = (s: { dev: number; ino: number; size: number; mtimeMs: number }) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
/** The namespace a parsed file's provenance names, or null. */
const provenanceNamespace = (p: unknown): string | null => {
  const ns = p !== null && typeof p === "object" ? (p as { namespace?: unknown }).namespace : undefined;
  return typeof ns === "string" ? ns : null;
};

/** Namespace and id of a root-relative path in the layout, or null. */
export function parseLayout(rel: string): { namespace: string; id: string; path: string } | null {
  const seg = rel.split("/");
  if (seg.length < 4) return null;
  const [file, mm, yyyy] = [seg.at(-1)!, seg.at(-2)!, seg.at(-3)!];
  if (!file.endsWith(".md") || !YEAR.test(yyyy) || !MONTH.test(mm)) return null;
  const id = file.slice(0, -3);
  const namespace = seg.slice(0, -3).join("/");
  if (!validId(id) || !NAMESPACE.test(namespace)) return null;
  return { namespace, id, path: `${yyyy}/${mm}/${file}` };
}

/**
 * The namespace a file's folders say it is in, used for a file whose own
 * frontmatter cannot say (it cannot be parsed, or is not a memory): the
 * layout's namespace for <ns>/<yyyy>/<mm>/<file>, otherwise the folder it is
 * in when that is a namespace name. "" when there is none (a file at the root).
 */
export function folderNamespace(rel: string): string {
  const layout = parseLayout(rel);
  if (layout) return layout.namespace;
  const dir = rel.includes("/") ? dirname(rel) : "";
  return NAMESPACE.test(dir) ? dir : "";
}

/** A short excerpt of body around the first match of the query (literal first, then any word). */
export function excerpt(body: string, query: string, size = 200): string {
  const lower = body.toLowerCase();
  let at = query.trim() === "" ? -1 : lower.indexOf(query.trim().toLowerCase());
  if (at < 0) {
    for (const w of words(query)) {
      const i = lower.indexOf(w);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - Math.floor(size / 3));
  const text = body.slice(start, start + size).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "..." : ""}${text}${start + size < body.length ? "..." : ""}`;
}

const summary = (r: LiveMemoryRecord): MemorySummary => {
  const { body: _body, ...rest } = r;
  return rest;
};

type JournalRole = "owner" | "agent" | "system";
/** The journal role for a change made by an actor (the journal has no device or service role). */
const roleOf = (a: Actor | undefined): JournalRole => (a?.kind === "owner" ? "owner" : a?.kind === "agent" ? "agent" : "system");

/** Which memory a file's content holds; `parsed` is false when it has no frontmatter Nova can read (or is too big). */
interface Identity {
  id: string | null;
  ns: string | null;
  parsed: boolean;
  /** When it does not parse: the id its "id:" line names, read leniently (sniffId). */
  sniff?: string;
  /** The record key the file is linked to (.links/), by its file identity or its path. Not cached: links change. */
  linked?: string;
}

interface PendingJournalLine {
  namespace: Namespace;
  kind: string;
  id: string;
  rel?: string;
  role: JournalRole;
  at: Date;
}

export class FileMemoryStore implements MemoryPort {
  readonly #o: FileMemoryStoreOptions;
  readonly #journal: Journal;
  readonly #maxBytes: number;
  readonly #files = new Map<string, FileEntry>(); // by root-relative path
  readonly #byKey = new Map<string, string>(); // recordKey -> rel
  /** Which memory a file's content holds (frontmatter id, provenance namespace), by contentKey: finds a renamed file without re-reading it. */
  readonly #idCatalogue = new Map<string, Identity>();
  readonly #tombstones = new Map<string, DeletedMemoryRecord>(); // by recordKey
  /** Files that are not served and are no catalogued record's file (a hidden file of a deleted record, a bad tombstone), with the namespace their provenance names. */
  readonly #problems = new Map<string, MemoryFileProblem & { provNs?: string }>();
  /** Paths (folders or files) that exist but cannot be read, or are links: nothing under them is served or tombstoned. */
  readonly #unreadable = new Map<string, MemoryFileProblem>();
  /** Record keys whose tombstone file exists but cannot be read or parsed: kept hidden, never resurrected. */
  readonly #badTombstones = new Set<string>();
  /** Journal lines for changes that landed while the journal could not be appended to, oldest first. */
  readonly #journalBacklog: PendingJournalLine[] = [];
  /** Paths the store knew for a record when its deletion was asked for, by record key, until the deletion's "store" target confirms (also in .deleting/). */
  readonly #deletionPaths = new Map<string, string[]>();
  /** Records the journal has a line for (namespace, id), by record key: what Nova knew existed, even after its files are gone. */
  readonly #journalKnown = new Map<string, { namespace: Namespace; id: string }>();
  /** Which files are a record's, by record key: path -> file identity ("" when unknown). Kept in .links/<key>.json. */
  readonly #links = new Map<string, Map<string, string>>();
  readonly #linkByPath = new Map<string, string>(); // rel -> record key
  readonly #linkByFile = new Map<string, string>(); // file identity -> record key
  /** A link file could not be read: no record is taken for removed at open (one of its files may be the unlinked one). */
  #linksIncomplete = false;
  /** Records whose files are gone while a file in their namespace folder cannot be parsed (it may be theirs): not served, not tombstoned, reported. */
  readonly #heldMissing = new Map<string, { namespace: Namespace; id: string }>();
  #lock: Promise<unknown> = Promise.resolve();

  private constructor(options: FileMemoryStoreOptions) {
    this.#o = options;
    this.#maxBytes = options.maxFileBytes ?? MAX_MEMORY_FILE_BYTES;
    this.#journal = new Journal({ root: options.root, ...options.journal, validate: options.validate.journal, ...(options.now ? { now: options.now } : {}) });
  }

  /** Loads every file and tombstone, rebuilds every index from the files, and finishes interrupted deletions. */
  static async open(options: FileMemoryStoreOptions): Promise<FileMemoryStore> {
    const store = new FileMemoryStore(options);
    await mkdir(options.root, { recursive: true });
    // Every temp file is abandoned once no store is running: a write either
    // renamed its temp file into place or failed. Old content must not survive in them.
    await rm(join(options.root, ".tmp"), { recursive: true, force: true }).catch((e: unknown) => store.#log(`emptying .tmp failed: ${errorCode(e)}`));
    await mkdir(join(options.root, ".tmp"), { recursive: true });
    await store.#loadTombstones();
    await store.#loadDeletionPaths();
    await store.#loadLinks();
    // Before the files: a broken file is recognised as a known record's by the id its "id:" line names.
    await store.#loadJournalKnown();
    await store.#scan(null, false);
    const live = [...store.#files.values()].flatMap((f) => (f.record && !store.#blocked(f.rel) ? [f.record] : []));
    for (const [name, index] of Object.entries(options.indexes)) {
      const r = await index.rebuildFrom(live);
      if (!r.ok) store.#log(`index ${name}: rebuild failed: ${r.error.code}`);
    }
    await store.#settleVanished(null, false);
    for (const t of [...store.#tombstones.values()]) {
      if (t.deletion.state === "deleting") await store.#propagate(t);
    }
    // Counts only: a note's file name is the owner's text (scan() returns the paths to the owner).
    const notServed = store.#problems.size + [...store.#files.values()].filter((f) => f.problem).length;
    if (notServed > 0) store.#log(`not served: ${notServed} ${notServed === 1 ? "file" : "files"} (POST /api/memory/scan lists them)`);
    if (store.#unreadable.size > 0) store.#log(`${store.#unreadable.size} ${store.#unreadable.size === 1 ? "path" : "paths"} under the memory root cannot be read or are links; their memories are not served`);
    return store;
  }

  // ---- port -------------------------------------------------------------

  write(scope: MemoryScope, input: MemoryWriteInput): Promise<Result<LiveMemoryRecord>> {
    return this.#locked(() => this.#write(scope, input));
  }

  read(scope: MemoryScope, id: string, options: MemoryRecordOptions = {}): Promise<Result<LiveMemoryRecord>> {
    return this.#locked(async () => {
      const only = exactNamespace(scope, options.namespace);
      if (!only.ok) return only;
      const entry = await this.#find(scope, id, only.value);
      if (!entry) return err(notFound(id));
      const blocked = this.#blocked(entry.rel);
      if (blocked) return err(unreadableError(id, blocked));
      if (entry.problem || !entry.record) return err(fileProblemError(id));
      return ok(entry.record);
    });
  }

  list(scope: MemoryScope, options: MemoryListOptions = {}): Promise<Result<MemorySummary[]>> {
    return this.#locked(async () => {
      const ns = narrow(scope, options.namespace);
      if (!ns.ok) return ns;
      await this.#scan(ns.value, true);
      const limit = Math.min(Math.max(options.limit ?? 100, 0), 1000);
      const offset = Math.max(options.offset ?? 0, 0);
      const records = this.#live(ns.value).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1));
      return ok(records.slice(offset, offset + limit).map(summary));
    });
  }

  search(scope: MemoryScope, query: MemorySearchQuery): Promise<Result<MemorySearchHit[]>> {
    return this.#locked(async () => {
      if (typeof query.text !== "string") return err(new NovaInvalidInputError("search text is required", [{ path: "/text", message: "must be text" }]));
      const ns = narrow(scope, query.namespace);
      if (!ns.ok) return ns;
      await this.#scan(ns.value, true);
      const limit = Math.min(Math.max(query.limit ?? 20, 0), 200);
      const ranked = await this.#fuse(query.text, ns.value, limit);
      if (!ranked.ok) return ranked;
      const hits: MemorySearchHit[] = [];
      for (const { id, namespace, score } of ranked.value) {
        const key = recordKey(namespace, id);
        const rel = this.#byKey.get(key);
        const record = rel === undefined ? undefined : this.#files.get(rel)?.record;
        // The files decide: an index hit without a live, in-scope file is never served.
        if (!record || record.id !== id || record.namespace !== namespace || this.#hidden(key) || this.#blocked(rel!) || !inNamespaces(record.namespace, ns.value)) continue;
        hits.push({ record: summary(record), score, snippet: excerpt(record.body, query.text) });
        if (hits.length >= limit) break;
      }
      return ok(hits);
    });
  }

  delete(scope: MemoryScope, id: string, requestedBy: Actor, options: MemoryRecordOptions = {}): Promise<Result<DeletedMemoryRecord>> {
    return this.#locked(async () => {
      const only = exactNamespace(scope, options.namespace);
      if (!only.ok) return only;
      if (typeof id !== "string" || !validId(id)) return err(notFound(id));
      const reach = (ns: string) => inNamespaces(ns, scope.namespaces) && (only.value === undefined || ns === only.value);
      // Deletions asked for before, in the namespaces this call reaches (a retry returns or carries one on).
      const asked = [...this.#tombstones.values()].filter((t) => t.id === id && reach(t.namespace) && !removedOnDisk(t));
      // A live record (a memory removed only because its file vanished comes back here if its file did).
      const entry = await this.#find(scope, id, only.value);
      // A finished deletion is not a candidate next to a live record in another namespace (as for read, which serves that record).
      const open = entry ? asked.filter((t) => t.deletion.state !== "deleted") : asked;
      const namespaces = new Set([...open.map((t) => t.namespace), ...(entry ? [entry.namespace] : [])]);
      if (namespaces.size > 1) return err(ambiguous(id, [...namespaces]));
      if (entry) return this.#requestDeletion(entry.id, entry.namespace, requestedBy);
      const tomb = asked[0];
      if (tomb?.deletion.state === "deleting") return ok(await this.#propagate(tomb));
      if (tomb) {
        // A finished deletion whose files came back (an old backup, a sync tool, a copy put back by hand):
        // they stay hidden, and a delete asked for again removes them for real.
        const back = await this.#locate(tomb.id, [""], { copies: true, namespace: tomb.namespace }).catch(() => null);
        if (back && back.files.length > 0) return this.#requestDeletion(tomb.id, tomb.namespace, requestedBy);
        return ok(tomb);
      }
      // Removed only because its file vanished: this deletion is asked for, so it is real: it removes the
      // copies a vanished-file deletion leaves the owner.
      const vanished = [...this.#tombstones.values()].filter((t) => t.id === id && reach(t.namespace) && removedOnDisk(t));
      if (vanished.length > 1) return err(ambiguous(id, vanished.map((t) => t.namespace)));
      if (vanished[0]) return this.#requestDeletion(id, vanished[0].namespace, requestedBy);
      // Nothing Nova serves or tombstoned, but what the memory left may still be there: its main file was removed
      // while the hub was not running and a copy of it is left, or the journal knows it. A delete asked for removes them.
      const left = await this.#leftBehind(scope, id, reach, only.value);
      if (left.length > 1) return err(ambiguous(id, left));
      if (left[0] !== undefined) return this.#requestDeletion(id, left[0], requestedBy);
      return err(notFound(id));
    });
  }

  scan(scope: MemoryScope, options: MemoryScanOptions = {}): Promise<Result<MemoryScanReport>> {
    return this.#locked(async () => ok(await this.#scan(scope.namespaces, true, options.owner === true)));
  }

  async health(): Promise<ServiceHealth> {
    const pending = [...this.#tombstones.values()].filter((t) => t.deletion.state === "deleting").length;
    const notServed = [...this.#files.values()].filter((f) => f.problem).length + this.#problems.size;
    const live = [...this.#files.values()].filter((f) => f.record && !this.#hidden(recordKey(f.namespace, f.id)) && !this.#blocked(f.rel)).length;
    const backlog = this.#journalBacklog.length;
    const blocked = this.#unreadable.size;
    const badTombs = this.#badTombstones.size;
    const status = pending > 0 || backlog > 0 || blocked > 0 || badTombs > 0 ? "degraded" : "healthy";
    const parts = [`${live} records`];
    if (notServed > 0) parts.push(`${notServed} files not served (see scan)`);
    if (blocked > 0) parts.push(`${blocked} files or folders cannot be read or are symbolic links: their memories are not served and none is treated as deleted (see scan)`);
    if (badTombs > 0) parts.push(`${badTombs} deletion records cannot be read: those memories stay hidden (see scan)`);
    if (this.#heldMissing.size > 0) parts.push(`${this.#heldMissing.size} memories whose files are missing are not treated as deleted while a file in their folder cannot be parsed (see scan)`);
    if (pending > 0) parts.push(`${pending} deletions still propagating`);
    if (backlog > 0) parts.push(`${backlog} journal lines not written yet (the journal could not be appended to; retried on the next call)`);
    return { status, checkedAt: this.#now().toISOString(), message: parts.join("; ") };
  }

  // ---- write ------------------------------------------------------------

  async #write(scope: MemoryScope, input: MemoryWriteInput): Promise<Result<LiveMemoryRecord>> {
    const shape = checkWriteInput(input);
    if (!shape.ok) return shape;
    if (!inNamespaces(input.namespace, scope.namespaces)) {
      return err(new NovaPermissionDeniedError(`namespace "${input.namespace}" is outside this caller's namespaces`, { reason: "namespace", namespace: input.namespace }));
    }
    const prov = input.provenance as { namespace?: unknown } | null;
    if (prov === null || typeof prov !== "object" || prov.namespace !== input.namespace) {
      return err(new NovaInvalidInputError("provenance.namespace must be the namespace the memory is written to", [{ path: "/provenance/namespace", message: `must be "${input.namespace}"` }]));
    }

    let rel: string;
    let id: string;
    let extra: ExtraKeys = [];
    let prior: LiveMemoryRecord | undefined;
    const now = this.#now();
    if (input.id !== undefined) {
      const entry = await this.#find(scope, input.id, input.namespace);
      if (!entry) {
        const elsewhere = this.#candidates(input.id, (ns) => inNamespaces(ns, scope.namespaces));
        if (elsewhere.length > 0) {
          return err(new NovaConflictError(`memory ${input.id} is not in namespace "${input.namespace}" (it is in ${elsewhere.map((e) => `"${e.namespace}"`).join(", ")}); moving a memory to another namespace is not supported`));
        }
        return err(notFound(input.id));
      }
      const blocked = this.#blocked(entry.rel);
      if (blocked) return err(unreadableError(input.id, blocked));
      // Its provenance and extra frontmatter cannot be read, so an update would replace or drop them.
      if (entry.problem || !entry.record) return err(fileProblemError(input.id, "; fix it by hand first, then update it"));
      if (input.expectedContentSha256 !== undefined && input.expectedContentSha256 !== entry.sha) {
        return err(new NovaConflictError(`memory ${input.id} has changed since it was read (its file was edited); read it again and retry`));
      }
      ({ rel, id } = entry);
      extra = entry.extra;
      prior = entry.record;
    } else {
      id = `m-${now.getTime().toString(36)}-${randomBytes(5).toString("hex")}`;
      rel = `${input.namespace}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${id}.md`;
    }

    // An update merges: what the input leaves out is kept unless cleared.
    // Provenance (where and when the memory came from) is kept; the edit is recorded in lastEdit.
    const clear = new Set(prior ? (input.clear ?? []) : []);
    const keep = <T>(given: T | undefined, field: "title" | "tags", old: T | undefined): T | undefined => (given !== undefined ? given : clear.has(field) ? undefined : old);
    const title = keep(input.title, "title", prior?.title);
    const tags = keep(input.tags, "tags", prior?.tags);
    let provenance: Provenance = input.provenance;
    let lastEdit: MemoryEdit | undefined;
    type MemoryEditField = NonNullable<MemoryEdit["fields"]>[number];
    if (prior) {
      const { observedAt: priorObserved, ...origin } = prior.provenance;
      const observedAt = input.provenance.observedAt ?? (clear.has("observedAt") ? undefined : priorObserved);
      provenance = { ...origin, ...(observedAt !== undefined ? { observedAt } : {}) };
    }
    // One line-ending form, so the record written and the record read back are the same.
    const body = input.body.replace(/\r\n/g, "\n");
    if (prior) {
      // Which fields this edit changed: a changed observedAt is the editor's claim, not the provenance author's.
      const changed: MemoryEditField[] = [];
      if (body !== prior.body) changed.push("body");
      if ((title || undefined) !== prior.title) changed.push("title");
      if (JSON.stringify(tags?.length ? tags : undefined) !== JSON.stringify(prior.tags)) changed.push("tags");
      if (provenance.observedAt !== prior.provenance.observedAt) changed.push("observedAt");
      lastEdit = { at: now.toISOString(), author: input.provenance.author, source: input.provenance.source, fields: changed };
    }

    const fields = {
      ...(title !== undefined && title !== "" ? { title } : {}),
      ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
      provenance,
      ...(lastEdit !== undefined ? { lastEdit } : {}),
      body,
    };
    const text = serializeMemoryFile({ id, ...fields, extra });
    if (Buffer.byteLength(text, "utf8") > this.#maxBytes) {
      return err(new NovaInvalidInputError(`a memory file is at most ${sizeName(this.#maxBytes)}`, [{ path: "/body", message: `the memory file would be larger than ${sizeName(this.#maxBytes)}` }]));
    }
    const candidate = this.#record(rel, id, input.namespace, text, fields, now);
    candidate.updatedAt = laterOf(now, input.provenance.createdAt);
    const valid = this.#o.validate.record(candidate);
    if (!valid.ok) return err(valid.error);

    // Nothing has changed until this rename lands; if it fails, the old file
    // stays, the temp file is removed, and the caller hears the failure.
    const abs = join(this.#o.root, rel);
    // The file's mtime is this write's clock reading, so updatedAt read back after a restart is the same.
    await this.#atomicWrite(rel, text, recordKey(input.namespace, id), now);
    // From here on the write has landed: it is reported as done whatever
    // happens to the index, the journal or the bus (each is repaired or logged).
    const st = await stat(abs).catch(() => null);
    const record: LiveMemoryRecord = candidate;
    const entry: FileEntry = { rel, namespace: input.namespace, id, sig: st ? sigOf(st) : "", sha: record.contentSha256!, record, extra, provNs: input.namespace };
    this.#files.set(rel, entry);
    this.#byKey.set(recordKey(input.namespace, id), rel);
    if (st) await this.#link(recordKey(input.namespace, id), rel, st);
    await this.#indexUpsert(record);
    await this.#journalLine(record.namespace, "memory.written", id, rel, roleOf(input.provenance.author));
    await this.#publishWritten(record);
    return ok(record);
  }

  #record(rel: string, id: string, namespace: string, text: string, f: { title?: string | undefined; tags?: string[] | undefined; body: string; provenance: unknown; lastEdit?: unknown }, mtime: Date): LiveMemoryRecord {
    return {
      id,
      namespace,
      path: rel.slice(namespace.length + 1),
      ...(f.title !== undefined && f.title !== "" ? { title: f.title } : {}),
      body: f.body,
      ...(f.tags !== undefined && f.tags.length > 0 ? { tags: f.tags } : {}),
      contentSha256: sha256(text),
      provenance: f.provenance as LiveMemoryRecord["provenance"],
      ...(f.lastEdit !== undefined ? { lastEdit: f.lastEdit as MemoryEdit } : {}),
      updatedAt: laterOf(mtime, (f.provenance as { createdAt?: unknown } | null)?.createdAt),
      deletion: { state: "active" },
    };
  }

  /**
   * The catalog entry for a live, in-scope record with this id. An id not in
   * the catalog yet (a file added, moved or renamed by hand, no scan since)
   * is looked for by its frontmatter id in the scope's folders, and so is one
   * removed only because its file vanished (it comes back if its file did).
   * A record whose deletion was asked for is never found. A record's
   * namespace is its provenance's: a file in another namespace's folder is
   * not that namespace's. `only` narrows to exactly one namespace. More than
   * one record with the id in reach is NovaConflictError (ids are per
   * namespace; the caller names one). An entry under an unreadable path is
   * returned (callers check #blocked): it exists, it just cannot be read
   * right now. An id not found while a folder in the scope could not be
   * searched is NovaUnavailableError, not "not found".
   */
  async #find(scope: MemoryScope, id: string, only?: Namespace): Promise<FileEntry | undefined> {
    if (typeof id !== "string" || !validId(id)) return undefined;
    const reach = (ns: string) => inNamespaces(ns, scope.namespaces) && (only === undefined || ns === only);
    for (const rel of [...this.#byKey.values()]) {
      const f = this.#files.get(rel);
      // A vanished file is followed to where it moved, or becomes a deletion.
      if (f && f.id === id && reach(f.namespace)) await this.#refreshFile(rel, true, scope.namespaces);
    }
    let found = this.#candidates(id, reach);
    if (found.length === 0) {
      const located = await this.#locate(id, only !== undefined ? [only] : topmost(scope.namespaces));
      for (const rel of located.files) await this.#refreshFile(rel, true, scope.namespaces);
      found = this.#candidates(id, reach);
      // A record being (or already) deleted is simply not found: its file may well sit in the folder that cannot be read.
      const tombstoned = [...this.#tombstones.values()].some((t) => t.id === id && reach(t.namespace));
      if (found.length === 0 && located.unreadable.length > 0 && !tombstoned) {
        throw new NovaUnavailableError(`memory ${id} was not found, but ${located.unreadable.length} folder(s) in these namespaces cannot be read, so it may be in one of them (see scan)`);
      }
    }
    if (found.length > 1) throw ambiguous(id, found.map((f) => f.namespace));
    return found[0];
  }

  /** Catalogued, not hidden records with this id whose namespace `reach` accepts. */
  #candidates(id: string, reach: (ns: string) => boolean): FileEntry[] {
    const out: FileEntry[] = [];
    for (const [key, rel] of this.#byKey) {
      const f = this.#files.get(rel);
      if (f && f.id === id && reach(f.namespace) && !this.#hidden(key)) out.push(f);
    }
    return out;
  }

  // ---- deletion ---------------------------------------------------------

  async #requestDeletion(id: string, namespace: Namespace, requestedBy: Actor): Promise<Result<DeletedMemoryRecord>> {
    const key = recordKey(namespace, id);
    const tomb: DeletedMemoryRecord = {
      id,
      namespace,
      deletion: { state: "deleting", requestedAt: this.#now().toISOString(), requestedBy, pending: ["store", "index"] },
    };
    const valid = this.#o.validate.tombstone(tomb);
    if (!valid.ok) return err(valid.error);
    // Every path the store knows for the record is a deletion target, kept on disk before anything is
    // forgotten: a file renamed by hand whose frontmatter no longer says its id is found by nothing else.
    await this.#saveDeletionPaths(key, this.#knownPaths(namespace, id));
    await this.#saveTombstone(valid.value);
    // From the tombstone on, the record is gone for readers; the files are found again by id and by the paths kept.
    this.#forget(namespace, id);
    await this.#journalLine(namespace, "memory.delete-requested", id, undefined, roleOf(requestedBy));
    return ok(await this.#propagate(valid.value));
  }

  /** Every root-relative path the catalog links to a record, with those an unfinished deletion of it already kept. */
  #knownPaths(namespace: Namespace, id: string): string[] {
    const key = recordKey(namespace, id);
    const paths = new Set([...(this.#deletionPaths.get(key) ?? []), ...(this.#links.get(key)?.keys() ?? [])]);
    for (const f of this.#files.values()) if (f.id === id && f.namespace === namespace) paths.add(f.rel);
    const rel = this.#byKey.get(key);
    if (rel !== undefined) paths.add(rel);
    return [...paths].sort();
  }

  /** Keeps a deletion's known paths in .deleting/<key>.json (paths only, never content); none: the file is removed. */
  async #saveDeletionPaths(key: string, paths: string[]): Promise<void> {
    if (paths.length === 0) {
      await rm(join(this.#o.root, ".deleting", `${key}.json`), { force: true });
      this.#deletionPaths.delete(key);
      return;
    }
    await this.#atomicWrite(`.deleting/${key}.json`, `${JSON.stringify({ key, paths })}\n`, key);
    this.#deletionPaths.set(key, paths);
  }

  /**
   * Loads the known paths of unfinished deletions. A file that cannot be read
   * stops open(), as for .tombstones/: without it a file renamed by hand
   * could outlive the deletion asked for. A file for a deletion that is not
   * pending any more is removed.
   */
  async #loadDeletionPaths(): Promise<void> {
    const dir = join(this.#o.root, ".deleting");
    const where = await pathState(this.#o.root, ".deleting");
    if (where.kind === "missing") return;
    const fail = (code: string) =>
      new NovaUnavailableError(`the unfinished deletions in .deleting cannot be read (${code}); the memory store does not start, because a deletion asked for could otherwise leave a file behind. Fix the folder and restart.`);
    if (where.kind !== "ok") throw fail(where.kind === "link" ? "ELOOP" : where.code);
    const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => Promise.reject(fail(e.code ?? "error")));
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const key = name.slice(0, -".json".length);
      if (parseRecordKey(key) === null) continue;
      const tomb = this.#tombstones.get(key);
      if (!tomb || tomb.deletion.state !== "deleting" || !tomb.deletion.pending.includes("store")) {
        await rm(join(dir, name), { force: true }).catch((e: unknown) => this.#log(`removing a finished deletion's path list failed: ${errorCode(e)}`));
        continue;
      }
      const bytes = await readCapped(join(dir, name), 1024 * 1024).catch((e: NodeJS.ErrnoException) => Promise.reject(fail(e.code ?? "error")));
      let paths: unknown;
      try {
        paths = bytes === null ? null : (JSON.parse(bytes.toString("utf8")) as { paths?: unknown }).paths;
      } catch {
        paths = null;
      }
      if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !safeRel(p))) throw fail("not a list of paths");
      this.#deletionPaths.set(key, paths as string[]);
    }
  }

  /** Drops every catalog entry for a record (the files on disk are not touched). */
  #forget(namespace: Namespace, id: string): void {
    for (const f of [...this.#files.values()]) if (f.id === id && f.namespace === namespace) this.#files.delete(f.rel);
    this.#byKey.delete(recordKey(namespace, id));
  }

  /**
   * Carries a deletion to every target still pending; completes it when none
   * is left. A target leaves `pending` only once it has confirmed: the store
   * when no file and no temp file for the id is found any more, an index when
   * its remove() answered ok. memory.deleted is published once, on completion.
   */
  async #propagate(tomb: DeletedMemoryRecord): Promise<DeletedMemoryRecord> {
    const pending = new Set<DeletionTarget>(tomb.deletion.pending);
    const id = tomb.id;
    if (pending.has("store")) {
      if (await this.#removeStoreCopies(tomb)) pending.delete("store");
    } else {
      await this.#sweepTemp(recordKey(tomb.namespace, id));
    }
    if (pending.has("index")) {
      let all = true;
      for (const [name, index] of Object.entries(this.#o.indexes)) {
        const r = await index.remove(id, tomb.namespace).catch((e: unknown) => err(new NovaUnavailableError(errorCode(e))));
        if (!r.ok) {
          all = false;
          this.#log(`deletion of ${id}: index ${name} did not confirm: ${r.error.code}`);
        }
      }
      if (all) pending.delete("index");
    }
    const base = { requestedAt: tomb.deletion.requestedAt, requestedBy: tomb.deletion.requestedBy };
    const [first, ...rest] = [...pending];
    const deletion: DeletionState =
      first === undefined
        ? { state: "deleted", ...base, completedAt: this.#now().toISOString(), pending: [] }
        : { state: "deleting", ...base, pending: [first, ...rest] };
    const next: DeletedMemoryRecord = { id, namespace: tomb.namespace, deletion };
    if (deletion.state === "deleting" && sameTargets(tomb.deletion.pending, deletion.pending)) {
      return tomb; // nothing moved; the tombstone on disk already says so
    }
    await this.#saveTombstone(next);
    if (deletion.state === "deleted") {
      await this.#journalLine(tomb.namespace, "memory.deleted", id);
      await this.#publish({ ...this.#envelope(tomb.namespace), type: "memory.deleted", payload: { recordId: id, state: "deleted" } });
    }
    return next;
  }

  /**
   * Removes every file of the record in its namespace folder (wherever it
   * sits, whether the catalog knows it or not; see #locate for which files
   * are the record's), every path the store had linked to it, and every temp
   * file for it, then looks again. True only when nothing is left.
   */
  async #removeStoreCopies(tomb: DeletedMemoryRecord): Promise<boolean> {
    const id = tomb.id;
    const ns = tomb.namespace;
    const key = recordKey(ns, id);
    if (removedOnDisk(tomb)) {
      // The owner (or a sync peer) removed the file; Nova removes nothing more. Copies stay theirs.
      this.#forget(ns, id);
      return (await this.#sweepTemp(key)) === 0 && (await this.#dropLinks(key));
    }
    let found: Located;
    try {
      found = await this.#locate(id, [""], { copies: true, namespace: ns });
    } catch (e) {
      this.#log(`deletion of ${id}: looking for its files failed: ${errorCode(e)}`);
      return false;
    }
    // The paths the store knew for the record when its deletion was asked for: removed unless the file there now holds another memory.
    const known: string[] = [];
    for (const rel of this.#deletionPaths.get(key) ?? []) {
      if (found.files.includes(rel)) continue;
      const where = await pathState(this.#o.root, rel);
      if (where.kind === "missing") continue;
      if (where.kind === "ok") {
        const who = await this.#identify(rel);
        if (!("code" in who) && holdsAnother(who, ns, id)) continue;
      }
      known.push(rel);
    }
    let failed = 0;
    for (const rel of [...found.files, ...known]) {
      // walk() never goes through a link; this re-check covers a folder swapped for one since.
      const where = await pathState(this.#o.root, rel);
      if (where.kind !== "ok") {
        failed++;
        this.#log(`deletion of ${id}: a path changed while it was being deleted (${where.kind === "error" ? where.code : where.kind})`);
        continue;
      }
      try {
        await rm(join(this.#o.root, rel), { force: true });
        this.#files.delete(rel);
        this.#problems.delete(rel);
      } catch (e) {
        failed++;
        // The code only: Node's message names the path, and a path can be a name the owner typed.
        this.#log(`deletion of ${id}: removing a file failed: ${errorCode(e)}`);
      }
    }
    this.#forget(ns, id);
    const tempsLeft = await this.#sweepTemp(key);
    const left = await this.#locate(id, [""], { copies: true, namespace: ns }).catch(() => null);
    if (left && left.unreadable.length > 0) {
      this.#log(`deletion of ${id}: ${left.unreadable.length} folder(s) in its namespace cannot be read (${[...new Set(left.unreadable.map((u) => u.code))].join(", ")}); it stays pending`);
    }
    let done = left !== null && left.files.length === 0 && left.unreadable.length === 0 && tempsLeft === 0 && failed === 0;
    if (done) {
      for (const rel of known) if ((await pathState(this.#o.root, rel)).kind !== "missing") done = false;
    }
    if (done) {
      try {
        await this.#saveDeletionPaths(key, []);
      } catch (e) {
        this.#log(`deletion of ${id}: removing its path list failed: ${errorCode(e)}`);
        done = false;
      }
    }
    if (done) done = await this.#dropLinks(key);
    if (done) {
      for (const k of [...this.#unreadable.keys()]) if (k.startsWith(`${ns}/`) && k.endsWith(`/${id}.md`)) this.#unreadable.delete(k);
    }
    return done;
  }

  /** Removes the temp files for a record (named <key>.<random>.tmp); returns how many could not be removed. */
  async #sweepTemp(key: string): Promise<number> {
    const dir = join(this.#o.root, ".tmp");
    const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e))).catch(() => null);
    if (names === null) return 1;
    let left = 0;
    for (const name of names) {
      if (!name.startsWith(`${key}.`)) continue;
      await rm(join(dir, name), { force: true }).catch((e: unknown) => {
        left++;
        this.#log(`deletion of ${parseRecordKey(key)?.id ?? "a memory"}: removing a temp file failed: ${errorCode(e)}`);
      });
    }
    return left;
  }

  async #saveTombstone(t: DeletedMemoryRecord): Promise<void> {
    const key = recordKey(t.namespace, t.id);
    await this.#atomicWrite(`.tombstones/${key}.json`, `${JSON.stringify(t, null, 2)}\n`, key);
    this.#tombstones.set(key, t);
    this.#badTombstones.delete(key);
  }

  /**
   * Loads every tombstone. A folder that exists but cannot be read stops
   * open(): without it, deleted records whose files came back would be
   * served again. One tombstone that cannot be read or parsed keeps its
   * record hidden (the file name, <key>.json, says which) and is reported.
   */
  async #loadTombstones(): Promise<void> {
    const dir = join(this.#o.root, ".tombstones");
    const where = await pathState(this.#o.root, ".tombstones");
    if (where.kind === "missing") return;
    let names: string[];
    try {
      if (where.kind !== "ok") throw Object.assign(new Error(where.kind === "link" ? "a symbolic link" : where.code), { code: where.kind === "link" ? "ELOOP" : where.code });
      names = await readdir(dir);
    } catch (e) {
      throw new NovaUnavailableError(
        `the deletion records in .tombstones cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}); the memory store does not start, because memories deleted earlier could otherwise be served again. Fix the folder's permissions and restart.`,
      );
    }
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const rel = `.tombstones/${name}`;
      const stem = name.slice(0, -".json".length);
      const bad = (problem: string) => {
        this.#problems.set(rel, { file: rel, problem });
        if (parseRecordKey(stem) !== null) this.#badTombstones.add(stem);
      };
      const bytes = await readCapped(join(dir, name), 64 * 1024).catch(() => null);
      if (bytes === null) {
        bad("tombstone cannot be read or is too large; the memory it names stays hidden until it can be read");
        continue;
      }
      try {
        const v = this.#o.validate.tombstone(JSON.parse(bytes.toString("utf8")));
        if (v.ok && recordKey(v.value.namespace, v.value.id) === stem) this.#tombstones.set(stem, v.value);
        else if (v.ok) bad("tombstone names another memory than its file name says; the memory its name says stays hidden");
        else bad(`tombstone does not match its schema at ${issuePaths(v.error)}; the memory it names stays hidden`);
      } catch {
        bad("tombstone is not valid JSON; the memory it names stays hidden");
      }
    }
    for (const key of this.#tombstones.keys()) this.#badTombstones.delete(key);
  }

  // ---- scanning ---------------------------------------------------------

  /**
   * Brings the catalog and indexes in line with the files under the given
   * namespaces (null: everything) and reports what is not served.
   *
   * A file is reported only to a caller whose namespaces hold the folder it
   * is in and, when its frontmatter names a namespace (or it is a known
   * record's file), that namespace too: a misfiled file is reported only to
   * a caller who can see both, and its name never reaches anyone else. Files
   * in no namespace's folder (at the root, or in a top folder whose name is
   * not a namespace) are looked at and reported only for the owner (`owner`).
   */
  async #scan(namespaces: Namespace[] | null, announce: boolean, owner = false): Promise<MemoryScanReport> {
    const report: MemoryScanReport = { files: 0, changed: [], removed: [], problems: [] };
    const dirs = namespaces === null ? [""] : topmost(namespaces);
    const inArea = (ns: string) => namespaces === null || inNamespaces(ns, namespaces);
    const within = (k: string) => dirs.some((d) => d === "" || k === d || k.startsWith(`${d}/`));
    const strays = owner && namespaces !== null;
    const outside = (k: string) => strays && inNoNamespace(k);
    /** Whether this caller may see a file: its folder, and the namespace it names (if any). */
    const visible = (rel: string, named: string | undefined) => outside(rel) || (within(rel) && (named === undefined || inArea(named)));
    // Problems with files in the scanned folders are found afresh; tombstone problems (".tombstones/...") stay.
    for (const k of [...this.#problems.keys()]) if (!k.startsWith(".") && (within(k) || outside(k))) this.#problems.delete(k);
    for (const k of [...this.#unreadable.keys()]) if (within(k) || outside(k)) this.#unreadable.delete(k);

    const seen = new Set<string>();
    const breathe = breather();
    const look = async (rel: string, area: Namespace[] | null) => {
      if (!rel.endsWith(".md")) return;
      seen.add(rel);
      await breathe();
      // A file whose memory is another namespace's (a parent's file inside a child's folder) is left to that namespace's scans.
      const changed = await this.#refreshFile(rel, announce, area);
      const now = this.#files.get(rel);
      if (now ? inArea(now.namespace) || outside(rel) : this.#problems.has(rel) && visible(rel, this.#problems.get(rel)?.provNs)) report.files++;
      if (changed && now?.record && inArea(now.namespace)) report.changed.push(now.id);
    };
    for (const dir of [...dirs, ...(strays ? await this.#strayTops() : [])]) {
      const { files, links, unreadable } = await walk(this.#o.root, dir);
      // A link or an unreadable folder blocks what is behind it: not served, never taken for a deletion.
      for (const rel of links) this.#unreadable.set(rel, { file: rel, problem: LINK_PROBLEM });
      for (const u of unreadable) this.#unreadable.set(u.dir, { file: u.dir, problem: `this ${u.dir === dir ? "namespace folder" : "folder"} ${cannotRead(u.code)}` });
      // A file in no namespace's folder is no caller's record: looked at as a whole-root scan would.
      for (const rel of files) await look(rel, inNoNamespace(rel) ? null : namespaces);
    }
    for (const entry of [...this.#files.values()]) {
      if (seen.has(entry.rel) || this.#files.get(entry.rel) !== entry) continue;
      if (outside(entry.rel)) {
        await this.#refreshFile(entry.rel, announce, null);
        continue;
      }
      if (!inArea(entry.namespace)) continue;
      if (this.#blocked(entry.rel)) continue; // could not look: not gone
      if (!within(entry.rel)) {
        // A file of these namespaces outside their folders (misfiled): looked at where it is.
        await this.#refreshFile(entry.rel, announce, namespaces);
        continue;
      }
      // Gone from its path: moved by hand (followed), or removed by hand or by a sync peer (a deletion).
      if (await this.#fileGone(entry)) report.removed.push(entry.id);
    }
    // Records held back because a file in their folder could not be parsed: settled once it can be (or is gone).
    if (announce) report.removed.push(...(await this.#settleVanished(namespaces, true)));
    for (const f of this.#files.values()) {
      if (!f.problem) continue;
      // A record's file is that record's namespace's; a note or copy is its folder's (and its provenance's, if it names one).
      if (f.id !== "" && !inArea(f.namespace) && !outside(f.rel)) continue;
      if (visible(f.rel, f.provNs)) report.problems.push({ file: f.rel, problem: f.problem });
    }
    for (const p of this.#problems.values()) if (visible(p.file, p.provNs)) report.problems.push({ file: p.file, problem: p.problem });
    for (const [k, p] of this.#unreadable) if (within(k) || outside(k)) report.problems.push(p);
    for (const h of this.#heldMissing.values()) {
      if (inArea(h.namespace) && within(h.namespace)) {
        report.problems.push({
          file: h.namespace,
          problem: `the file of memory ${h.id} is missing, and a file in this folder cannot be parsed (it may be that memory's file); the memory is not served, and not treated as deleted until that file can be read`,
        });
      }
    }
    return report;
  }

  /** Top-level entries of the root that are in no namespace's folder (files at the root, folders not named as a namespace). */
  async #strayTops(): Promise<string[]> {
    const entries = await readdir(this.#o.root, { withFileTypes: true }).catch(() => [] as Dirent[]);
    const out: string[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      // A folder named like a namespace is that namespace's (scanned for its callers), never a stray.
      if (e.isDirectory() || e.isSymbolicLink()) {
        if (!TOP_NAMESPACE.test(e.name)) out.push(e.name);
      } else if (e.isFile() && e.name.endsWith(".md")) out.push(e.name);
    }
    return out.sort();
  }

  /**
   * Re-reads one file if its stat moved. Returns true when it became a new or
   * changed live record (or a record brought back, see #revive).
   *
   * A memory is the id in its frontmatter, whatever the file is named: a
   * file renamed by hand ("Dell tailnet.md") is the same memory. A file
   * named <id>.<anything>.md that holds that id is a copy (a backup, a sync
   * conflict copy): kept, reported, never served. A .md file with no memory
   * id is a note: reported, never served.
   *
   * `area` is the caller's namespaces (null: all). A file whose memory
   * belongs to a namespace outside them is left alone: not catalogued,
   * re-indexed, journaled or announced for this caller.
   */
  async #refreshFile(rel: string, announce = true, area: Namespace[] | null = null): Promise<boolean> {
    const mine = (ns: string) => area === null || inNamespaces(ns, area);
    const guess = folderNamespace(rel);
    const name = basename(rel);
    const abs = join(this.#o.root, rel);
    const prev = this.#files.get(rel);
    if (prev && !mine(prev.namespace)) return false;
    const where = await pathState(this.#o.root, rel);
    if (where.kind === "missing") {
      // ENOENT, and only ENOENT, means the file is gone.
      this.#unreadable.delete(rel);
      if (prev) await this.#fileGone(prev);
      return false;
    }
    if (where.kind === "error") {
      this.#unreadable.set(where.rel, { file: where.rel, problem: cannotRead(where.code) });
      return false;
    }
    if (where.kind === "link") {
      this.#unreadable.set(where.rel, { file: where.rel, problem: LINK_PROBLEM });
      return false;
    }
    // Readable all the way down: whatever blocked this path before does not any more.
    for (const k of [...this.#unreadable.keys()]) if (rel === k || rel.startsWith(`${k}/`)) this.#unreadable.delete(k);
    const st = where.st;
    const sig = sigOf(st);
    if (prev && prev.sig === sig) return false;

    // Who the file is, until its frontmatter says: the record it held before, else the record it is linked
    // to (.links/: by its file identity, which a rename keeps, or its path). Its name says nothing: a note
    // named <id>.md, even at Nova's own layout path, is a note.
    const linked = prev?.id ? null : this.#linkedTo(rel, st);
    const from = prev?.id ? prev : linked;
    let id = from?.id ?? "";
    let ns = from?.namespace ?? guess;
    /** The namespace the file's provenance names, once it is read (a note's or copy's too). */
    let provNs: string | null = null;
    const named = () => (provNs !== null ? { provNs } : {});
    const fail = async (problem: string, sha = "", unparsed = false): Promise<false> => {
      if (prev?.record) await this.#indexRemove(prev.namespace, prev.id);
      if (prev?.record && announce) await this.#journalLine(prev.namespace, "memory.unreadable", prev.id, rel);
      this.#files.set(rel, { rel, namespace: ns, id, sig, sha, extra: [], problem, ...named(), ...(unparsed ? { unparsed: true as const } : {}) });
      if (id !== "") {
        if (!this.#byKey.has(recordKey(ns, id))) this.#byKey.set(recordKey(ns, id), rel);
        await this.#link(recordKey(ns, id), rel, st);
      }
      return false;
    };
    /** A broken file whose "id:" line names a record Nova knows in the folder's namespace is that record's file. */
    const recognise = (head: string) => {
      if (id !== "") return;
      const known = this.#sniffOwner(rel, sniffId(head));
      if (known) ({ id, namespace: ns } = known);
    };
    if (!mine(ns)) return false;
    if (!st.isFile()) return fail("not a regular file");
    const tooBig = `larger than ${sizeName(this.#maxBytes)}, the limit for one memory; not read`;
    if (st.size > this.#maxBytes) {
      recognise((await readHead(abs, MAX_FRONTMATTER_BYTES + 16).catch(() => null))?.toString("utf8") ?? "");
      return mine(ns) ? fail(tooBig, "", true) : false;
    }
    let bytes: Buffer | null;
    try {
      bytes = await readCapped(abs, this.#maxBytes);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      if (code === "ENOENT") {
        if (prev) await this.#fileGone(prev);
        return false;
      }
      // Exists but cannot be read: blocked, not gone, and its last good record is not served meanwhile.
      this.#unreadable.set(rel, { file: rel, problem: code === "ELOOP" ? LINK_PROBLEM : cannotRead(code) });
      return false;
    }
    if (bytes === null) {
      recognise((await readHead(abs, MAX_FRONTMATTER_BYTES + 16).catch(() => null))?.toString("utf8") ?? "");
      return mine(ns) ? fail(tooBig, "", true) : false;
    }
    const sha = sha256(bytes);
    if (prev && prev.sha === sha && !prev.problem) {
      prev.sig = sig;
      return false;
    }

    const text = bytes.toString("utf8");
    const parsed = parseMemoryFile(text);
    const fid = parsed.ok && typeof parsed.file.id === "string" ? parsed.file.id : null;
    provNs = parsed.ok ? provenanceNamespace(parsed.file.provenance) : null;
    const sniffed = parsed.ok ? null : sniffId(text);
    this.#remember(st, { id: fid, ns: provNs, parsed: parsed.ok, ...(sniffed !== null ? { sniff: sniffed } : {}) });
    // A memory's file whose frontmatter id was removed or made invalid by hand is still that memory's file, with a problem.
    const lostId = parsed.ok && !(fid !== null && validId(fid)) && from != null && from.id !== "" && !RESERVED_IDS.has(fid ?? "");
    if (parsed.ok && !lostId) id = fid !== null && validId(fid) ? fid : "";
    if (!parsed.ok) recognise(text);
    /** Its frontmatter is there but cannot be read: it may be any memory's (a file with no frontmatter is a note). */
    const unparsed = !parsed.ok && hasFrontmatter(text);
    // The record's namespace is the one its provenance names (a child namespace's folder lies inside its parent's).
    if (provNs !== null) ns = provNs;
    if (!mine(ns)) {
      // It was this caller's and now names another namespace: that namespace's scan picks it up.
      if (prev) {
        if (prev.record) await this.#indexRemove(prev.namespace, prev.id);
        this.#files.delete(rel);
        if (this.#byKey.get(recordKey(prev.namespace, prev.id)) === rel) this.#byKey.delete(recordKey(prev.namespace, prev.id));
      }
      return false;
    }
    // The file at this path is no longer the memory it was (its id or namespace was changed by hand): that memory's file is gone from here.
    if (prev?.record && (prev.id !== id || prev.namespace !== ns)) await this.#fileGone(prev);

    const note = async (problem: string): Promise<false> => {
      this.#files.set(rel, { rel, namespace: guess, id: "", sig, sha, extra: [], problem, ...named(), ...(unparsed ? { unparsed: true as const } : {}) });
      // No longer any record's file (it holds no memory id now, or is a copy).
      const was = this.#linkByPath.get(rel);
      if (was !== undefined) await this.#unlinkPath(was, rel);
      return false;
    };
    if (id === "") {
      const stem = name.slice(0, -".md".length);
      if (RESERVED_IDS.has(fid ?? stem)) {
        return note(`the name "${fid ?? stem}" is reserved by the hub API (/api/memory/${fid ?? stem}), so no memory can use it as its id; give it another id`);
      }
      if (parsed.ok) return note('its frontmatter id is not a memory id (letters, digits, "-" and "_", at most 128), so it is not served');
      return note(`not a memory, so not served: ${parsed.problem}`);
    }
    if (name !== `${id}.md` && name.startsWith(`${id}.`)) {
      return note("a copy of a memory (named <id>.<anything>.md, e.g. a backup or a sync conflict copy): kept as it is, not served");
    }

    let problem: string | undefined;
    let record: LiveMemoryRecord | undefined;
    if (!parsed.ok) problem = parsed.problem;
    else if (lostId) problem = 'its frontmatter id is missing or is not a memory id (letters, digits, "-" and "_", at most 128); it is kept as the memory it was, not served, until the id is fixed';
    else if (provNs === null || !NAMESPACE.test(provNs) || !rel.startsWith(`${provNs}/`)) {
      problem = "the namespace its provenance names is not a folder this file is in (a memory file stays inside its namespace's folder)";
    } else {
      record = this.#record(rel, id, provNs, text, parsed.file, st.mtime);
      record.contentSha256 = sha;
      const valid = this.#o.validate.record(record);
      // Name where the frontmatter is wrong, never what it says.
      if (!valid.ok) {
        problem = `the frontmatter does not match the memory record schema at ${issuePaths(valid.error)}`;
        record = undefined;
      }
    }

    let restored = false;
    const key = recordKey(ns, id);
    const tomb = this.#tombstones.get(key);
    if (tomb || this.#badTombstones.has(key)) {
      // Only a memory removed because its file vanished comes back with the file; a deletion someone asked for is final.
      const revivable = tomb !== undefined && removedOnDisk(tomb) && record !== undefined && record.namespace === tomb.namespace;
      restored = revivable && (await this.#revive(key));
      if (!restored) {
        this.#files.delete(rel);
        const hidden = !tomb
          ? `the deletion record for this memory (.tombstones/${key}.json) cannot be read; the file stays hidden`
          : removedOnDisk(tomb)
            ? revivable
              ? "this memory was removed from Nova when its file disappeared; it could not be brought back now (its deletion record cannot be removed) and is retried on the next scan"
              : `this memory was removed from Nova when its file disappeared; this file holds it again but cannot be served (${problem ?? "it names another namespace"}); fix it and the memory comes back`
            : tomb.deletion.state === "deleted"
              ? // A deleted record's file came back (an old backup, a sync peer): hidden, reported, not resurrected.
                `this memory was deleted on ${tomb.deletion.completedAt}; the file came back (e.g. from an old backup) and stays hidden`
              : `this memory is being deleted (requested at ${tomb.deletion.requestedAt}); the file is removed when the deletion finishes`;
        this.#problems.set(rel, { file: rel, problem: hidden, ...named() });
        return false;
      }
    }

    const owner = this.#byKey.get(key);
    if (owner !== undefined && owner !== rel && this.#files.get(owner)?.record) {
      // Two paths, one record (same id, same namespace: `owner` is in this namespace too): a genuine duplicate
      // unless the other file is known to be gone; otherwise it moved here.
      if ((await pathState(this.#o.root, owner)).kind !== "missing") return fail(`id ${id} is already used by ${owner}`, sha, unparsed);
      this.#files.delete(owner);
      this.#byKey.delete(key);
      await this.#unlinkPath(key, owner);
      if (problem !== undefined || record === undefined) {
        // It moved here and broke on the way: still the record's file, not served.
        await this.#indexRemove(ns, id);
        if (announce) await this.#journalLine(ns, "memory.unreadable", id, rel);
      }
    }
    if (problem !== undefined || record === undefined) return fail(problem ?? "it cannot be read", sha, unparsed);

    this.#files.set(rel, { rel, namespace: record.namespace, id, sig, sha, record, extra: parsed.ok ? parsed.file.extra : [], provNs: record.namespace });
    this.#byKey.set(key, rel);
    this.#heldMissing.delete(key);
    await this.#link(key, rel, st);
    if (restored) {
      await this.#indexUpsert(record);
      await this.#journalLine(record.namespace, "memory.restored-on-disk", record.id, rel);
      await this.#publishWritten(record);
    } else if (announce) {
      await this.#indexUpsert(record);
      await this.#journalLine(record.namespace, "memory.changed-on-disk", record.id, rel);
      await this.#publishWritten(record);
    }
    return true;
  }

  /**
   * Brings back a memory that was removed only because its file vanished
   * (never one the owner or an agent asked to delete): its tombstone is
   * removed. False (and still hidden) when the tombstone cannot be removed.
   */
  async #revive(key: string): Promise<boolean> {
    try {
      await rm(join(this.#o.root, ".tombstones", `${key}.json`), { force: true });
    } catch (e) {
      this.#log(`bringing back ${parseRecordKey(key)?.id ?? "a memory"}: its deletion record cannot be removed: ${errorCode(e)}`);
      return false;
    }
    this.#tombstones.delete(key);
    return true;
  }

  /**
   * A catalogued file is no longer at its path. If another file holds the
   * same memory (its frontmatter id; not a copy named <id>.<anything>.md),
   * anywhere under the root outside dot-folders, the owner moved or renamed
   * it: it is followed (one in the record's namespace folder first) and
   * nothing is deleted (one in another namespace's folder is reported, not
   * served, not deleted). Otherwise it was removed: a deletion of the record
   * everywhere Nova derives it (tombstone, indexes), which removes no file
   * and which a file holding the memory again later undoes (#revive).
   * Returns true for a deletion.
   */
  async #fileGone(entry: FileEntry): Promise<boolean> {
    const key = recordKey(entry.namespace, entry.id);
    this.#files.delete(entry.rel);
    if (this.#byKey.get(key) === entry.rel) this.#byKey.delete(key);
    // A note, or a record's file that is not its only one (a duplicate): nothing follows from it.
    if (entry.id === "" || this.#hidden(key)) return false;
    if (!entry.record) {
      await this.#unlinkPath(key, entry.rel);
      // A record's file that could not be parsed is gone: the record goes the way a vanished file does, unless another file holds it.
      const other = this.#byKey.get(key);
      if (other !== undefined && other !== entry.rel) return false;
    }
    // Only a file holding this record (its id and its namespace) is where it moved; another namespace's same id is not.
    const found = await this.#locate(entry.id, [""], { namespace: entry.namespace, unreadableAnywhere: true });
    const own = (r: string) => r.startsWith(`${entry.namespace}/`);
    const elsewhere = found.files.filter((r) => r !== entry.rel).sort((a, b) => Number(own(b)) - Number(own(a)));
    if (elsewhere.length === 0 && found.unreadable.length > 0) {
      // It may have moved into a folder Nova cannot read: not a deletion until Nova can tell. Kept, not served, retried.
      this.#files.set(entry.rel, entry);
      this.#byKey.set(key, entry.rel);
      this.#unreadable.set(entry.rel, {
        file: entry.rel,
        problem: `missing from its folder, and ${found.unreadable.length} file(s) or folder(s) under the memory root cannot be read, so Nova cannot tell whether it was moved or removed; not served, and not treated as deleted until it can tell`,
      });
      return false;
    }
    if (elsewhere.length > 0) {
      await this.#unlinkPath(key, entry.rel);
      for (const rel of elsewhere) {
        this.#files.delete(rel); // re-read it as the record's file, not as a duplicate
        await this.#refreshFile(rel);
      }
      const now = this.#byKey.get(key);
      if (now === undefined || !this.#files.get(now)?.record) await this.#indexRemove(entry.namespace, entry.id);
      return false;
    }
    return this.#removedOnDisk(entry.namespace, entry.id);
  }

  /**
   * The record's file is gone and no file holds it: a deletion of the record
   * everywhere Nova derives it (tombstone, indexes) that removes no file and
   * that a file holding the memory again undoes (#revive).
   */
  async #removedOnDisk(namespace: Namespace, id: string): Promise<boolean> {
    const tomb: DeletedMemoryRecord = {
      id,
      namespace,
      // "store" too, so the deletion ends only once no temp file for it is left; no file is removed.
      deletion: { state: "deleting", requestedAt: this.#now().toISOString(), requestedBy: REMOVED_ON_DISK, pending: ["store", "index"] },
    };
    const valid = this.#o.validate.tombstone(tomb);
    if (!valid.ok) {
      this.#log(`file for ${id} disappeared but its tombstone is invalid at ${issuePaths(valid.error)}`);
      return false;
    }
    await this.#saveTombstone(valid.value);
    await this.#journalLine(namespace, "memory.removed-on-disk", id);
    await this.#propagate(valid.value);
    return true;
  }

  /**
   * Records the journal knows (namespace, id), from every journal file under
   * .journal/ (ids only: a line holds no content). A file that cannot be
   * read is skipped and logged by its error code: the journal is history,
   * and what it adds here is only what Nova knew existed.
   */
  async #loadJournalKnown(): Promise<void> {
    const { files } = await walk(this.#o.root, ".journal", (name) => name.endsWith(".jsonl"));
    for (const rel of files) {
      let bytes: Buffer | null;
      try {
        bytes = await readCapped(join(this.#o.root, rel), 256 * 1024 * 1024);
      } catch (e) {
        this.#log(`reading a journal file failed: ${errorCode(e)}`);
        continue;
      }
      if (bytes === null) {
        this.#log("a journal file is too large to read for the memories it names; skipped");
        continue;
      }
      for (const line of bytes.toString("utf8").split("\n")) {
        if (line.trim() === "") continue;
        let entry: { namespace?: unknown; kind?: unknown; ref?: { kind?: unknown; id?: unknown } };
        try {
          entry = JSON.parse(line) as typeof entry;
        } catch {
          continue; // a line torn by a crash
        }
        const { namespace, kind, ref } = entry ?? {};
        if (typeof kind !== "string" || !kind.startsWith("memory.") || ref?.kind !== "memory") continue;
        if (typeof namespace !== "string" || !NAMESPACE.test(namespace) || typeof ref.id !== "string" || !validId(ref.id)) continue;
        this.#journalKnown.set(recordKey(namespace, ref.id), { namespace, id: ref.id });
      }
    }
  }

  /**
   * On open (`heldOnly` false): a record the journal knows whose files are
   * all gone (removed while the hub was not running; at most copies of it
   * are left), with no tombstone, is removed on disk exactly as if the hub
   * had seen it go. Not while any path under the root cannot be read or a
   * link file cannot be read (it may have moved there), and not while a file
   * in its namespace folder has frontmatter that cannot be parsed (it may be
   * that record's file, renamed and broken by hand): such a record is held
   * (not served, not tombstoned, reported by scan) until that file parses or
   * is gone. A scan (`heldOnly`) settles the held records in its area.
   * Returns the ids removed.
   */
  async #settleVanished(area: Namespace[] | null, heldOnly: boolean): Promise<string[]> {
    if (this.#unreadable.size > 0 || this.#linksIncomplete) return [];
    const catalogued = new Set<string>();
    const broken: string[] = [];
    for (const f of this.#files.values()) {
      if (f.id !== "") catalogued.add(recordKey(f.namespace, f.id));
      else if (f.unparsed) broken.push(f.rel);
    }
    const removed: string[] = [];
    for (const [key, { namespace, id }] of heldOnly ? [...this.#heldMissing] : [...this.#journalKnown]) {
      if (area !== null && !inNamespaces(namespace, area)) continue;
      if (this.#hidden(key) || catalogued.has(key) || this.#byKey.has(key)) {
        this.#heldMissing.delete(key);
        continue;
      }
      if (broken.some((rel) => rel.startsWith(`${namespace}/`))) {
        this.#heldMissing.set(key, { namespace, id });
        continue;
      }
      this.#heldMissing.delete(key);
      if (await this.#removedOnDisk(namespace, id)) removed.push(id);
    }
    return removed;
  }

  /**
   * The namespaces in reach where a memory that Nova neither serves nor has
   * a tombstone for left something: a file that holds its id and namespace
   * (a copy, e.g. <id>.sync-conflict-...md, left after its main file was
   * removed while the hub was not running), a Syncthing conflict copy of the
   * id in the namespace's own folder that holds no other memory (even one
   * that does not parse), or a journal line. A delete asked for removes them.
   */
  async #leftBehind(scope: MemoryScope, id: string, reach: (ns: string) => boolean, only: Namespace | undefined): Promise<Namespace[]> {
    const out = new Set<Namespace>();
    for (const k of this.#journalKnown.values()) if (k.id === id && reach(k.namespace) && !this.#hidden(recordKey(k.namespace, id))) out.add(k.namespace);
    const known = [...this.#knownNamespaces(), ...scope.namespaces.filter((n) => NAMESPACE.test(n))];
    for (const dir of only !== undefined ? [only] : topmost(scope.namespaces)) {
      const { files } = await walk(this.#o.root, dir);
      for (const rel of files) {
        const name = basename(rel);
        if (!name.endsWith(".md")) continue;
        const conflict = isSyncConflictOf(name, id);
        if (!conflict && !name.startsWith(`${id}.`)) {
          // Any other name: only a file the catalogue already says holds the id is looked at (no re-read of every note).
          const st = await lstat(join(this.#o.root, rel)).catch(() => null);
          const who = st ? this.#idCatalogue.get(contentKey(st)) : undefined;
          if (!who || who.id !== id) continue;
        }
        const who = await this.#identify(rel);
        if ("code" in who) continue;
        if (who.id === id && who.ns !== null) {
          if (reach(who.ns)) out.add(who.ns);
          continue;
        }
        if (who.id !== id && !conflict) continue;
        // No namespace of its own: the namespace whose own folder it is in (the deepest one known).
        const home = known.filter((k) => rel.startsWith(`${k}/`)).sort((a, b) => b.length - a.length)[0];
        if (home !== undefined && reach(home) && !holdsAnother(who, home, id)) out.add(home);
      }
    }
    return [...out].sort();
  }

  /** Every namespace Nova knows of: those its records, files, tombstones and journal name. */
  #knownNamespaces(): Set<Namespace> {
    const out = new Set<Namespace>();
    for (const f of this.#files.values()) {
      if (f.id !== "") out.add(f.namespace);
      if (f.provNs !== undefined) out.add(f.provNs);
    }
    for (const p of this.#problems.values()) if (p.provNs !== undefined) out.add(p.provNs);
    for (const t of this.#tombstones.values()) out.add(t.namespace);
    for (const k of this.#journalKnown.values()) out.add(k.namespace);
    return new Set([...out].filter((n) => NAMESPACE.test(n)));
  }

  /**
   * Root-relative paths of the regular files that hold a record under the
   * given folders ("" is the whole root): every file whose frontmatter id is
   * the id, wherever it sits and whatever its name. A file's name alone
   * never makes it the record's: a plain note named <id>.md, or another
   * memory renamed by hand to <id>.<anything>.md, is not.
   *
   * With `namespace`, a file counts only when its provenance names that
   * namespace (or names none and the file is inside that namespace's
   * folder): the same id in another namespace is another record. Only
   * folders inside it that cannot be read count, unless `unreadableAnywhere`.
   *
   * A file named <id>.<anything>.md that holds the record is a copy, left out
   * unless `copies` is set (what a deletion the owner or an agent asked for
   * removes). With `copies`, a Syncthing conflict copy inside the namespace's
   * folder (<id>.sync-conflict-*.md) that holds no other memory counts too,
   * even when it cannot be parsed: it plausibly holds the record's content.
   *
   * Which memory a file holds is looked up in the catalogue by its content's
   * stat (device, inode, size, mtime: a rename keeps them), so a file is
   * read and parsed only when it is not catalogued yet. Links are never
   * followed or returned. Also returns what could not be searched: a
   * caller must not take "not found" for "not there" while any is listed.
   */
  async #locate(id: string, dirs: string[], options: { copies?: boolean; namespace?: Namespace; unreadableAnywhere?: boolean } = {}): Promise<Located> {
    const out: Located = { files: [], unreadable: [] };
    const ns = options.namespace;
    const inside = (rel: string) => ns === undefined || rel.startsWith(`${ns}/`) || rel === ns;
    // The namespace's own folder: inside it, but not inside a child namespace's folder (taxes/ inside personal/).
    const children = ns === undefined ? [] : [...this.#knownNamespaces()].filter((k) => k.startsWith(`${ns}/`));
    const ownFolder = (rel: string) => inside(rel) && !children.some((c) => rel.startsWith(`${c}/`));
    const counts = (rel: string) => options.unreadableAnywhere === true || inside(rel);
    const breathe = breather();
    for (const dir of dirs) {
      const w = await walk(this.#o.root, dir);
      out.unreadable.push(...w.unreadable.filter((u) => counts(u.dir)));
      for (const rel of w.files) {
        const name = basename(rel);
        if (!name.endsWith(".md")) continue;
        await breathe();
        const copy = name !== `${id}.md` && name.startsWith(`${id}.`);
        if (copy && !options.copies) continue; // a copy is never where the record went
        const who = await this.#identify(rel);
        if ("code" in who) {
          if (counts(rel)) out.unreadable.push({ dir: rel, code: who.code });
          continue;
        }
        // A file linked to the record (by its file identity or path) that holds no memory of its own: renamed and broken by hand.
        const link = who.linked !== undefined ? parseRecordKey(who.linked) : null;
        const ownId = who.parsed && who.id !== null && validId(who.id);
        const linkedHere = link !== null && link.id === id && (ns === undefined || link.namespace === ns) && !ownId;
        // A broken file whose "id:" line names this record, in a folder where this namespace is the deepest that knows the id.
        const sniffed = !who.parsed && ns !== undefined && who.sniff === id && this.#sniffOwner(rel, who.sniff)?.namespace === ns;
        const holds = (who.id === id && (ns === undefined || who.ns === ns || (who.ns === null && ownFolder(rel)))) || linkedHere || sniffed;
        const strayConflict = copy && ownFolder(rel) && isSyncConflictOf(name, id) && ns !== undefined && !holdsAnother(who, ns, id);
        if (holds || strayConflict) out.files.push(rel);
      }
    }
    return out;
  }

  /** Which memory a file holds (frontmatter id and provenance namespace), from the catalogue or by reading it. */
  async #identify(rel: string): Promise<Identity | { code: string }> {
    const none: Identity = { id: null, ns: null, parsed: false };
    const abs = join(this.#o.root, rel);
    let st: Stats;
    try {
      st = await lstat(abs);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      return code === "ENOENT" ? none : { code };
    }
    if (!st.isFile()) return none;
    const linkKey = this.#linkByFile.get(fileIdOf(st)) ?? this.#linkByPath.get(rel);
    const linked = linkKey !== undefined ? { linked: linkKey } : {};
    const known = this.#idCatalogue.get(contentKey(st));
    if (known) return { ...known, ...linked };
    let bytes: Buffer | null = null;
    try {
      if (st.size <= this.#maxBytes) bytes = await readCapped(abs, this.#maxBytes);
      // Too big to read whole: only its head, for the id its "id:" line names.
      if (bytes === null) {
        const head = await readHead(abs, MAX_FRONTMATTER_BYTES + 16);
        const sniff = sniffId(head.toString("utf8"));
        return { ...this.#remember(st, { ...none, ...(sniff !== null ? { sniff } : {}) }), ...linked };
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      return code === "ENOENT" ? none : { code };
    }
    const text = bytes.toString("utf8");
    const parsed = parseMemoryFile(text);
    const fid = parsed.ok && typeof parsed.file.id === "string" ? parsed.file.id : null;
    const ns = parsed.ok ? provenanceNamespace(parsed.file.provenance) : null;
    const sniff = parsed.ok ? null : sniffId(text);
    return { ...this.#remember(st, { id: fid, ns, parsed: parsed.ok, ...(sniff !== null ? { sniff } : {}) }), ...linked };
  }

  /**
   * The record a broken file's "id:" line names: in the deepest namespace
   * folder holding the file where Nova knows a record with that id (served,
   * journaled, linked or tombstoned). Null when the id names none: a broken
   * file Nova never knew as a memory is a note.
   */
  #sniffOwner(rel: string, sniffed: string | null): { namespace: Namespace; id: string } | null {
    if (sniffed === null || !validId(sniffed)) return null;
    const seg = rel.split("/");
    for (let i = seg.length - 1; i >= 1; i--) {
      const namespace = seg.slice(0, i).join("/");
      if (!NAMESPACE.test(namespace)) continue;
      const key = recordKey(namespace, sniffed);
      if (this.#byKey.has(key) || this.#journalKnown.has(key) || this.#links.has(key) || this.#tombstones.has(key)) return { namespace, id: sniffed };
    }
    return null;
  }

  // ---- links (.links/) --------------------------------------------------

  /** The record a file is linked to: by its file identity (a rename keeps it), else by its path. */
  #linkedTo(rel: string, st: Stats): { namespace: Namespace; id: string } | null {
    const key = this.#linkByFile.get(fileIdOf(st)) ?? this.#linkByPath.get(rel);
    return key === undefined ? null : parseRecordKey(key);
  }

  /**
   * Links a file to a record (its path and file identity), on disk too. The
   * path or file linked to another record before is that record's no more;
   * the same file under an older path (renamed) is linked at its new path only.
   * Never links a record whose deletion finished (nothing of it is kept).
   */
  async #link(key: string, rel: string, st: Stats): Promise<void> {
    if (this.#badTombstones.has(key) || this.#tombstones.get(key)?.deletion.state === "deleted") return;
    const fid = fileIdOf(st);
    const mine = this.#links.get(key) ?? new Map<string, string>();
    if (mine.get(rel) === fid) return;
    const touched = new Set<string>([key]);
    for (const other of [this.#linkByPath.get(rel), this.#linkByFile.get(fid)]) {
      if (other === undefined || other === key) continue;
      const theirs = this.#links.get(other);
      for (const [p, f] of theirs ?? []) if (p === rel || f === fid) this.#dropLinkEntry(other, p);
      touched.add(other);
    }
    for (const [p, f] of [...mine]) if (p !== rel && f === fid) this.#dropLinkEntry(key, p);
    const old = mine.get(rel);
    if (old !== undefined && this.#linkByFile.get(old) === key) this.#linkByFile.delete(old);
    mine.set(rel, fid);
    this.#links.set(key, mine);
    this.#linkByPath.set(rel, key);
    this.#linkByFile.set(fid, key);
    for (const k of touched) await this.#saveLink(k);
  }

  /** The path is not the record's any more (it moved away, or holds something else now). */
  async #unlinkPath(key: string, rel: string): Promise<void> {
    if (!this.#links.get(key)?.has(rel)) return;
    this.#dropLinkEntry(key, rel);
    await this.#saveLink(key);
  }

  #dropLinkEntry(key: string, rel: string): void {
    const mine = this.#links.get(key);
    const fid = mine?.get(rel);
    if (fid === undefined) return;
    mine!.delete(rel);
    if (this.#linkByPath.get(rel) === key) this.#linkByPath.delete(rel);
    if (this.#linkByFile.get(fid) === key) this.#linkByFile.delete(fid);
    if (mine!.size === 0) this.#links.delete(key);
  }

  /** Writes .links/<key>.json (atomically), or removes it when the record has no linked file. A failure is logged by code; the link stays in memory. */
  async #saveLink(key: string): Promise<void> {
    const mine = this.#links.get(key);
    try {
      if (mine === undefined || mine.size === 0) await rm(join(this.#o.root, ".links", `${key}.json`), { force: true });
      else await this.#atomicWrite(`.links/${key}.json`, `${JSON.stringify({ key, files: [...mine].sort().map(([path, file]) => ({ path, file })) })}\n`, key);
    } catch (e) {
      this.#log(`keeping which files are ${parseRecordKey(key)?.id ?? "a memory"}'s failed: ${errorCode(e)}`);
    }
  }

  /** Forgets every link of a record and removes its .links/ file: true once the file is gone. */
  async #dropLinks(key: string): Promise<boolean> {
    for (const rel of [...(this.#links.get(key)?.keys() ?? [])]) this.#dropLinkEntry(key, rel);
    this.#links.delete(key);
    try {
      await rm(join(this.#o.root, ".links", `${key}.json`), { force: true });
      return true;
    } catch (e) {
      this.#log(`deletion of ${parseRecordKey(key)?.id ?? "a memory"}: removing its link file failed: ${errorCode(e)}`);
      return false;
    }
  }

  /**
   * Loads every link. A .links/ folder that exists but cannot be read stops
   * open(), as for .deleting/: without it, a record's file renamed and broken
   * by hand would be taken for removed. One link file that cannot be read is
   * reported (to the owner's scan), and no record is taken for removed at
   * open while it is. A link of a record whose deletion finished is removed.
   */
  async #loadLinks(): Promise<void> {
    const dir = join(this.#o.root, ".links");
    const where = await pathState(this.#o.root, ".links");
    if (where.kind === "missing") return;
    const fail = (code: string) =>
      new NovaUnavailableError(`which files are which memory's (.links) cannot be read (${code}); the memory store does not start, because a memory whose file was renamed and broken could otherwise be taken for removed. Fix the folder and restart.`);
    if (where.kind !== "ok") throw fail(where.kind === "link" ? "ELOOP" : where.code);
    const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => Promise.reject(fail(e.code ?? "error")));
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const rel = `.links/${name}`;
      const key = name.slice(0, -".json".length);
      if (parseRecordKey(key) === null) continue;
      if (this.#badTombstones.has(key) || this.#tombstones.get(key)?.deletion.state === "deleted") {
        await rm(join(dir, name), { force: true }).catch((e: unknown) => this.#log(`removing a deleted memory's link file failed: ${errorCode(e)}`));
        continue;
      }
      let files: unknown = null;
      try {
        const bytes = await readCapped(join(dir, name), 1024 * 1024);
        files = bytes === null ? null : (JSON.parse(bytes.toString("utf8")) as { files?: unknown }).files;
      } catch {
        files = null;
      }
      const valid =
        Array.isArray(files) &&
        files.every((f) => f !== null && typeof f === "object" && typeof (f as { path?: unknown }).path === "string" && safeRel((f as { path: string }).path) && typeof (f as { file?: unknown }).file === "string");
      if (!valid) {
        this.#linksIncomplete = true;
        this.#problems.set(rel, { file: rel, problem: "this link file (which files are a memory's) cannot be read; until it is fixed or removed, no memory whose file is missing is treated as deleted" });
        continue;
      }
      const mine = new Map<string, string>();
      for (const { path, file } of files as { path: string; file: string }[]) {
        mine.set(path, file);
        this.#linkByPath.set(path, key);
        if (file !== "") this.#linkByFile.set(file, key);
      }
      if (mine.size > 0) this.#links.set(key, mine);
    }
  }

  /** Catalogues which memory a file's content holds, keyed by its stat (kept by a rename). */
  #remember(st: Stats, who: Identity): Identity {
    if (this.#idCatalogue.size >= 100_000) this.#idCatalogue.clear(); // a cache: dropping it only costs re-reads
    this.#idCatalogue.set(contentKey(st), who);
    return who;
  }

  // ---- helpers ----------------------------------------------------------

  #live(namespaces: Namespace[]): LiveMemoryRecord[] {
    return [...this.#files.values()].flatMap((f) => (f.record && !this.#hidden(recordKey(f.namespace, f.id)) && !this.#blocked(f.rel) && inNamespaces(f.namespace, namespaces) ? [f.record] : []));
  }

  /** Deleted, being deleted, or named by a tombstone that cannot be read: never served. By record key. */
  #hidden(key: string): boolean {
    return this.#tombstones.has(key) || this.#badTombstones.has(key);
  }

  /** Why a path cannot be served right now (it or a folder above it cannot be read, or is a link), if so. */
  #blocked(rel: string): MemoryFileProblem | undefined {
    for (const [k, p] of this.#unreadable) if (rel === k || rel.startsWith(`${k}/`)) return p;
    return undefined;
  }

  /** One index: its own ranking. Several: reciprocal rank fusion (k = 60), so no index's score scale dominates. */
  async #fuse(text: string, namespaces: Namespace[], limit: number): Promise<Result<{ id: string; namespace: Namespace; score: number }[]>> {
    const lists: { id: string; namespace: Namespace; score: number }[][] = [];
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.search({ text, namespaces, limit: limit * 2 });
      if (!r.ok) {
        this.#log(`index ${name}: search failed: ${r.error.code}`);
        continue;
      }
      lists.push(r.value);
    }
    if (lists.length === 0) return Object.keys(this.#o.indexes).length === 0 ? ok([]) : err(new NovaUnavailableError("no memory index could answer the search"));
    if (lists.length === 1) return ok(lists[0]!);
    // Fused per record (namespace, id): the same id in two namespaces is two records.
    const fused = new Map<string, { id: string; namespace: Namespace; score: number }>();
    for (const list of lists) {
      list.forEach((h, rank) => {
        const key = recordKey(h.namespace, h.id);
        const cur = fused.get(key) ?? { id: h.id, namespace: h.namespace, score: 0 };
        cur.score += 1 / (60 + rank + 1);
        fused.set(key, cur);
      });
    }
    const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    return ok([...fused.values()].sort((a, b) => b.score - a.score || cmp(a.id, b.id) || cmp(a.namespace, b.namespace)));
  }

  async #indexUpsert(record: LiveMemoryRecord): Promise<void> {
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.upsert(record).catch((e: unknown) => err(new NovaUnavailableError(errorCode(e))));
      if (!r.ok) this.#log(`index ${name}: upsert of ${record.id} failed: ${r.error.code}`);
    }
  }

  async #indexRemove(namespace: Namespace, id: string): Promise<void> {
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.remove(id, namespace).catch((e: unknown) => err(new NovaUnavailableError(errorCode(e))));
      if (!r.ok) this.#log(`index ${name}: remove of ${id} failed: ${r.error.code}`);
    }
  }

  /**
   * One journal line: the event kind and a ref to the memory (its id, and its
   * file path while it has one). Never the memory's content: see ADR 0001.
   * Called after the change has landed, so it never fails the call: a line
   * the journal does not take waits, in order, for the next attempt.
   */
  async #journalLine(namespace: Namespace, kind: string, id: string, rel?: string, role: JournalRole = "system"): Promise<void> {
    // The path only when it is exactly where Nova writes (<namespace>/<yyyy>/<mm>/<id>.md): a folder or file name
    // the owner gave by hand is their text, and the journal holds none, ever (ADR 0001).
    const layout = rel === undefined ? null : parseLayout(rel);
    const path = rel !== undefined && layout !== null && layout.id === id && layout.namespace === namespace && rel.length <= 256 && JOURNAL_PATH.test(rel) ? { rel } : {};
    if (validId(id) && NAMESPACE.test(namespace)) this.#journalKnown.set(recordKey(namespace, id), { namespace, id });
    this.#journalBacklog.push({ namespace, kind, id, ...path, role, at: this.#now() });
    await this.#flushJournal();
  }

  /** Appends the journal lines still waiting, oldest first; stops at the first that fails. */
  async #flushJournal(): Promise<void> {
    while (this.#journalBacklog.length > 0) {
      const line = this.#journalBacklog[0]!;
      let thrown = "";
      const r = await this.#journal
        .append({ namespace: line.namespace, role: line.role, kind: line.kind, ref: { kind: "memory", id: line.id, ...(line.rel !== undefined ? { path: line.rel } : {}) }, at: line.at })
        .catch((e: unknown) => {
          thrown = errorCode(e);
          return err(new NovaUnavailableError(`journal append failed: ${thrown}`));
        });
      if (r.ok) {
        this.#journalBacklog.shift();
      } else if (r.error.code === "invalid-input") {
        // A line its schema refuses can never be written; keeping it would block every later line.
        this.#journalBacklog.shift();
        this.#log(`journal line ${line.kind} for ${line.id} refused by its schema at ${issuePaths(r.error)}; dropped`);
      } else {
        this.#log(`journal: append failed (${thrown || r.error.code}); ${this.#journalBacklog.length} lines waiting`);
        return;
      }
    }
  }

  /** memory.written carries the id only: no path, title, body or provenance (ADR 0001). */
  async #publishWritten(record: LiveMemoryRecord): Promise<void> {
    await this.#publish({ ...this.#envelope(record.namespace), type: "memory.written", payload: { recordId: record.id } });
  }

  #envelope(namespace: Namespace): Omit<EventEnvelope, "type" | "payload"> {
    return {
      specVersion: 1,
      id: `evt-${randomUUID()}`,
      time: this.#now().toISOString(),
      namespace,
      source: { kind: "core", id: "memory" },
    };
  }

  async #publish(event: MemoryWrittenEvent | MemoryDeletedEvent): Promise<void> {
    const r = await this.#o.bus.publish(event).catch((e: unknown) => err(new NovaUnavailableError(errorCode(e))));
    if (!r.ok) this.#log(`publishing ${event.type} failed: ${r.error.code}`);
  }

  /**
   * Write to a temp file in .tmp/, fsync, rename over the target. On any
   * failure the temp file is removed before the error is passed on, so no
   * content is left behind in .tmp/ (open() empties .tmp/ too, for a crash).
   * The temp file is named by the record's key (`tag`), never by the target's
   * file name, which can be a name the owner typed.
   */
  async #atomicWrite(rel: string, text: string, tag: string, mtime?: Date): Promise<void> {
    // Never write through a link: every folder on the way must be a real folder under the root (or not exist yet).
    for (const dir of [".tmp", dirname(rel)]) {
      const where = await pathState(this.#o.root, dir);
      if (where.kind === "link") throw new NovaConflictError("a folder on the way to the memory file is a symbolic link; Nova never writes through links (see scan)");
      if (where.kind === "error") throw new NovaUnavailableError(`a folder on the way to the memory file cannot be read (${where.code}; see scan)`);
    }
    const target = join(this.#o.root, rel);
    const tmpDir = join(this.#o.root, ".tmp");
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `${tag}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(text, "utf8");
        if (mtime) await fh.utimes(mtime, mtime);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await mkdir(dirname(target), { recursive: true });
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true }).catch((e2: unknown) => this.#log(`removing a temp file after a failed write failed: ${errorCode(e2)}`));
      throw e;
    }
  }

  #locked<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.#lock
      .then(async () => {
        await this.#flushJournal();
        return fn();
      })
      .catch((e: unknown) => err(isNovaError(e) ? e : new NovaUnavailableError(`memory store failed: ${errorCode(e)}`)));
    this.#lock = run;
    return run;
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }

  #log(line: string): void {
    (this.#o.log ?? (() => {}))(`memory: ${line}`);
  }
}

const removedOnDisk = (t: DeletedMemoryRecord) => t.deletion.requestedBy.kind === REMOVED_ON_DISK.kind && t.deletion.requestedBy.id === REMOVED_ON_DISK.id;
/** The later of a time and an ISO timestamp (ignored when it is not one), as ISO. */
function laterOf(at: Date, iso: unknown): string {
  const other = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return new Date(Number.isNaN(other) ? at.getTime() : Math.max(at.getTime(), other)).toISOString();
}
const notFound = (id: string) => new NovaNotFoundError(`no memory with id "${id}"`);
/** More than one record with this id in the namespaces a call reaches: the caller names one. */
const ambiguous = (id: string, namespaces: string[]) =>
  new NovaConflictError(`memory id "${id}" is in more than one of your namespaces (${[...new Set(namespaces)].sort().join(", ")}); name the namespace`);
/** A file that holds another memory than (namespace, id): another valid id, or this id in another namespace. */
const holdsAnother = (who: Identity, namespace: string, id: string) =>
  who.id !== null && validId(who.id) && !(who.id === id && (who.ns === namespace || who.ns === null));

/** The one namespace a read or delete names, which must be inside the scope; undefined when none is named. */
function exactNamespace(scope: MemoryScope, namespace: Namespace | undefined): Result<Namespace | undefined> {
  if (namespace === undefined) return ok(undefined);
  if (typeof namespace !== "string" || !NAMESPACE.test(namespace)) return err(new NovaInvalidInputError("not a namespace", [{ path: "/namespace", message: "is not a namespace" }]));
  if (!inNamespaces(namespace, scope.namespaces)) {
    return err(new NovaPermissionDeniedError(`namespace "${namespace}" is outside this caller's namespaces`, { reason: "namespace", namespace }));
  }
  return ok(namespace);
}
/**
 * A file or folder on the record's path cannot be read or is a link. The
 * error carries the id and an error code only, never the path: a path can be
 * a file or folder name the owner typed. scan() names it to whoever may see it.
 */
const unreadableError = (id: string, p: MemoryFileProblem) => {
  const code = p.problem === LINK_PROBLEM ? "ELOOP" : (/\(([A-Za-z0-9_-]{1,64})\)/.exec(p.problem)?.[1] ?? "error");
  return new NovaUnavailableError(`memory ${id} cannot be read right now: a file or folder on its path cannot be read or is a symbolic link (${code}); see scan`);
};
/** The record's file has a problem (it does not parse, a duplicate, ...): the id only, never the file's name or the problem (which can name another file). */
const fileProblemError = (id: string, then = "") =>
  new NovaConflictError(`the file for memory ${id} has a problem and is not served (POST /api/memory/scan says which file and why)${then}`);

interface Located {
  files: string[];
  unreadable: { dir: string; code: string }[];
}

type PathState =
  | { kind: "ok"; st: Stats }
  | { kind: "missing" }
  | { kind: "link"; rel: string }
  | { kind: "error"; rel: string; code: string };

/**
 * lstat of every component of a root-relative path, top down. "missing" only
 * on ENOENT (or ENOTDIR: a file where a folder should be); the first link
 * or other error names the component. The root itself is trusted.
 */
async function pathState(root: string, rel: string): Promise<PathState> {
  const seg = rel.split("/").filter((s) => s !== "" && s !== ".");
  let st: Stats | undefined;
  for (let i = 1; i <= seg.length; i++) {
    const part = seg.slice(0, i).join("/");
    try {
      st = await lstat(join(root, part));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
      return { kind: "error", rel: part, code };
    }
    if (st.isSymbolicLink()) return { kind: "link", rel: part };
  }
  return { kind: "ok", st: st ?? (await lstat(root)) };
}
/** A root-relative path Nova may remove: '/'-separated, no empty, ".", ".." or dot-folder segment. */
const safeRel = (rel: string) => rel.length > 0 && rel.length <= 4096 && !rel.includes("\0") && rel.split("/").every((s) => s !== "" && !s.startsWith("."));
const sameTargets = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((t) => b.includes(t));
const sizeName = (bytes: number) => (bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`);

/**
 * An error's code (EACCES, ENOSPC, a Nova error code), for logs and for errors
 * returned to callers. Never Node's message: it names the absolute path, and
 * a path can be a file or folder name the owner typed.
 */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "error";
}

/** Where a schema check failed, as JSON pointers only: never the values or unknown key names. */
function issuePaths(error: NovaError): string {
  const issues = (error as NovaInvalidInputError).issues ?? [];
  const paths = [...new Set(issues.map((i) => i.path || "/"))];
  return paths.length > 0 ? paths.join(", ") : "/";
}

/** The file's bytes, or null when it holds more than max bytes. Never follows a symbolic link. */
async function readCapped(abs: string, max: number): Promise<Buffer | null> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = (await fh.stat()).size;
    const buf = Buffer.alloc(Math.min(size, max) + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return n > max ? null : buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

/** At most the first `max` bytes of a file. Never follows a symbolic link. */
async function readHead(abs: string, max: number): Promise<Buffer> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(max);
    const { bytesRead } = await fh.read(buf, 0, max, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** The scope's namespaces, narrowed to one namespace if asked (which must be inside the scope). */
function narrow(scope: MemoryScope, namespace: Namespace | undefined): Result<Namespace[]> {
  if (namespace === undefined) return ok(scope.namespaces.filter((n) => NAMESPACE.test(n)));
  if (!NAMESPACE.test(namespace)) return err(new NovaInvalidInputError("not a namespace", [{ path: "/namespace", message: "is not a namespace" }]));
  if (!inNamespaces(namespace, scope.namespaces)) {
    return err(new NovaPermissionDeniedError(`namespace "${namespace}" is outside this caller's namespaces`, { reason: "namespace", namespace }));
  }
  return ok([namespace]);
}

/** Namespaces with any that lie below another dropped (their folders are inside it). */
function topmost(namespaces: Namespace[]): string[] {
  const valid = [...new Set(namespaces.filter((n) => NAMESPACE.test(n)))];
  return valid.filter((n) => !valid.some((o) => o !== n && n.startsWith(`${o}/`)));
}

/**
 * Root-relative '/'-paths under <root>/<dir>, skipping dot-folders and
 * dot-files: regular files (only those `match` accepts, when given),
 * symbolic links (reported, never followed, including a link on the way to
 * <dir> itself), and folders that exist but could not be read (with the
 * error code). A folder that does not exist is simply empty.
 */
async function walk(root: string, dir: string, match?: (name: string) => boolean): Promise<{ files: string[]; links: string[]; unreadable: { dir: string; code: string }[] }> {
  const out = { files: [] as string[], links: [] as string[], unreadable: [] as { dir: string; code: string }[] };
  const where = await pathState(root, dir);
  if (where.kind === "missing") return out;
  if (where.kind === "link") {
    out.links.push(where.rel);
    return out;
  }
  if (where.kind === "error") {
    out.unreadable.push({ dir: where.rel, code: where.code });
    return out;
  }
  if (!where.st.isDirectory()) {
    // A file given as the place to look (one at the root): itself.
    if (where.st.isFile() && (match === undefined || match(basename(dir)))) out.files.push(dir);
    return out;
  }
  const visit = async (d: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, d), { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      if (code !== "ENOENT") out.unreadable.push({ dir: d, code });
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".")) continue;
      const rel = d === "" ? e.name : `${d}/${e.name}`;
      if (e.isSymbolicLink()) out.links.push(rel);
      else if (e.isDirectory()) await visit(rel);
      else if (e.isFile() && (match === undefined || match(e.name))) out.files.push(rel);
    }
  };
  await visit(dir);
  return out;
}

function checkWriteInput(input: MemoryWriteInput): Result<void> {
  const issues: { path: string; message: string }[] = [];
  const o = input as unknown as Record<string, unknown>;
  if (o === null || typeof o !== "object") return err(new NovaInvalidInputError("a memory write needs an object"));
  if (typeof o["namespace"] !== "string" || !NAMESPACE.test(o["namespace"])) issues.push({ path: "/namespace", message: "is not a namespace" });
  if (typeof o["body"] !== "string") issues.push({ path: "/body", message: "must be text" });
  if (o["id"] !== undefined && (typeof o["id"] !== "string" || !ID.test(o["id"]))) issues.push({ path: "/id", message: "is not a memory id" });
  else if (typeof o["id"] === "string" && RESERVED_IDS.has(o["id"])) issues.push({ path: "/id", message: "is reserved by the hub API" });
  const clear = o["clear"];
  if (clear !== undefined && (!Array.isArray(clear) || clear.some((c) => c !== "title" && c !== "tags" && c !== "observedAt"))) {
    issues.push({ path: "/clear", message: 'must be a list of "title", "tags" or "observedAt"' });
  }
  if (o["expectedContentSha256"] !== undefined && (typeof o["expectedContentSha256"] !== "string" || !SHA256.test(o["expectedContentSha256"]))) {
    issues.push({ path: "/expectedContentSha256", message: "must be a lower-case hex SHA-256" });
  }
  if (o["title"] !== undefined && typeof o["title"] !== "string") issues.push({ path: "/title", message: "must be text" });
  if (o["title"] !== undefined && /[\r\n]/.test(String(o["title"]))) issues.push({ path: "/title", message: "must be one line" });
  if (o["tags"] !== undefined && (!Array.isArray(o["tags"]) || o["tags"].some((t) => typeof t !== "string"))) issues.push({ path: "/tags", message: "must be a list of text" });
  if (o["provenance"] === undefined) issues.push({ path: "/provenance", message: "is required: every memory says where it came from" });
  return issues.length > 0 ? err(new NovaInvalidInputError("invalid memory write", issues)) : ok(undefined);
}
