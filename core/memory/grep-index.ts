// Grep index: the keyword part of the memory index (#6), an implementation
// of contracts/ports/memory-index.port.ts. Nova-built and in-process; it
// holds a lower-cased copy of each record's title, tags and body in memory
// and is rebuilt from the files every time the hub starts.
//
// Scoring (deterministic, so a rebuild answers exactly like the original):
// - the whole query found literally (case-insensitive): +10, +5 more in the title
// - each distinct query word found: +2, +1 per further occurrence (max +3), +2 in title or tags
// Words are runs of letters/digits; very common English words are ignored.
// A record matches when the literal query or at least one word is found.

import { ok, type Result } from "@nova/contracts/errors/result";
import type { MemoryIndexHit, MemoryIndexPort, MemoryIndexQuery, MemoryIndexRebuildReport } from "@nova/contracts/ports/memory-index.port";
import type { Namespace, ServiceHealth } from "@nova/contracts/schemas/common";
import type { LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";

const STOP = new Set(
  "a an and are as at be but by can could did do does for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to was we were what when where which who why will with would you your".split(
    " ",
  ),
);

/** Lower-cased words of a text, without stop words or one-letter words. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w));
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

interface Entry {
  id: string;
  namespace: Namespace;
  head: string; // title + tags, lower-case
  text: string; // title + tags + body, lower-case
  words: Map<string, number>;
}

export function inNamespaces(ns: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => ns === a || ns.startsWith(`${a}/`));
}

/** A record is (namespace, id): the same id in two namespaces is two entries. */
const keyOf = (namespace: string, id: string) => `${namespace}\u0000${id}`;

export class GrepIndex implements MemoryIndexPort {
  #entries = new Map<string, Entry>();

  async upsert(record: LiveMemoryRecord): Promise<Result<void>> {
    this.#entries.set(keyOf(record.namespace, record.id), GrepIndex.#entry(record));
    return ok(undefined);
  }

  async remove(id: string, namespace: Namespace): Promise<Result<void>> {
    this.#entries.delete(keyOf(namespace, id));
    return ok(undefined);
  }

  async search(query: MemoryIndexQuery): Promise<Result<MemoryIndexHit[]>> {
    const literal = query.text.trim().toLowerCase();
    const qwords = [...new Set(words(query.text))];
    const hits: MemoryIndexHit[] = [];
    if (literal === "") return ok(hits);
    for (const e of this.#entries.values()) {
      if (!inNamespaces(e.namespace, query.namespaces)) continue;
      let score = 0;
      if (e.text.includes(literal)) score += e.head.includes(literal) ? 15 : 10;
      for (const w of qwords) {
        const n = e.words.get(w) ?? 0;
        if (n === 0) continue;
        score += 2 + Math.min(n - 1, 3) + (count(e.head, w) > 0 ? 2 : 0);
      }
      if (score > 0) hits.push({ id: e.id, namespace: e.namespace, score });
    }
    const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    hits.sort((a, b) => b.score - a.score || cmp(a.id, b.id) || cmp(a.namespace, b.namespace));
    return ok(hits.slice(0, query.limit ?? 20));
  }

  async rebuildFrom(records: Iterable<LiveMemoryRecord> | AsyncIterable<LiveMemoryRecord>): Promise<Result<MemoryIndexRebuildReport>> {
    const next = new Map<string, Entry>();
    for await (const r of records) next.set(keyOf(r.namespace, r.id), GrepIndex.#entry(r));
    this.#entries = next;
    return ok({ indexed: next.size });
  }

  async health(): Promise<ServiceHealth> {
    return { status: "healthy", checkedAt: new Date().toISOString(), message: `${this.#entries.size} records indexed` };
  }

  static #entry(r: LiveMemoryRecord): Entry {
    const head = `${r.title ?? ""}\n${(r.tags ?? []).join(" ")}`.toLowerCase();
    const text = `${head}\n${r.body.toLowerCase()}`;
    const counts = new Map<string, number>();
    for (const w of words(text)) counts.set(w, (counts.get(w) ?? 0) + 1);
    return { id: r.id, namespace: r.namespace, head, text, words: counts };
  }
}
