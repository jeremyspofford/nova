// Memory index port: the seam for every derived memory index (#6, "Indexes —
// all derived, none are truth", docs/spec/13-build-vs-integrate-map-v3.md).
// The keyword (grep) index implements it now; a vector index (with the
// embedding seam) and Graphiti (adapters/memory-graphiti/) implement it later.
//
// Files are truth. An index only ever holds what the memory store hands it,
// and can be thrown away and rebuilt from the files at any time. The memory
// store (contracts/ports/memory.port.ts) is the only caller: it upserts on
// every write, removes on every delete, and rebuilds on start-up.
//
// Guarantees every implementation keeps:
// - Rebuildable: rebuildFrom(records) replaces everything the index held with
//   exactly those records. An index rebuilt from the same records answers
//   every search the same way as one built by upserts (same ids, same order).
// - A record is (namespace, id): the same id in two namespaces is two
//   entries, and upserting or removing one never touches the other.
// - Delete propagation: once remove(id, namespace) is Ok, no search returns
//   that record until it is upserted again. remove() of a record the index
//   does not hold is Ok (idempotent), so a retried deletion always completes.
// - upsert() replaces: after upserting a changed record, search reflects only
//   the new content.
// - Namespace isolation: search returns only records whose namespace equals
//   one of query.namespaces or lies below one ("client" covers "client/acme").
//   An empty list returns nothing.
// - Hits are ordered by score, highest first; equal scores by id, then
//   namespace, ascending.
//   At most query.limit hits (default 20).
// - An index never returns record content it was not given and never writes
//   to the memory files.
//
// Contract suite: tests/contract/memory-index/.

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
