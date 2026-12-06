import type { LiveMemoryRecord, MemoryRecordId } from "../schemas/memory-record.ts";
import type { Namespace, Result, ServiceHealth } from "./primitives.ts";
export interface MemoryIndexQuery {
    /** Free text: a phrase, keywords, or a whole message. */
    text: string;
    /** Namespaces to search. Required: no namespaces means no hits. */
    namespaces: Namespace[];
    /** Most hits to return. Default 20. */
    limit?: number;
}
export interface MemoryIndexHit {
    id: MemoryRecordId;
    namespace: Namespace;
    /** Relevance, higher is better. Comparable only within one index's results. */
    score: number;
}
export interface MemoryIndexRebuildReport {
    /** Records the index now holds. */
    indexed: number;
}
export interface MemoryIndexPort {
    /** Adds or replaces one record. */
    upsert(record: LiveMemoryRecord): Promise<Result<void>>;
    /** Removes one record (that id in that namespace) from every structure the index keeps. Ok when absent. */
    remove(id: MemoryRecordId, namespace: Namespace): Promise<Result<void>>;
    search(query: MemoryIndexQuery): Promise<Result<MemoryIndexHit[]>>;
    /** Drops everything and indexes exactly these records (read from the files). */
    rebuildFrom(records: Iterable<LiveMemoryRecord> | AsyncIterable<LiveMemoryRecord>): Promise<Result<MemoryIndexRebuildReport>>;
    health(): Promise<ServiceHealth>;
}
