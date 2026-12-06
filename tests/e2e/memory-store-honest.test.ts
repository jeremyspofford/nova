// The memory store keeps its promises when the disk does not cooperate:
// deletion is real even when it was interrupted, temp files never hold
// content, a record being deleted is not served, hand moves are moves, and
// nothing a file says leaks into a problem report.
//
// The chmod-based cases need a non-root user (root ignores permissions).

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { parseMemoryFile } from "@nova/core/memory/frontmatter";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
const asRoot = process.getuid?.() === 0;
let root: string;
const locked: string[] = [];

async function openStore(bus = new RecordingBus(), grep = new GrepIndex()) {
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
  });
  return { store, bus, grep };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
const lock = (dir: string) => {
  chmodSync(dir, 0o555);
  locked.push(dir);
};
const unlock = (dir: string) => chmodSync(dir, 0o755);

/** Every file under the root, dot-folders included (journal, tombstones, temp files). */
function everyFile(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(join(dir, e.name)) : [join(dir, e.name)]));
}
/** Files under the root that contain any of the markers. */
function holding(markers: string[]): string[] {
  return everyFile().filter((f) => {
    const text = readFileSync(f, "latin1");
    return markers.some((m) => text.includes(m));
  });
}

function journalLines(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-honest-"));
});
afterEach(() => {
  for (const d of locked.splice(0)) if (existsSync(d)) unlock(d);
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(asRoot)("interrupted deletion finishes for real", () => {
  it("a delete whose file removal failed is not served meanwhile, and removes the file on reopen", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Pineapple", body: "SECRETA pineapple", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    lock(month);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion).toMatchObject({ state: "deleting", pending: ["store"] });
    // Finding 3: a record being deleted is gone for readers.
    const r = await store.read(PERSONAL, rec.id);
    expect(!r.ok && r.error.code).toBe("not-found");
    const l = await store.list(PERSONAL);
    expect(l.ok && l.value.map((x) => x.id)).toEqual([]);
    const s = await store.search(PERSONAL, { text: "pineapple" });
    expect(s.ok && s.value).toEqual([]);
    // Finding 4: memory.deleted only once every target confirmed.
    expect(bus.events.filter((e) => e.type === "memory.deleted")).toEqual([]);

    unlock(month);
    const again = await openStore();
    expect(existsSync(fileOf(rec.path))).toBe(false);
    const tomb = JSON.parse(readFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), "utf8"));
    expect(tomb.deletion).toMatchObject({ state: "deleted", pending: [] });
    expect((await again.store.read(PERSONAL, rec.id)).ok).toBe(false);
    expect(again.bus.events.filter((e) => e.type === "memory.deleted").map((e) => e.payload)).toEqual([{ recordId: rec.id, state: "deleted" }]);
    const scan = await again.store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([]);
    expect(holding(["SECRETA", "pineapple", "Pineapple"])).toEqual([]);
  });

  it("calling delete() again after the disk recovers removes the file in the same process", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRETR retry me", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    lock(month);
    const first = await store.delete(PERSONAL, rec.id, OWNER);
    expect(first.ok && first.value.deletion.state).toBe("deleting");
    // Still failing: stays deleting, still pending, still nothing published.
    const stillFailing = await store.delete(PERSONAL, rec.id, OWNER);
    expect(stillFailing.ok && stillFailing.value.deletion).toMatchObject({ state: "deleting", pending: ["store"] });
    unlock(month);
    const second = await store.delete(PERSONAL, rec.id, OWNER);
    expect(second.ok && second.value.deletion.state).toBe("deleted");
    expect(existsSync(fileOf(rec.path))).toBe(false);
    expect(bus.events.filter((e) => e.type === "memory.deleted").map((e) => e.payload)).toEqual([{ recordId: rec.id, state: "deleted" }]);
    expect(holding(["SECRETR"])).toEqual([]);
  });

  it("a failed update leaves no temp file holding its content (EACCES on rename)", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "first", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    lock(month);
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "SECRETB in update", provenance: provenance("personal") });
    expect(u.ok).toBe(false);
    expect(holding(["SECRETB"])).toEqual([]);
    unlock(month);
    const back = await store.read(PERSONAL, rec.id);
    expect(back.ok && back.value.body).toBe("first");
  });
});

describe("a crash in the middle of a deletion", () => {
  it("between saving the tombstone and removing the file: recovery on open removes the file", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Bank PIN", body: "SECRETC bank PIN 4921", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    // The state a crash right after #saveTombstone leaves behind.
    mkdirSync(join(root, ".tombstones"), { recursive: true });
    const tomb = { id: rec.id, namespace: "personal", deletion: { state: "deleting", requestedAt: "2026-12-06T10:00:00.000Z", requestedBy: OWNER, pending: ["store", "index"] } };
    writeFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), JSON.stringify(tomb));

    const { store: reopened, grep } = await openStore();
    expect(existsSync(fileOf(rec.path))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), "utf8")).deletion.state).toBe("deleted");
    expect((await reopened.read(PERSONAL, rec.id)).ok).toBe(false);
    const g = await grep.search({ text: "bank PIN", namespaces: ["personal"] });
    expect(g.ok && g.value).toEqual([]);
    expect(holding(["SECRETC", "4921"])).toEqual([]);
    expect(store).toBeDefined();
  });

  it("temp files left by a crash are removed on open, and a delete sweeps the record's temp files", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "keep", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, ".tmp"), { recursive: true });
    // A crash between write and rename leaves this behind.
    writeFileSync(join(root, ".tmp", `${rec.id}@personal.0123456789ab.tmp`), "SECRETT torn update");
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(holding(["SECRETT"])).toEqual([]);

    writeFileSync(join(root, ".tmp", "m-other.md.0123456789ab.tmp"), "SECRETU abandoned");
    await openStore();
    expect(readdirSync(join(root, ".tmp"))).toEqual([]);
  });
});

describe.skipIf(asRoot)("ADR 0001, store-wide: a deleted record leaves no trace of any of its versions", () => {
  it("title, tags and body of every version, failed update included, are nowhere under the root", async () => {
    const { store } = await openStore();
    const v1 = await store.write(PERSONAL, { namespace: "personal", title: "TITLEONE", tags: ["tagone"], body: "BODYONE", provenance: provenance("personal") });
    const rec = v1.ok ? v1.value : undefined!;
    await store.write(PERSONAL, { id: rec.id, namespace: "personal", title: "TITLETWO", tags: ["tagtwo"], body: "BODYTWO", provenance: provenance("personal") });
    const month = dirname(fileOf(rec.path));
    lock(month);
    const v3 = await store.write(PERSONAL, { id: rec.id, namespace: "personal", title: "TITLETHREE", tags: ["tagthree"], body: "BODYTHREE", provenance: provenance("personal") });
    expect(v3.ok).toBe(false);
    // The delete itself is interrupted too.
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleting");
    unlock(month);
    await openStore();
    const markers = ["TITLEONE", "tagone", "BODYONE", "TITLETWO", "tagtwo", "BODYTWO", "TITLETHREE", "tagthree", "BODYTHREE"];
    expect(holding(markers)).toEqual([]);
    expect(everyFile().some((f) => f.includes(".journal"))).toBe(true);
  });
});

describe("hand moves and hand-added files", () => {
  it("a file moved by hand to another month folder is a move, not a deletion", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Movable", body: "The Dell is tailnet node 8950.", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/2025/01"), { recursive: true });
    renameSync(fileOf(rec.path), join(root, "personal/2025/01", `${rec.id}.md`));

    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(scan.ok && scan.value.problems).toEqual([]);
    expect(existsSync(join(root, ".tombstones", `${rec.id}@personal.json`))).toBe(false);
    const read = await store.read(PERSONAL, rec.id);
    expect(read.ok && read.value.path).toBe(`2025/01/${rec.id}.md`);
    const s = await store.search(PERSONAL, { text: "tailnet" });
    expect(s.ok && s.value.map((h) => h.record.id)).toEqual([rec.id]);
    expect(journalLines().at(-1)).toMatchObject({ kind: "memory.changed-on-disk", ref: { id: rec.id, path: `personal/2025/01/${rec.id}.md` } });
  });

  it("a moved file is found by read() without a scan", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "moved quietly", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/2024/07"), { recursive: true });
    renameSync(fileOf(rec.path), join(root, "personal/2024/07", `${rec.id}.md`));
    const read = await store.read(PERSONAL, rec.id);
    expect(read.ok && read.value.body).toBe("moved quietly");
    expect(existsSync(join(root, ".tombstones", `${rec.id}@personal.json`))).toBe(false);
  });

  it("a genuine duplicate (both files exist) is a problem; the original stays served", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "the original", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/2025/02"), { recursive: true });
    copyFileSync(fileOf(rec.path), join(root, "personal/2025/02", `${rec.id}.md`));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: `personal/2025/02/${rec.id}.md`, problem: expect.stringMatching(/already used/) }]);
    const read = await store.read(PERSONAL, rec.id);
    expect(read.ok && read.value.path).toBe(rec.path);
    // Remove the original by hand: the copy takes over, nothing is deleted.
    rmSync(fileOf(rec.path));
    const scan2 = await store.scan(PERSONAL);
    expect(scan2.ok && scan2.value.removed).toEqual([]);
    const after = await store.read(PERSONAL, rec.id);
    expect(after.ok && after.value.path).toBe(`2025/02/${rec.id}.md`);
  });

  it("read() and delete() of a file added by hand work without a list, search or scan first", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/11"), { recursive: true });
    for (const id of ["m-hand-1", "m-hand-2"]) {
      writeFileSync(join(root, "personal/2026/11", `${id}.md`), `---\nid: ${id}\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\n\nhand added ${id}\n`);
    }
    const r = await store.read(PERSONAL, "m-hand-1");
    expect(r.ok && r.value.body).toBe("hand added m-hand-1\n");
    const d = await store.delete(PERSONAL, "m-hand-2", OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(join(root, "personal/2026/11/m-hand-2.md"))).toBe(false);
    // Out of scope stays out of reach.
    const other = await store.read({ namespaces: ["client"] }, "m-hand-1");
    expect(!other.ok && other.error.code).toBe("not-found");
  });

  it("a symlinked .md file is reported, never followed", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/11"), { recursive: true });
    const outside = join(root, "..", `${root.split("/").at(-1)}-outside.md`);
    writeFileSync(outside, `---\nid: m-link\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\nOUTSIDE CONTENT\n`);
    try {
      symlinkSync(outside, join(root, "personal/2026/11/m-link.md"));
      const scan = await store.scan(PERSONAL);
      expect(scan.ok && scan.value.problems).toEqual([{ file: "personal/2026/11/m-link.md", problem: expect.stringMatching(/symbolic link/) }]);
      expect((await store.read(PERSONAL, "m-link")).ok).toBe(false);
      const s = await store.search(PERSONAL, { text: "OUTSIDE" });
      expect(s.ok && s.value).toEqual([]);
    } finally {
      rmSync(outside, { force: true });
    }
  });
});

describe("problem reports never quote a file's content", () => {
  it("the frontmatter parser names a line and a reason only", () => {
    const bad = parseMemoryFile("---\n  - SECRETLINE 4921\n---\n");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.problem).toMatch(/line 2/);
    expect(!bad.ok && bad.problem).not.toMatch(/SECRETLINE|4921/);
  });

  it("store problems carry no frontmatter id or schema values from the file", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/11"), { recursive: true });
    writeFileSync(join(root, "personal/2026/11/m-a.md"), `---\nid: SECRET ID 4921\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\nx`);
    const prov = { ...provenance("personal"), SECRETKEY4921: "SECRETVALUE" };
    writeFileSync(join(root, "personal/2026/11/m-b.md"), `---\nid: m-b\nprovenance: ${JSON.stringify(prov)}\n---\nx`);
    const logs: string[] = [];
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems.map((p) => p.file).sort()).toEqual(["personal/2026/11/m-a.md", "personal/2026/11/m-b.md"]);
    expect(JSON.stringify(scan.ok && scan.value.problems)).not.toMatch(/SECRET|4921/);
    await FileMemoryStore.open({
      root,
      indexes: { grep: new GrepIndex() },
      bus: new RecordingBus(),
      validate: memoryValidators,
      journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
      log: (l) => logs.push(l),
    });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toMatch(/SECRET|4921/);
  });
});

describe("size limit: one memory file is at most 1 MiB", () => {
  it("refuses a write over the limit and does not read a bigger file on disk", async () => {
    const { store } = await openStore();
    const big = "x".repeat(1024 * 1024 + 1);
    const w = await store.write(PERSONAL, { namespace: "personal", body: big, provenance: provenance("personal") });
    expect(!w.ok && w.error.code).toBe("invalid-input");
    expect(holding(["xxxxxxxxxxxxxxxx"])).toEqual([]);

    mkdirSync(join(root, "personal/2026/11"), { recursive: true });
    writeFileSync(join(root, "personal/2026/11/m-huge.md"), `---\nid: m-huge\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\n${big}`);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: "personal/2026/11/m-huge.md", problem: expect.stringMatching(/larger than 1 MiB/) }]);
    expect((await store.read(PERSONAL, "m-huge")).ok).toBe(false);
  });
});
