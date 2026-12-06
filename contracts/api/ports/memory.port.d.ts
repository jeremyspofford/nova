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
