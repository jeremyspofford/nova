// Contract suite for contracts/ports/memory-index.port.ts. Every memory index
// (grep now; vector and Graphiti later) runs these identical cases:
//
//   memoryIndexContract("grep", () => new GrepIndex());
//
// The two rules of row #6 are tested directly: an index rebuilt from the
// files answers like the one built by upserts, and a deleted record is gone
// from search.

import { describe, expect, it } from "vitest";
import type { MemoryIndexPort, MemoryIndexQuery } from "@nova/contracts/ports/memory-index.port";
import { fixtureRecords, liveRecord } from "../../fixtures/memory/records.ts";

const ALL = ["personal", "client", "vividcloud"];

/** Queries whose answers must survive a rebuild. */
const QUERIES: MemoryIndexQuery[] = [
  { text: "Dell", namespaces: ALL },
  { text: "always-on hub", namespaces: ALL },
  { text: "tailnet node 8950", namespaces: ["personal"] },
  { text: "Which machine wakes the Dell?", namespaces: ALL },
  { text: "WireGuard", namespaces: ["client"] },
  { text: "hardware", namespaces: ALL, limit: 1 },
];

async function hits(index: MemoryIndexPort, q: MemoryIndexQuery): Promise<string[]> {
  const r = await index.search(q);
  if (!r.ok) throw r.error;
  return r.value.map((h) => h.id);
}

export function memoryIndexContract(name: string, makeIndex: () => MemoryIndexPort | Promise<MemoryIndexPort>): void {
  describe(`memory index contract: ${name}`, () => {
    async function filled(): Promise<MemoryIndexPort> {
      const index = await makeIndex();
      for (const f of fixtureRecords) expect((await index.upsert(liveRecord(f))).ok).toBe(true);
      return index;
    }

    it("finds a record by a literal phrase and by a word in it", async () => {
      const index = await filled();
      expect(await hits(index, { text: "tailnet node 8950", namespaces: ALL })).toContain("m-dell-tailnet");
      expect(await hits(index, { text: "WireGuard", namespaces: ALL })).toEqual(["m-acme-vpn"]);
      expect(await hits(index, { text: "zeppelin", namespaces: ALL })).toEqual([]);
    });

    it("orders hits by score, highest first, and honours the limit", async () => {
      const index = await filled();
      const r = await index.search({ text: "Dell", namespaces: ALL });
      expect(r.ok).toBe(true);
      const scores = r.ok ? r.value.map((h) => h.score) : [];
      expect(scores.length).toBeGreaterThanOrEqual(2);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
      expect(r.ok && r.value[0]!.id).toBe("m-dell-tailnet");
      expect(await hits(index, { text: "Dell", namespaces: ALL, limit: 1 })).toHaveLength(1);
    });

    it("never returns a record outside the query's namespaces", async () => {
      const index = await filled();
      expect(await hits(index, { text: "WireGuard", namespaces: ["personal", "vividcloud"] })).toEqual([]);
      expect(await hits(index, { text: "WireGuard", namespaces: ["client"] })).toEqual(["m-acme-vpn"]);
      expect(await hits(index, { text: "WireGuard", namespaces: ["client/acme"] })).toEqual(["m-acme-vpn"]);
      expect(await hits(index, { text: "WireGuard", namespaces: ["client/acme-two"] })).toEqual([]);
      expect(await hits(index, { text: "Dell", namespaces: [] })).toEqual([]);
      const r = await index.search({ text: "hub", namespaces: ["vividcloud"] });
      expect(r.ok && r.value.every((h) => h.namespace === "vividcloud")).toBe(true);
    });

    it("upsert replaces: the old content no longer matches", async () => {
      const index = await filled();
      const dell = fixtureRecords[0]!;
      await index.upsert(liveRecord(dell, "The Dell XPS 8960 moved to the office; it is tailnet node 8950."));
      expect(await hits(index, { text: "RTX card", namespaces: ALL })).toEqual([]);
      expect(await hits(index, { text: "office", namespaces: ALL })).toEqual(["m-dell-tailnet"]);
    });

    it("delete propagation: a removed record is gone from every search, and remove is idempotent", async () => {
      const index = await filled();
      expect((await index.remove("m-beelink-hub", "personal")).ok).toBe(true);
      for (const q of [...QUERIES, { text: "Beelink", namespaces: ALL }, { text: "Wake-on-LAN", namespaces: ALL }]) {
        expect(await hits(index, q)).not.toContain("m-beelink-hub");
      }
      expect((await index.remove("m-beelink-hub", "personal")).ok).toBe(true);
      expect((await index.remove("m-never-existed", "personal")).ok).toBe(true);
    });

    it("rebuilt from the files, it answers every query exactly as before", async () => {
      const built = await filled();
      const rebuilt = await makeIndex();
      const report = await rebuilt.rebuildFrom(fixtureRecords.map((f) => liveRecord(f)));
      expect(report.ok && report.value.indexed).toBe(fixtureRecords.length);
      for (const q of QUERIES) {
        const a = await built.search(q);
        const b = await rebuilt.search(q);
        expect(b).toEqual(a);
      }
    });

    it("a rebuild drops everything not in the files (a deleted record stays gone)", async () => {
      const index = await filled();
      const remaining = fixtureRecords.filter((f) => f.id !== "m-beelink-hub");
      async function* fromFiles() {
        for (const f of remaining) yield liveRecord(f);
      }
      const report = await index.rebuildFrom(fromFiles());
      expect(report.ok && report.value.indexed).toBe(remaining.length);
      expect(await hits(index, { text: "Beelink", namespaces: ALL })).toEqual([]);
      expect(await hits(index, { text: "Dell", namespaces: ALL })).toContain("m-dell-tailnet");
    });

    it("a record is (namespace, id): the same id in two namespaces is two entries, removed one at a time", async () => {
      const index = await makeIndex();
      const base = fixtureRecords[0]!;
      await index.upsert(liveRecord({ ...base, id: "pin", namespace: "personal", body: "personal zebra" }));
      await index.upsert(liveRecord({ ...base, id: "pin", namespace: "vividcloud", body: "work zebra" }));
      const r = await index.search({ text: "zebra", namespaces: ALL });
      expect(r.ok && r.value.map((h) => `${h.namespace}:${h.id}`)).toEqual(["personal:pin", "vividcloud:pin"]);
      expect((await index.remove("pin", "personal")).ok).toBe(true);
      const after = await index.search({ text: "zebra", namespaces: ALL });
      expect(after.ok && after.value.map((h) => `${h.namespace}:${h.id}`)).toEqual(["vividcloud:pin"]);
      expect(await hits(index, { text: "personal zebra", namespaces: ["personal"] })).toEqual([]);
    });

    it("reports its health", async () => {
      const h = await (await makeIndex()).health();
      expect(["healthy", "degraded", "unhealthy", "unknown"]).toContain(h.status);
    });
  });
}
