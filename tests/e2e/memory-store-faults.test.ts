// Disk faults injected under the memory store: a disk that fills up in the
// middle of a write, and a journal that cannot be appended to after a write
// landed. node:fs/promises is wrapped so each fault can be switched on for
// one call.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const faults = vi.hoisted(() => ({ enospcOnWrite: false, journalDown: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      if (!faults.enospcOnWrite) return fh;
      // Half the bytes reach the disk, then it is full.
      return new Proxy(fh, {
        get(target, prop, receiver) {
          if (prop === "writeFile") {
            return async (data: string) => {
              await target.writeFile(data.slice(0, Math.floor(data.length / 2)));
              throw enospc();
            };
          }
          const v = Reflect.get(target, prop, receiver) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as FileHandle;
    },
    appendFile: async (...args: Parameters<typeof real.appendFile>) => {
      if (faults.journalDown) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return real.appendFile(...args);
    },
  };
});

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
let root: string;

async function openStore() {
  const bus = new RecordingBus();
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "faults" },
  });
  return { store, bus };
}

function everyFile(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(join(dir, e.name)) : [join(dir, e.name)]));
}
const holding = (marker: string) => everyFile().filter((f) => readFileSync(f, "latin1").includes(marker));
function journalLines(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-faults-"));
  faults.enospcOnWrite = false;
  faults.journalDown = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a disk that fills up mid-write", () => {
  it("the write fails, the old file stays, and no temp file keeps the new content", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "first version", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    faults.enospcOnWrite = true;
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: `SECRETFULL ${"y".repeat(200)} SECRETFULL`, provenance: provenance("personal") });
    faults.enospcOnWrite = false;
    expect(u.ok).toBe(false);
    expect(holding("SECRETFULL")).toEqual([]);
    expect(readdirSync(join(root, ".tmp"))).toEqual([]);
    const back = await store.read(PERSONAL, rec.id);
    expect(back.ok && back.value.body).toBe("first version");
  });
});

describe("a journal failure after the file write landed", () => {
  it("reports the write that landed as done, shows the journal as degraded, and repairs it", async () => {
    const { store, bus } = await openStore();
    faults.journalDown = true;
    const w = await store.write(PERSONAL, { namespace: "personal", body: "The Dell is tailnet node 8950.", provenance: provenance("personal") });
    expect(w.ok).toBe(true);
    const rec = w.ok ? w.value : undefined!;
    expect((await store.read(PERSONAL, rec.id)).ok).toBe(true);
    expect(bus.events.filter((e) => e.type === "memory.written").map((e) => e.payload)).toEqual([{ recordId: rec.id }]);
    const h = await store.health();
    expect(h.status).toBe("degraded");
    expect(h.message).toMatch(/journal/);

    faults.journalDown = false;
    const w2 = await store.write(PERSONAL, { namespace: "personal", body: "The Beelink is the always-on hub.", provenance: provenance("personal") });
    expect(w2.ok).toBe(true);
    const lines = journalLines();
    expect(lines.map((l) => [l.kind, l.ref?.id])).toEqual([
      ["memory.written", rec.id],
      ["memory.written", w2.ok ? w2.value.id : ""],
    ]);
    expect(lines.map((l) => l.seq)).toEqual([0, 1]);
    expect((await store.health()).status).toBe("healthy");
  });

  it("a delete whose journal line fails still completes and is repaired on the next call", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "to delete", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    faults.journalDown = true;
    const d = await store.delete(PERSONAL, rec.id, { kind: "owner", id: "jeremy" });
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    faults.journalDown = false;
    expect((await store.health()).status).toBe("degraded");
    await store.scan(PERSONAL);
    expect(journalLines().map((l) => l.kind)).toEqual(["memory.written", "memory.delete-requested", "memory.deleted"]);
    expect((await store.health()).status).toBe("healthy");
  });
});
