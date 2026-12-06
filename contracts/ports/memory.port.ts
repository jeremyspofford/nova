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
//   wherever it sits in the record's namespace folder, and no temporary copy
//   of it is left either.
// - A "deleting" tombstone is retried: calling delete() again, or the store's
//   own recovery, carries it on to "deleted". delete() of a deleted record
//   returns its tombstone again (idempotent).
// - A file for a deleted record that comes back (e.g. restored from an old
//   backup) stays hidden and is reported by scan(), never resurrected.
//
// Hand-edited files
// - When the owner edits, adds or removes a file directly, the next read(),
//   list(), search() or scan() reflects the file and updates the indexes.
//   A file moved by hand (same id, new path) is followed, not deleted; two
//   files for one id are a problem reported by scan().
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

export interface MemoryWriteInput {
  /** Absent: create a new record (the store picks the id). Present: replace that record; NovaNotFoundError if it is not live. */
  id?: MemoryRecordId;
  /** Must be inside the scope. An update cannot move a record to another namespace (NovaConflictError). */
  namespace: Namespace;
  /** Markdown content. */
  body: string;
  title?: string;
  tags?: string[];
  /** Where this came from. provenance.namespace must equal namespace. */
  provenance: Provenance;
}

/** A live record without its body, for listings. */
export type MemorySummary = Omit<LiveMemoryRecord, "body">;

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
  read(scope: MemoryScope, id: MemoryRecordId): Promise<Result<LiveMemoryRecord>>;
  /** Live records in the scope, newest first. */
  list(scope: MemoryScope, options?: MemoryListOptions): Promise<Result<MemorySummary[]>>;
  search(scope: MemoryScope, query: MemorySearchQuery): Promise<Result<MemorySearchHit[]>>;
  /** Real deletion (see above). Returns the tombstone. */
  delete(scope: MemoryScope, id: MemoryRecordId, requestedBy: Actor): Promise<Result<DeletedMemoryRecord>>;
  /** Looks for files changed, added or removed by hand in the scope and brings the indexes in line. */
  scan(scope: MemoryScope): Promise<Result<MemoryScanReport>>;
  health(): Promise<ServiceHealth>;
}
