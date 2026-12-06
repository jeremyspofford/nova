// PR #5 review 5: a deletion asked for removes every file the store knows
// for the record, even one renamed by hand whose frontmatter no longer
// parses (and across a restart); an explicit delete of a memory whose file
// the owner removed by hand still removes its copies; a folder or file name
// the owner typed never reaches the journal or an event. After each delete,
// nothing under the memory root (and no log line or event) holds the marker.
//
// The chmod-based case needs a non-root user (root ignores permissions).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
const asRoot = process.getuid?.() === 0;
let root: string;
let logs: string[];

async function openStore() {
  const bus = new RecordingBus();
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
    log: (l) => logs.push(l),
  });
  return { store, bus };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
function journal(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
}

/** Every file under the root (dot-folders included: store, copies, journal, tombstones, temp) whose bytes or name hold the marker. */
function filesHolding(marker: string, dir = root): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesHolding(marker, abs));
    else if (e.name.includes(marker) || readFileSync(abs).includes(marker)) out.push(abs.slice(root.length + 1));
  }
  return out;
}

/** Nothing anywhere holds the marker: no file under the root, no log line, no event, no search hit. */
async function expectNoTrace(store: FileMemoryStore, bus: RecordingBus, marker: string) {
  expect(filesHolding(marker)).toEqual([]);
  expect(logs.filter((l) => l.includes(marker))).toEqual([]);
  expect(bus.events.filter((e) => JSON.stringify(e).includes(marker))).toEqual([]);
  const s = await store.search(PERSONAL, { text: marker });
  expect(s.ok && s.value).toEqual([]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review5-"));
  logs = [];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("delete removes every file the store knows for the record", () => {
  it("a file renamed by hand whose frontmatter was then broken: deleted means the file is gone", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Dell", body: "PONEMARK secret", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const renamed = join(dirname(fileOf(rec.path)), "Dell tailnet.md");
    renameSync(fileOf(rec.path), renamed);
    await store.scan(PERSONAL);
    writeFileSync(renamed, readFileSync(renamed, "utf8").replace(/^title:.*$/m, "title: [unclosed"));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems.length).toBeGreaterThan(0);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion).toMatchObject({ state: "deleted", pending: [] });
    expect(existsSync(renamed)).toBe(false);
    await expectNoTrace(store, bus, "PONEMARK");
  });

  it("a renamed file over the size limit is removed too", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "PBIGMARK secret", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const renamed = join(dirname(fileOf(rec.path)), "big note.md");
    renameSync(fileOf(rec.path), renamed);
    await store.scan(PERSONAL);
    writeFileSync(renamed, `${readFileSync(renamed, "utf8")}\n${"x".repeat(1024 * 1024 + 10)}\n`);
    await store.scan(PERSONAL);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(renamed)).toBe(false);
    await expectNoTrace(store, bus, "PBIGMARK");
  });

  it("a renamed file whose frontmatter id was changed to one that is not a memory id is removed too", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "PBADIDMARK secret", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const renamed = join(dirname(fileOf(rec.path)), "Dell tailnet.md");
    renameSync(fileOf(rec.path), renamed);
    await store.scan(PERSONAL);
    writeFileSync(renamed, readFileSync(renamed, "utf8").replace(/^id:.*$/m, 'id: "not a valid id!"'));
    await store.scan(PERSONAL);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(renamed)).toBe(false);
    await expectNoTrace(store, bus, "PBADIDMARK");
  });

  it.skipIf(asRoot)("an interrupted deletion of such a file still removes it after a restart", async () => {
    const first = await openStore();
    const w = await first.store.write(PERSONAL, { namespace: "personal", body: "PRESTARTMARK secret", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const folder = dirname(fileOf(rec.path));
    const renamed = join(folder, "Dell tailnet.md");
    renameSync(fileOf(rec.path), renamed);
    await first.store.scan(PERSONAL);
    writeFileSync(renamed, readFileSync(renamed, "utf8").replace(/^id:.*$/m, "id: [unclosed"));
    await first.store.scan(PERSONAL);

    chmodSync(folder, 0o555);
    try {
      const d = await first.store.delete(PERSONAL, rec.id, OWNER);
      expect(d.ok && d.value.deletion).toMatchObject({ state: "deleting", pending: ["store"] });
      expect(existsSync(renamed)).toBe(true);
    } finally {
      chmodSync(folder, 0o755);
    }

    // After a restart the file names no id the store can read; the deletion still knows it.
    const { store, bus } = await openStore();
    expect(existsSync(renamed)).toBe(false);
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    await expectNoTrace(store, bus, "PRESTARTMARK");
  });
});

describe("delete of a memory whose file the owner removed by hand", () => {
  it("starts a real deletion: its sync-conflict copy is removed", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "PTWOMARK secret", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const abs = fileOf(rec.path);
    const copy = abs.replace(/\.md$/, ".sync-conflict-20261206.md");
    writeFileSync(copy, readFileSync(abs));
    rmSync(abs);
    await store.scan(PERSONAL);
    expect(existsSync(copy)).toBe(true); // removed on disk: copies stay the owner's

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion).toMatchObject({ state: "deleted", requestedBy: OWNER, pending: [] });
    expect(existsSync(copy)).toBe(false);
    expect(journal().map((j) => j.kind)).toContain("memory.delete-requested");
    await expectNoTrace(store, bus, "PTWOMARK");
  });
});

describe("the journal holds no name the owner typed", () => {
  it("a file moved by hand into a folder the owner named: no journal line names the folder", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "PTHREEMARK x", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const folder = join(root, "personal", "divorce-lawyer-smith");
    mkdirSync(folder, { recursive: true });
    const moved = join(folder, `${rec.id}.md`);
    renameSync(fileOf(rec.path), moved);
    await store.scan(PERSONAL);
    const before = statSync(moved).mtimeMs;
    writeFileSync(moved, readFileSync(moved, "utf8").replace("PTHREEMARK x", "PTHREEMARK y"));
    if (statSync(moved).mtimeMs === before) writeFileSync(moved, readFileSync(moved, "utf8") + "\n");
    await store.scan(PERSONAL);
    expect(journal().filter((j) => j.kind === "memory.changed-on-disk").length).toBeGreaterThan(0);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(journal().filter((j) => JSON.stringify(j).includes("divorce"))).toEqual([]);
    expect(filesHolding("divorce").filter((f) => f.startsWith("."))).toEqual([]);
    expect(logs.filter((l) => l.includes("divorce"))).toEqual([]);
    expect(bus.events.filter((e) => JSON.stringify(e).includes("divorce"))).toEqual([]);
    await expectNoTrace(store, bus, "PTHREEMARK");
  });

  it("a path in Nova's own layout is still journaled", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "plain", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    expect(journal().find((j) => j.kind === "memory.written")?.ref).toMatchObject({ id: rec.id, path: `personal/${rec.path}` });
  });
});
