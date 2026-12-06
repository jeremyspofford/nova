// Retrieval for context assembly (#18): given a new message and the
// namespaces the conversation may reach, return the few memory slices most
// relevant to it, each with its provenance, so a reply can say where a fact
// came from.
//
// It asks the memory port only. The store merges every registered index
// (grep now; vector and graph indexes join behind the same index port), so
// retrieval does not change when they arrive. Slices are cut from the live
// file content the store returns, never from an index's copy.

import { ok, type Result } from "@nova/contracts/errors/result";
import type { MemoryPort, MemoryScope } from "@nova/contracts/ports/memory.port";
import type { Namespace, Provenance } from "@nova/contracts/schemas/common";

export interface RetrievedSlice {
  recordId: string;
  namespace: Namespace;
  /** File path relative to the namespace folder. */
  path: string;
  title?: string;
  /** The most relevant passage of the record, at most maxSliceChars long. */
  text: string;
  score: number;
  provenance: Provenance;
}

export interface RetrieveOptions {
  /** Slices to return. Default 5. */
  limit?: number;
  /** Longest slice. Default 600 characters. */
  maxSliceChars?: number;
  /**
   * Only namespaces this admits are served (a cloud seat: no local-only
   * namespace). A hit outside it is never read, and a record that reads back
   * outside it is dropped. More hits are asked for, so withheld ones do not
   * crowd out the rest.
   */
  admit?: (namespace: Namespace) => boolean;
}

const WORD = /[\p{L}\p{N}]+/gu;

/** The paragraph of body sharing the most words with the message, trimmed to max characters. */
export function bestPassage(body: string, message: string, max: number): string {
  const want = new Set((message.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 2));
  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let best = paragraphs[0] ?? "";
  let bestHits = -1;
  for (const p of paragraphs) {
    const hits = new Set((p.toLowerCase().match(WORD) ?? []).filter((w) => want.has(w))).size;
    if (hits > bestHits) [best, bestHits] = [p, hits];
  }
  return best.length > max ? `${best.slice(0, max - 3).trimEnd()}...` : best;
}

export async function retrieve(memory: MemoryPort, scope: MemoryScope, message: string, options: RetrieveOptions = {}): Promise<Result<RetrievedSlice[]>> {
  const limit = options.limit ?? 5;
  const max = options.maxSliceChars ?? 600;
  if (message.trim() === "" || limit <= 0) return ok([]);
  const admit = options.admit ?? (() => true);
  const hits = await memory.search(scope, { text: message, limit: options.admit ? limit * 4 : limit });
  if (!hits.ok) return hits;
  const slices: RetrievedSlice[] = [];
  for (const hit of hits.value) {
    if (slices.length >= limit) break;
    if (!admit(hit.record.namespace)) continue; // withheld: never read
    // Ids are per namespace: read the hit's own record (the id alone may be in two namespaces of the scope).
    const full = await memory.read(scope, hit.record.id, { namespace: hit.record.namespace });
    if (!full.ok) continue; // deleted or broken since the search: never served
    const r = full.value;
    if (!admit(r.namespace)) continue; // the record is in a withheld namespace, whatever the hit said
    slices.push({
      recordId: r.id,
      namespace: r.namespace,
      path: r.path,
      ...(r.title !== undefined ? { title: r.title } : {}),
      text: bestPassage(r.body, message, max),
      score: hit.score,
      provenance: r.provenance,
    });
  }
  return ok(slices);
}
