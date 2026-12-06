// PR #5 review 3: a file moved or renamed by hand is never deleted by Nova,
// an update never replaces the provenance of a file it cannot read, a child
// namespace never sees its parent's records, and updatedAt is never before
// createdAt.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { Provenance } from "@nova/contracts/schemas/common";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
let root: string;

async function openStore(now?: () => Date) {
  const bus = new RecordingBus();
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
    ...(now ? { now } : {}),
  });
  return { store, bus };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
const tombstones = () => (existsSync(join(root, ".tombstones")) ? readdirSync(join(root, ".tombstones")) : []);
const listed = async (store: FileMemoryStore, scope: MemoryScope) => {
  const l = await store.list(scope);
  return l.ok ? l.value.map((r) => r.id).sort() : l.error.message;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review3-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a file moved or renamed by hand is never deleted by Nova", () => {
  it("moved out of the layout (personal/archive/<id>.md): followed, served at its new path, also after a restart", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "MARKER-MOVED keep me", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/archive"), { recursive: true });
    const dst = join(root, "personal/archive", `${rec.id}.md`);
    renameSync(fileOf(rec.path), dst);

    expect(await listed(store, PERSONAL)).toEqual([rec.id]);
    expect(existsSync(dst)).toBe(true);
    expect(tombstones()).toEqual([]);
    const r = await store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.path).toBe(`archive/${rec.id}.md`);
    const s = await store.search(PERSONAL, { text: "MARKER-MOVED" });
    expect(s.ok && s.value.map((h) => h.record.id)).toEqual([rec.id]);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(scan.ok && scan.value.problems).toEqual([]);

    // An update writes it where it now sits.
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "MARKER-MOVED edited", provenance: provenance("personal") });
    expect(u.ok && u.value.path).toBe(`archive/${rec.id}.md`);
    expect(readFileSync(dst, "utf8")).toMatch(/MARKER-MOVED edited/);

    const again = await openStore();
    expect(await listed(again.store, PERSONAL)).toEqual([rec.id]);
  });

  it("a file moved without a scan in between is found by read() wherever it sits in the namespace", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "moved deep", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/old/stuff"), { recursive: true });
    renameSync(fileOf(rec.path), join(root, "personal/old/stuff", `${rec.id}.md`));
    const r = await store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.path).toBe(`old/stuff/${rec.id}.md`);
    expect(tombstones()).toEqual([]);
  });

  it("renamed to <id>.backup.md: the record is gone, the renamed file is kept and reported, never removed", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "A", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const backup = fileOf(rec.path).replace(/\.md$/, ".backup.md");
    renameSync(fileOf(rec.path), backup);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([rec.id]);
    expect(existsSync(backup)).toBe(true);
    expect(scan.ok && scan.value.problems.map((p) => p.file)).toContain(`personal/${rec.path.replace(/\.md$/, ".backup.md")}`);
    expect(bus.events.filter((e) => e.type === "memory.deleted").length).toBe(1);
    // And after a restart, still there.
    await openStore();
    expect(existsSync(backup)).toBe(true);
  });

  it("renaming the year folder moves every record in it; nothing is removed", async () => {
    const { store } = await openStore();
    const a = await store.write(PERSONAL, { namespace: "personal", body: "A", provenance: provenance("personal") });
    const b = await store.write(PERSONAL, { namespace: "personal", body: "B", provenance: provenance("personal") });
    const ra = a.ok ? a.value : undefined!;
    const rb = b.ok ? b.value : undefined!;
    const year = ra.path.split("/")[0]!;
    renameSync(join(root, "personal", year), join(root, "personal", `${year}-old`));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(tombstones()).toEqual([]);
    expect(await listed(store, PERSONAL)).toEqual([ra.id, rb.id].sort());
    expect(existsSync(join(root, "personal", `${year}-old`, rb.path.slice(year.length + 1)))).toBe(true);
    const r = await store.read(PERSONAL, rb.id);
    expect(r.ok && r.value.path).toBe(`${year}-old/${rb.path.slice(year.length + 1)}`);
  });

  it("renaming the year folder and a file in it to <id>.backup.md (the reviewer's probe): both files survive", async () => {
    const { store } = await openStore();
    const a = await store.write(PERSONAL, { namespace: "personal", body: "A", provenance: provenance("personal") });
    const b = await store.write(PERSONAL, { namespace: "personal", body: "B", provenance: provenance("personal") });
    const ra = a.ok ? a.value : undefined!;
    const rb = b.ok ? b.value : undefined!;
    const backup = fileOf(ra.path).replace(/\.md$/, ".backup.md");
    renameSync(fileOf(ra.path), backup);
    const year = ra.path.split("/")[0]!;
    renameSync(join(root, "personal", year), join(root, "personal", `${year}-old`));
    await store.scan(PERSONAL);
    expect(existsSync(backup.replace(`/${year}/`, `/${year}-old/`))).toBe(true);
    expect(existsSync(join(root, "personal", `${year}-old`, rb.path.slice(year.length + 1)))).toBe(true);
    expect(await listed(store, PERSONAL)).toEqual([rb.id]);
  });

  it("moved into another namespace's folder: not served there, reported only to a caller who sees both, not deleted", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "wandered", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "work"), { recursive: true });
    const dst = join(root, "work", `${rec.id}.md`);
    renameSync(fileOf(rec.path), dst);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(tombstones()).toEqual([]);
    expect(existsSync(dst)).toBe(true);
    expect(await listed(store, { namespaces: ["work"] })).toEqual([]);
    // It is personal's memory in work's folder: only a caller who can see both is told where it is (review 7).
    const ws = await store.scan({ namespaces: ["work"] });
    expect(ws.ok && ws.value.problems).toEqual([]);
    const ps = await store.scan(PERSONAL);
    expect(ps.ok && ps.value.problems).toEqual([]);
    const both = await store.scan({ namespaces: ["personal", "work"] });
    expect(both.ok && both.value.problems).toEqual([{ file: `work/${rec.id}.md`, problem: expect.stringMatching(/namespace/) }]);
  });

  it("a file removed by hand removes nothing else: its conflict copy is kept", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-hand", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const conflict = fileOf(rec.path).replace(".md", ".sync-conflict-20261206-120000-ABCDEFG.md");
    writeFileSync(conflict, readFileSync(fileOf(rec.path)));
    rmSync(fileOf(rec.path));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([rec.id]);
    expect(existsSync(conflict)).toBe(true);
    const t = JSON.parse(readFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), "utf8"));
    expect(t.deletion.state).toBe("deleted");
  });

  it("a delete the owner asks for still removes the moved file and its copies", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-owner-delete", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    mkdirSync(join(root, "personal/archive"), { recursive: true });
    const dst = join(root, "personal/archive", `${rec.id}.md`);
    renameSync(fileOf(rec.path), dst);
    const copy = join(root, "personal/archive", `${rec.id}.orig.md`);
    writeFileSync(copy, readFileSync(dst));
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(dst)).toBe(false);
    expect(existsSync(copy)).toBe(false);
  });
});

describe("an update never replaces the provenance of a file it cannot read", () => {
  it("a file with a frontmatter problem refuses the update with a conflict and is left as it is", async () => {
    const { store } = await openStore();
    const p0: Provenance = { source: { kind: "connector", ref: "gmail-msg-123" }, createdAt: "2020-01-01T00:00:00Z", namespace: "personal", author: { kind: "service", id: "gmail" } };
    const a = await store.write(PERSONAL, { namespace: "personal", body: "from gmail", provenance: p0 });
    const rec = a.ok ? a.value : undefined!;
    const f = fileOf(rec.path);
    writeFileSync(f, readFileSync(f, "utf8").replace(/^(id: .*)$/m, "$1\ntitle: [unclosed\naliases: keep-me"));
    const broken = readFileSync(f, "utf8");
    await store.scan(PERSONAL);
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "fixed via api", provenance: provenance("personal") });
    expect(!u.ok && u.error.code).toBe("conflict");
    expect(!u.ok && u.error.message).toMatch(/fix it by hand first/);
    expect(readFileSync(f, "utf8")).toBe(broken);
  });

  it("the same without a scan first", async () => {
    const { store } = await openStore();
    const a = await store.write(PERSONAL, { namespace: "personal", body: "x", provenance: provenance("personal") });
    const rec = a.ok ? a.value : undefined!;
    writeFileSync(fileOf(rec.path), "no frontmatter at all");
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "y", provenance: provenance("personal") });
    expect(!u.ok && u.error.code).toBe("conflict");
    expect(readFileSync(fileOf(rec.path), "utf8")).toBe("no frontmatter at all");
  });
});

describe("a child namespace never sees its parent's records", () => {
  const P: MemoryScope = { namespaces: ["taxes"] };
  const C: MemoryScope = { namespaces: ["taxes/2026"] };

  it("a child named like a year: its scans, lists and reads never return the parent's records or problems", async () => {
    const { store } = await openStore();
    const a = await store.write(P, { namespace: "taxes", body: "parent secret", provenance: provenance("taxes") });
    const parent = a.ok ? a.value : undefined!;
    const c = await store.write(C, { namespace: "taxes/2026", body: "child note", provenance: provenance("taxes/2026") });
    const child = c.ok ? c.value : undefined!;
    const f = fileOf(parent.path, "taxes");
    await store.scan(C);
    writeFileSync(f, `${readFileSync(f, "utf8")}\nedited by hand\n`);
    const r = await store.scan(C);
    expect(r.ok && r.value.changed).toEqual([]);
    expect(r.ok && JSON.stringify(r.value)).not.toContain(parent.id);
    expect(await listed(store, C)).toEqual([child.id]);
    const rd = await store.read(C, parent.id);
    expect(!rd.ok && rd.error.code).toBe("not-found");
    const s = await store.search(C, { text: "secret" });
    expect(s.ok && s.value).toEqual([]);

    writeFileSync(f, "no frontmatter");
    const r2 = await store.scan(C);
    expect(r2.ok && JSON.stringify(r2.value)).not.toContain(parent.id);
    const rp = await store.scan(P);
    expect(rp.ok && rp.value.problems.map((p) => p.file)).toContain(`taxes/${parent.path}`);
    expect(await listed(store, P)).toEqual([child.id]);
  });

  it("a parent record moved into a child's folder stays the parent's", async () => {
    const { store } = await openStore();
    const a = await store.write(P, { namespace: "taxes", body: "parent moved", provenance: provenance("taxes") });
    const parent = a.ok ? a.value : undefined!;
    mkdirSync(join(root, "taxes/receipts"), { recursive: true });
    renameSync(fileOf(parent.path, "taxes"), join(root, "taxes/receipts", `${parent.id}.md`));
    const C2: MemoryScope = { namespaces: ["taxes/receipts"] };
    const r = await store.scan(C2);
    expect(r.ok && JSON.stringify(r.value)).not.toContain(parent.id);
    expect(await listed(store, C2)).toEqual([]);
    expect(await listed(store, P)).toEqual([parent.id]);
    const rp = await store.read(P, parent.id);
    expect(rp.ok && rp.value.namespace).toBe("taxes");
    expect(rp.ok && rp.value.path).toBe(`receipts/${parent.id}.md`);
  });
});

describe("updatedAt is never before createdAt", () => {
  it("takes the write's own clock reading, and keeps it after a restart", async () => {
    const clock = () => new Date("2031-03-04T05:06:07.000Z");
    const { store } = await openStore(clock);
    const prov: Provenance = { ...provenance("personal"), createdAt: "2031-03-04T05:06:07.000Z" };
    const w = await store.write(PERSONAL, { namespace: "personal", body: "future", provenance: prov });
    const rec = w.ok ? w.value : undefined!;
    expect(rec.updatedAt >= rec.provenance.createdAt).toBe(true);
    expect(rec.updatedAt).toBe("2031-03-04T05:06:07.000Z");
    const again = await openStore(clock);
    const r = await again.store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.updatedAt).toBe("2031-03-04T05:06:07.000Z");
  });

  it("a hand-made file whose createdAt is after its mtime reports updatedAt = createdAt", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/12"), { recursive: true });
    const prov = { ...provenance("personal"), createdAt: "2099-01-01T00:00:00Z" };
    writeFileSync(join(root, "personal/2026/12/m-future.md"), `---\nid: m-future\nprovenance: ${JSON.stringify(prov)}\n---\nfrom the future\n`);
    const r = await store.read(PERSONAL, "m-future");
    expect(r.ok && r.value.updatedAt).toBe("2099-01-01T00:00:00.000Z");
  });
});
