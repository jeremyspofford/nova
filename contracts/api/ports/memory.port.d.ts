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
