// Memory port: central shared memory (#6, docs/spec/13-build-vs-integrate-map-v3.md).
// Implemented by core/memory/ (Nova-built). Core, agents and the hub API reach
// memory only through this interface.
//
// Files are truth. A live record is one plain Markdown file in its
// namespace's memory folder that the owner can open, read, fix and take with
// them. Indexes (contracts/ports/memory-index.port.ts) are derived from the
// files and rebuildable from them.
//
// Guarantees every implementation keeps:
//
// Namespace isolation (hard guarantee)
// - Every call carries a MemoryScope: the namespaces the caller may reach.
//   A namespace covers itself and everything below it ("client" covers
//   "client/acme"). An empty scope reaches nothing.
// - A record outside the scope does not exist for the caller: read() and
//   delete() give NovaNotFoundError, list() and search() never return it.
// - write() to a namespace outside the scope gives NovaPermissionDeniedError
//   (reason "namespace"); nothing is written.
//
// Provenance
// - Every write carries provenance; a write without it, or whose
//   provenance.namespace differs from the record's namespace, is
//   NovaInvalidInputError. Every live record returned carries its provenance.
// - Provenance says where and when the memory came from, so an update never
//   replaces it (source, createdAt, author and the rest stay; only an
//   observedAt the update gives or clears changes). The update's own author
//   and source are recorded on the record as lastEdit (at, author, source).
//
// Updates
// - An update merges: title, tags and observedAt that the input leaves out
//   are kept; `clear` removes them. The body is always replaced.
// - expectedContentSha256 guards against overwriting a hand edit: a
//   mismatch is NovaConflictError and nothing is written.
//
// Writes
// - A write is atomic: a reader sees the old file or the new one, never half.
// - Every write and delete is appended to the journal (#18).
// - A completed write publishes `memory.written` in the record's namespace,
//   carrying the record id only (no path, provenance or content).
// - A write is reported as failed only if it did not land. Once the file is
//   in place the write succeeds; a journal line that could not be appended
//   yet is retried and shows in health() as "degraded" until it is.
//
// Real deletion
// - delete() removes the record's file from the store and the record from
//   every registered index. Until every target has confirmed, the record is a
//   tombstone in state "deleting" listing the targets still pending; once all
//   have, it is "deleted" with a completion time, and `memory.deleted`
//   (record id and state only) is published.
// - A tombstone keeps no content, title, tags, path or provenance
//   (DeletedMemoryRecord in contracts/schemas/memory-record.schema.json).
// - From the moment delete() is called the record is gone for readers:
//   while it is "deleting" and after it is "deleted", read() gives
//   NovaNotFoundError and list()/search() never return it.
// - The store target confirms only when no file for the record is left,
//   wherever it sits in the record's namespace folder, and no temporary
//   copy of it is left either. A file is the record's when its frontmatter
//   holds the record's id and namespace, or when it is a file the store
//   had linked to the record (one whose frontmatter broke since). A sync
//   conflict copy named <id>.sync-conflict-*.md that cannot be parsed is
//   removed too. Nothing else is: a plain note, or another memory, whose
//   file name merely starts with the id is never removed. Dot-folders
//   (e.g. an editor's .trash/) are not looked into.
// - A "deleting" tombstone is retried: calling delete() again, or the store's
//   own recovery, carries it on to "deleted". delete() of a deleted record
//   returns its tombstone again (idempotent).
// - A file for a deleted record that comes back (e.g. restored from an old
//   backup) stays hidden and is reported by scan(), never resurrected.
// - All of the above is for a delete() the owner or an agent asks for. A
//   record whose file was removed by hand is deleted everywhere Nova derives
//   it (tombstone, indexes) and no file is removed: copies stay the owner's.
//   Such a record comes back when a file holding it appears again (renamed
//   back, rewritten by an editor or a sync tool): that deletion was never
//   asked for, so it is not final.
//
// Files that cannot be read
// - Only "no such file" means a file is gone. A folder or file that exists
//   but cannot be read (permissions, I/O error) is reported by scan() and
//   health() ("degraded"); the records in it are not served (read() gives
//   NovaUnavailableError) and never treated as deleted.
// - A deletion whose namespace folder cannot be fully searched stays
//   "deleting" with "store" pending, and is retried.
// - A deletion record that cannot be read keeps its id hidden; if the
//   deletion records cannot be read at all, the store does not start.
// - Symbolic links are never followed, at any depth under the root: a
//   linked folder or file is reported by scan() and nothing behind it is
//   served, written or deleted.
//
// Ids are per namespace
// - A record is (namespace, id): the same id in two namespaces is two
//   independent records (two files, two tombstones, two index entries).
//   Deleting one never touches the other, and nothing about one (its file
//   name, a duplicate report) is ever shown to a caller of the other.
// - read() and delete() take an id. When more than one namespace in the
//   scope holds that id, they give NovaConflictError and change nothing;
//   the caller names the namespace (MemoryRecordOptions.namespace, exactly
//   that namespace, not those below it).
//
// Hand-edited files
// - When the owner edits, adds or removes a file directly, the next read(),
//   list(), search() or scan() reflects the file and updates the indexes.
//   A record is the id in its file's frontmatter, not the file's name: a
//   file moved or renamed by hand (any name) is followed, not deleted, while
//   a file holding that id is left anywhere under the memory root (a file
//   named <id>.<anything>.md is a copy, never the record); two files for one
//   id are a problem reported by scan(). A record's namespace is the one its
//   provenance names, and its file must be inside that namespace's folder:
//   a file in another namespace's folder is not served, and is that other
//   namespace's to neither read nor delete.
//   An update of a record whose file cannot be parsed is NovaConflictError
//   and writes nothing.
//   A file that cannot be parsed is reported by scan(), never deleted and
//   never served from stale index content.
//
// Contract suite: tests/contract/memory/.

import type { Actor } from "../schemas/common.ts";
import type { DeletedMemoryRecord, LiveMemoryRecord, MemoryRecordId } from "../schemas/memory-record.ts";
import type { Namespace, Provenance, Result, ServiceHealth } from "./primitives.ts";

/** The namespaces a caller may reach, e.g. those of the signed-in principal. */
export interface MemoryScope {
  namespaces: Namespace[];
}

/** An optional field an update removes (rather than keeps). */
export type MemoryClearableField = "title" | "tags" | "observedAt";

export interface MemoryWriteInput {
  /** Absent: create a new record (the store picks the id). Present: update that record; NovaNotFoundError if it is not live. */
  id?: MemoryRecordId;
  /** Must be inside the scope. An update cannot move a record to another namespace (NovaConflictError). */
  namespace: Namespace;
  /** Markdown content. Line endings are stored as "\n". Replaces the body on update. */
  body: string;
  /** On update: absent keeps the current title (see clear). */
  title?: string;
  /** On update: absent keeps the current tags (see clear). */
  tags?: string[];
  /**
   * Create: where this came from. Update: who is making the edit and
   * through what (author, source); the record's own provenance is kept and
   * the edit is recorded in lastEdit. Only provenance.observedAt, when
   * given, replaces the record's. provenance.namespace must equal namespace.
   */
  provenance: Provenance;
  /** Update only: optional fields to remove instead of keep. */
  clear?: MemoryClearableField[];
  /**
   * Update only: the contentSha256 the caller last read. If the file has
   * changed since (e.g. edited by hand), nothing is written and the result
   * is NovaConflictError.
   */
  expectedContentSha256?: string;
}

/** A live record without its body, for listings. */
export type MemorySummary = Omit<LiveMemoryRecord, "body">;

/** Which record read() and delete() mean when the id alone is ambiguous. */
export interface MemoryRecordOptions {
  /** Exactly this namespace (not those below it). Must be inside the scope (else NovaPermissionDeniedError). */
  namespace?: Namespace;
}

export interface MemoryListOptions {
  /** Narrow to one namespace (and below). Must be inside the scope. */
  namespace?: Namespace;
  /** Default 100, at most 1000. */
  limit?: number;
  /** Records to skip, for paging. Default 0. */
  offset?: number;
}

export interface MemorySearchQuery {
  text: string;
  /** Narrow to one namespace (and below). Must be inside the scope. */
  namespace?: Namespace;
  /** Default 20, at most 200. */
  limit?: number;
}

export interface MemorySearchHit {
  record: MemorySummary;
  /** Relevance, higher is better; merged across every registered index. */
  score: number;
  /** A short excerpt of the record's file around the match. */
  snippet: string;
}

/** A file in the memory folder that is not served, and why. */
export interface MemoryFileProblem {
  /** Path relative to the memory root, '/'-separated. */
  file: string;
  /** Plain-words reason, e.g. "no frontmatter" or "this record was deleted on ...". */
  problem: string;
}

/** Options for scan(). */
export interface MemoryScanOptions {
  /**
   * The caller is the owner (set by the hub from the signed-in principal,
   * never from a request field). A scan reports a file only to a caller whose
   * namespaces hold the folder it is in and, when its frontmatter names a
   * namespace, that namespace too; files in no namespace's folder (at the
   * memory root, or in a folder whose name is not a namespace) are reported
   * only to an owner's scan.
   */
  owner?: boolean;
}

export interface MemoryScanReport {
  /** Files looked at. */
  files: number;
  /** Records found new or changed on disk and re-indexed. */
  changed: MemoryRecordId[];
  /** Records whose file disappeared, now deleted everywhere. */
  removed: MemoryRecordId[];
  problems: MemoryFileProblem[];
}

export interface MemoryPort {
  /** Creates or replaces a record. Returns the live record as written to its file. */
  write(scope: MemoryScope, input: MemoryWriteInput): Promise<Result<LiveMemoryRecord>>;
  read(scope: MemoryScope, id: MemoryRecordId, options?: MemoryRecordOptions): Promise<Result<LiveMemoryRecord>>;
  /** Live records in the scope, newest first. */
  list(scope: MemoryScope, options?: MemoryListOptions): Promise<Result<MemorySummary[]>>;
  search(scope: MemoryScope, query: MemorySearchQuery): Promise<Result<MemorySearchHit[]>>;
  /** Real deletion (see above). Returns the tombstone. */
  delete(scope: MemoryScope, id: MemoryRecordId, requestedBy: Actor, options?: MemoryRecordOptions): Promise<Result<DeletedMemoryRecord>>;
  /** Looks for files changed, added or removed by hand in the scope and brings the indexes in line. */
  scan(scope: MemoryScope, options?: MemoryScanOptions): Promise<Result<MemoryScanReport>>;
  health(): Promise<ServiceHealth>;
}
