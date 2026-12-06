// PR #5 review 4: a memory is its frontmatter id, not its file name (a file
// renamed by hand is followed; a memory removed only because its file
// vanished comes back with the file); a misfiled file is not its folder's
// namespace's to read or delete; an update says which fields it changed; a
// child namespace's scan never touches its parent's records.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
const WORK: MemoryScope = { namespaces: ["work"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
let root: string;

async function openStore() {
  const bus = new RecordingBus();
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
  });
  return { store, bus };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
const tombstones = () => (existsSync(join(root, ".tombstones")) ? readdirSync(join(root, ".tombstones")) : []);
function journal(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
}
const hits = async (store: FileMemoryStore, scope: MemoryScope, text: string) => {
  const s = await store.search(scope, { text });
  return s.ok ? s.value.map((h) => h.record.id) : s.error.message;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review4-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a memory is its frontmatter id: a file renamed by hand is followed", () => {
  it("renamed like Obsidian's inline title, then back, with a restart in between: served all along, never deleted", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Dell", body: "RENAMEMARK Dell is tailnet node 8950", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const original = fileOf(rec.path);
    const renamed = join(dirname(original), "Dell tailnet.md");
    renameSync(original, renamed);

    expect(await hits(store, PERSONAL, "RENAMEMARK")).toEqual([rec.id]);
    const r1 = await store.read(PERSONAL, rec.id);
    expect(r1.ok && r1.value.path).toBe(`${dirname(rec.path)}/Dell tailnet.md`);
    expect(tombstones()).toEqual([]);

    const { store: again } = await openStore();
    const r2 = await again.read(PERSONAL, rec.id);
    expect(r2.ok && r2.value.body).toBe("RENAMEMARK Dell is tailnet node 8950");
    const scan = await again.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([]);

    renameSync(renamed, original);
    expect(await hits(again, PERSONAL, "RENAMEMARK")).toEqual([rec.id]);
    const r3 = await again.read(PERSONAL, rec.id);
    expect(r3.ok && r3.value.path).toBe(rec.path);
    expect(tombstones()).toEqual([]);
    expect(bus.events.filter((e) => e.type === "memory.deleted")).toEqual([]);
    // The name the owner typed never reaches the journal.
    expect(JSON.stringify(journal())).not.toContain("Dell");
  });

  it("renamed with no scan in between: read() finds it, and an update writes it where it now sits", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "before", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const renamed = join(dirname(fileOf(rec.path)), "My note.md");
    renameSync(fileOf(rec.path), renamed);
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "after", provenance: provenance("personal") });
    expect(u.ok && u.value.path).toBe(`${dirname(rec.path)}/My note.md`);
    expect(readFileSync(renamed, "utf8")).toContain("after");
    expect(existsSync(fileOf(rec.path))).toBe(false);
  });

  it("an editor's unlink-then-write between two scans: the memory comes back with its file", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "UNLINKMARK", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const bytes = readFileSync(fileOf(rec.path));
    rmSync(fileOf(rec.path));
    const s1 = await store.scan(PERSONAL);
    expect(s1.ok && s1.value.removed).toEqual([rec.id]);
    expect(tombstones()).toEqual([`${rec.id}@personal.json`]);

    writeFileSync(fileOf(rec.path), bytes);
    const s2 = await store.scan(PERSONAL);
    expect(s2.ok && s2.value.changed).toEqual([rec.id]);
    expect(s2.ok && s2.value.problems).toEqual([]);
    expect(tombstones()).toEqual([]);
    expect(await hits(store, PERSONAL, "UNLINKMARK")).toEqual([rec.id]);
    expect(journal().map((l) => l.kind)).toContain("memory.restored-on-disk");
    expect(bus.events.filter((e) => e.type === "memory.written").length).toBe(2);
  });

  it("removed, restart, written back: read() brings it back without a scan", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "back", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const bytes = readFileSync(fileOf(rec.path));
    rmSync(fileOf(rec.path));
    await store.scan(PERSONAL);
    const { store: again } = await openStore();
    writeFileSync(join(dirname(fileOf(rec.path)), "back again.md"), bytes);
    const r = await again.read(PERSONAL, rec.id);
    expect(r.ok && r.value.body).toBe("back");
    expect(tombstones()).toEqual([]);
  });

  it("unlink-then-write within one scan: nothing is deleted", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "same", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const bytes = readFileSync(fileOf(rec.path));
    rmSync(fileOf(rec.path));
    writeFileSync(fileOf(rec.path), bytes);
    const s = await store.scan(PERSONAL);
    expect(s.ok && s.value.removed).toEqual([]);
    expect(tombstones()).toEqual([]);
    expect((await store.read(PERSONAL, rec.id)).ok).toBe(true);
  });

  it("renamed to <id>.backup.md (a copy's name) and back: removed, then restored", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "BACKUPMARK", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const backup = fileOf(rec.path).replace(/\.md$/, ".backup.md");
    renameSync(fileOf(rec.path), backup);
    const s1 = await store.scan(PERSONAL);
    expect(s1.ok && s1.value.removed).toEqual([rec.id]);
    expect(s1.ok && s1.value.problems.find((p) => p.file.endsWith(".backup.md"))?.problem).toMatch(/copy/);
    renameSync(backup, fileOf(rec.path));
    const s2 = await store.scan(PERSONAL);
    expect(s2.ok && s2.value.changed).toEqual([rec.id]);
    expect((await store.read(PERSONAL, rec.id)).ok).toBe(true);
  });

  it("a delete the owner asks for stays final: the file coming back is hidden and reported", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "FINALMARK", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const bytes = readFileSync(fileOf(rec.path));
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    writeFileSync(join(dirname(fileOf(rec.path)), "restored.md"), bytes);
    const s = await store.scan(PERSONAL);
    expect(s.ok && s.value.changed).toEqual([]);
    expect(s.ok && s.value.problems.find((p) => p.file.endsWith("restored.md"))?.problem).toMatch(/was deleted/);
    const r = await store.read(PERSONAL, rec.id);
    expect(!r.ok && r.error.code).toBe("not-found");
    expect(await hits(store, PERSONAL, "FINALMARK")).toEqual([]);
    const { store: again } = await openStore();
    expect((await again.read(PERSONAL, rec.id)).ok).toBe(false);
  });

  it("a delete the owner asks for removes a renamed file too", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "gone", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const renamed = join(dirname(fileOf(rec.path)), "Renamed by hand.md");
    renameSync(fileOf(rec.path), renamed);
    await store.scan(PERSONAL);
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(renamed)).toBe(false);
  });

  it("a note without frontmatter is not served and is reported", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal"), { recursive: true });
    writeFileSync(join(root, "personal", "shopping list.md"), "milk\n");
    const s = await store.scan(PERSONAL);
    expect(s.ok && s.value.problems).toEqual([{ file: "personal/shopping list.md", problem: expect.stringMatching(/frontmatter/) }]);
  });
});

describe("a misfiled file belongs to the namespace its provenance names", () => {
  it("a work memory moved into personal/: personal cannot read or delete it; work can delete it", async () => {
    const { store } = await openStore();
    const w = await store.write(WORK, { namespace: "work", body: "WORKMARK secret plan", provenance: provenance("work") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/inbox"), { recursive: true });
    const misfiled = join(root, "personal/inbox", `${rec.id}.md`);
    renameSync(fileOf(rec.path, "work"), misfiled);
    await store.scan(WORK);

    const rp = await store.read(PERSONAL, rec.id);
    expect(!rp.ok && rp.error.code).toBe("not-found");
    const dp = await store.delete(PERSONAL, rec.id, OWNER);
    expect(!dp.ok && dp.error.code).toBe("not-found");
    expect(existsSync(misfiled)).toBe(true);
    const sp = await store.scan(PERSONAL);
    expect(sp.ok && JSON.stringify(sp.value)).not.toContain(rec.id);
    expect(await hits(store, PERSONAL, "WORKMARK")).toEqual([]);

    // Misfiled: reported only to a caller who can see both its folder and its namespace (review 7).
    const sw = await store.scan(WORK);
    expect(sw.ok && sw.value.problems).toEqual([]);
    const sb = await store.scan({ namespaces: ["personal", "work"] });
    expect(sb.ok && sb.value.problems).toEqual([{ file: `personal/inbox/${rec.id}.md`, problem: expect.stringMatching(/namespace/) }]);
    const dw = await store.delete(WORK, rec.id, OWNER);
    expect(dw.ok && dw.value.deletion.state).toBe("deleted");
    expect(existsSync(misfiled)).toBe(false);
  });

  it("the same after a restart, before any scan", async () => {
    const { store } = await openStore();
    const w = await store.write(WORK, { namespace: "work", body: "secret", provenance: provenance("work") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal"), { recursive: true });
    const misfiled = join(root, "personal", "plan.md");
    renameSync(fileOf(rec.path, "work"), misfiled);
    const { store: again } = await openStore();
    const dp = await again.delete(PERSONAL, rec.id, OWNER);
    expect(!dp.ok && dp.error.code).toBe("not-found");
    expect(existsSync(misfiled)).toBe(true);
    const dw = await again.delete(WORK, rec.id, OWNER);
    expect(dw.ok && dw.value.deletion.state).toBe("deleted");
    expect(existsSync(misfiled)).toBe(false);
  });
});

describe("an update records which fields it changed", () => {
  it("a device changing observedAt is named in lastEdit; the author of the provenance is kept", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "CMARK", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const device = { kind: "device" as const, id: "phone" };
    const u = await store.write(PERSONAL, {
      id: rec.id,
      namespace: "personal",
      body: "CMARK",
      provenance: { ...provenance("personal"), author: device, source: { kind: "capture", ref: "hub-api" }, observedAt: "2001-01-01T00:00:00Z" },
    });
    expect(u.ok && u.value.provenance.author).toEqual(rec.provenance.author);
    expect(u.ok && u.value.provenance.observedAt).toBe("2001-01-01T00:00:00Z");
    expect(u.ok && u.value.lastEdit?.author).toEqual(device);
    expect(u.ok && u.value.lastEdit?.fields).toEqual(["observedAt"]);
    const r = await store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.lastEdit?.fields).toEqual(["observedAt"]);
  });

  it("lists every field that changed, and none when nothing did", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "t", body: "a", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "b", tags: ["x"], clear: ["title"], provenance: provenance("personal") });
    expect(u.ok && u.value.lastEdit?.fields).toEqual(["body", "title", "tags"]);
    const same = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "b", provenance: provenance("personal") });
    expect(same.ok && same.value.lastEdit?.fields).toEqual([]);
  });
});

describe("a child namespace's scan never touches its parent's records", () => {
  it("a parent's file inside the child's folder is not counted, re-indexed, journaled or announced by the child", async () => {
    const { store, bus } = await openStore();
    const P: MemoryScope = { namespaces: ["taxes"] };
    const year = String(new Date().getUTCFullYear());
    const C: MemoryScope = { namespaces: [`taxes/${year}`] };
    const a = await store.write(P, { namespace: "taxes", body: "parent", provenance: provenance("taxes") });
    const parent = a.ok ? a.value : undefined!;
    const c = await store.write(C, { namespace: `taxes/${year}`, body: "child", provenance: provenance(`taxes/${year}`) });
    expect(c.ok).toBe(true);
    // The parent's file sits in taxes/<yyyy>/<mm>/, inside the child's folder.
    expect(parent.path.startsWith(`${year}/`)).toBe(true);
    const f = fileOf(parent.path, "taxes");
    writeFileSync(f, `${readFileSync(f, "utf8")}\nedited by hand\n`);
    const linesBefore = journal().length;
    const eventsBefore = bus.events.length;
    const s = await store.scan(C);
    expect(s.ok && s.value.files).toBe(1);
    expect(s.ok && s.value.changed).toEqual([]);
    const r = await store.read(C, parent.id);
    expect(!r.ok && r.error.code).toBe("not-found");
    expect(journal().length).toBe(linesBefore);
    expect(bus.events.length).toBe(eventsBefore);
    // The parent's own scan still sees the edit.
    const sp = await store.scan(P);
    expect(sp.ok && sp.value.changed).toEqual([parent.id]);
  });
});
