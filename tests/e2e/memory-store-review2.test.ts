// PR #5 review 2: "could not read" is never "gone", provenance survives an
// update, links are never followed, deletion sweeps every copy named for the
// record, logs name no note, and updates merge and can be guarded by hash.
//
// The chmod-based cases need a non-root user (root ignores permissions).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { Provenance } from "@nova/contracts/schemas/common";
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
const chmodded: string[] = [];
const extraDirs: string[] = [];

async function openStore(logs: string[] = []) {
  const bus = new RecordingBus();
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
    log: (l) => logs.push(l),
  });
  return { store, bus, logs };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
const shut = (p: string) => {
  chmodSync(p, 0o000);
  chmodded.push(p);
};
const reopen = (p: string, mode = 0o755) => chmodSync(p, mode);

function everyFile(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(join(dir, e.name)) : [join(dir, e.name)]));
}
const holding = (marker: string) => everyFile().filter((f) => readFileSync(f, "latin1").includes(marker));
const tombstones = () => (existsSync(join(root, ".tombstones")) ? readdirSync(join(root, ".tombstones")) : []);

const connector = (ns: string): Provenance => ({
  source: { kind: "connector", ref: "gmail-msg-1842" },
  createdAt: "2025-01-01T00:00:00Z",
  observedAt: "2024-03-01T00:00:00Z",
  namespace: ns,
  author: { kind: "service", id: "mail" },
});
const ownerEdit = (ns: string): Provenance => ({
  source: { kind: "owner-edit", ref: "hub-api" },
  createdAt: "2026-12-06T10:00:00Z",
  namespace: ns,
  author: { kind: "owner", id: "jeremy" },
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review2-"));
});
afterEach(() => {
  for (const p of chmodded.splice(0)) {
    try {
      chmodSync(p, 0o755);
    } catch {
      // already gone
    }
  }
  rmSync(root, { recursive: true, force: true });
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(asRoot)("B1: a folder that cannot be read is not a folder that is empty", () => {
  it("an unreadable year folder: records not served, none tombstoned, all back once readable and after a restart", async () => {
    const { store, bus } = await openStore();
    const ids: string[] = [];
    for (const b of ["alpha", "beta", "gamma"]) {
      const w = await store.write(PERSONAL, { namespace: "personal", body: b, provenance: provenance("personal") });
      if (w.ok) ids.push(w.value.id);
    }
    const rec = await store.read(PERSONAL, ids[0]!);
    const year = join(root, "personal", rec.ok ? rec.value.path.split("/")[0]! : "");
    shut(year);

    const l1 = await store.list(PERSONAL);
    expect(l1.ok && l1.value).toEqual([]);
    expect((await store.search(PERSONAL, { text: "alpha" })).ok).toBe(true);
    const s1 = await store.search(PERSONAL, { text: "alpha" });
    expect(s1.ok && s1.value).toEqual([]);
    const health = await store.health();
    expect(health.status).toBe("degraded");
    expect(health.message).toMatch(/cannot be read/);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(scan.ok && scan.value.problems.map((p) => p.file)).toContain(`personal/${year.split("/").at(-1)}`);
    const read = await store.read(PERSONAL, ids[0]!);
    expect(!read.ok && read.error.code).toBe("unavailable");
    expect(tombstones()).toEqual([]);
    expect(bus.events.filter((e) => e.type === "memory.deleted")).toEqual([]);

    reopen(year);
    const l2 = await store.list(PERSONAL);
    expect(l2.ok && l2.value.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect((await store.health()).status).toBe("healthy");
    const again = await openStore();
    const l3 = await again.store.list(PERSONAL);
    expect(l3.ok && l3.value.length).toBe(3);
    expect(tombstones()).toEqual([]);
  });

  it("a restart while a folder is unreadable tombstones nothing", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "delta", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    shut(month);
    const during = await openStore();
    const l = await during.store.list(PERSONAL);
    expect(l.ok && l.value).toEqual([]);
    expect((await during.store.health()).status).toBe("degraded");
    reopen(month);
    const l2 = await during.store.list(PERSONAL);
    expect(l2.ok && l2.value.map((r) => r.id)).toEqual([rec.id]);
    expect(tombstones()).toEqual([]);
  });

  it("deleting a record whose folder cannot be read stays 'deleting' with the store pending until the file is really gone", async () => {
    const { store, bus } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "PIN", body: "SECRET-PIN-4321", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    shut(month);

    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion).toMatchObject({ state: "deleting", pending: ["store"] });
    expect((await store.health()).status).toBe("degraded");
    expect(bus.events.filter((e) => e.type === "memory.deleted")).toEqual([]);
    const r = await store.read(PERSONAL, rec.id);
    expect(!r.ok && r.error.code).toBe("not-found");

    reopen(month);
    expect(existsSync(fileOf(rec.path))).toBe(true); // honestly not deleted yet
    const again = await store.delete(PERSONAL, rec.id, OWNER);
    expect(again.ok && again.value.deletion.state).toBe("deleted");
    expect(existsSync(fileOf(rec.path))).toBe(false);
    expect(holding("SECRET-PIN-4321")).toEqual([]);
  });

  it("a record file that cannot be read is reported, not tombstoned", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "epsilon", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    shut(fileOf(rec.path));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([]);
    expect(tombstones()).toEqual([]);
    reopen(fileOf(rec.path), 0o644);
    const r = await store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.body).toBe("epsilon");
  });

  it("an unreadable .tombstones folder fails open(): deleted records never come back", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-gone", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const text = readFileSync(fileOf(rec.path), "utf8");
    await store.delete(PERSONAL, rec.id, OWNER);
    writeFileSync(fileOf(rec.path), text); // an old backup restores it
    shut(join(root, ".tombstones"));
    await expect(openStore()).rejects.toThrow(/tombstones/);
  });

  it("one unreadable tombstone keeps its record hidden and degrades health", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-hidden", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const text = readFileSync(fileOf(rec.path), "utf8");
    await store.delete(PERSONAL, rec.id, OWNER);
    writeFileSync(fileOf(rec.path), text);
    shut(join(root, ".tombstones", `${rec.id}.json`));
    const again = await openStore();
    expect((await again.store.read(PERSONAL, rec.id)).ok).toBe(false);
    const s = await again.store.search(PERSONAL, { text: "SECRET-hidden" });
    expect(s.ok && s.value).toEqual([]);
    expect((await again.store.health()).status).toBe("degraded");
  });
});

describe("B2: an update keeps where the memory came from and records the edit", () => {
  it("an owner edit of a connector-sourced memory keeps its provenance and adds lastEdit", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "Flight", body: "Flight on 3 March", provenance: connector("personal") });
    const rec = w.ok ? w.value : undefined!;
    const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "Flight on 4 March", provenance: ownerEdit("personal") });
    expect(u.ok).toBe(true);
    const up = u.ok ? u.value : undefined!;
    expect(up.provenance).toEqual(connector("personal"));
    expect(up.lastEdit).toMatchObject({ author: { kind: "owner", id: "jeremy" }, source: { kind: "owner-edit", ref: "hub-api" } });
    expect(typeof up.lastEdit?.at).toBe("string");
    const file = parseMemoryFile(readFileSync(fileOf(up.path), "utf8"));
    expect(file.ok && file.file.provenance).toEqual(connector("personal"));
    const again = await openStore();
    const r = await again.store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.provenance).toEqual(connector("personal"));
    expect(r.ok && r.value.lastEdit?.author).toEqual({ kind: "owner", id: "jeremy" });
    expect(r.ok && r.value.body).toBe("Flight on 4 March");
  });

  it("a new record has no lastEdit", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "x", provenance: connector("personal") });
    expect(w.ok && w.value.lastEdit).toBeUndefined();
  });
});

describe("update semantics: merge, clear, and a content-hash guard", () => {
  it("omitted title, tags and observedAt are kept; clear removes them; a given observedAt replaces it", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", title: "T", tags: ["a"], body: "one", provenance: connector("personal") });
    const id = w.ok ? w.value.id : "";
    const u1 = await store.write(PERSONAL, { id, namespace: "personal", body: "two", provenance: ownerEdit("personal") });
    expect(u1.ok && [u1.value.title, u1.value.tags, u1.value.provenance.observedAt]).toEqual(["T", ["a"], "2024-03-01T00:00:00Z"]);
    const u2 = await store.write(PERSONAL, { id, namespace: "personal", body: "three", provenance: { ...ownerEdit("personal"), observedAt: "2024-04-01T00:00:00Z" } });
    expect(u2.ok && u2.value.provenance.observedAt).toBe("2024-04-01T00:00:00Z");
    const u3 = await store.write(PERSONAL, { id, namespace: "personal", body: "four", provenance: ownerEdit("personal"), clear: ["title", "tags", "observedAt"] });
    expect(u3.ok && [u3.value.title, u3.value.tags, u3.value.provenance.observedAt]).toEqual([undefined, undefined, undefined]);
    expect(u3.ok && u3.value.provenance.source).toEqual({ kind: "connector", ref: "gmail-msg-1842" });
  });

  it("expectedContentSha256 refuses an update over a hand edit (conflict) and accepts the current hash", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "original", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    writeFileSync(fileOf(rec.path), readFileSync(fileOf(rec.path), "utf8").replace("original", "hand edited"));
    const stale = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "api", provenance: provenance("personal"), expectedContentSha256: rec.contentSha256! });
    expect(!stale.ok && stale.error.code).toBe("conflict");
    expect(readFileSync(fileOf(rec.path), "utf8")).toContain("hand edited");
    const cur = await store.read(PERSONAL, rec.id);
    const fresh = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "api", provenance: provenance("personal"), expectedContentSha256: cur.ok ? cur.value.contentSha256! : "" });
    expect(fresh.ok && fresh.value.body).toBe("api");
  });

  it("CRLF bodies come back the same from write and read", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "line one\r\nline two\r\n", provenance: provenance("personal") });
    const r = await store.read(PERSONAL, w.ok ? w.value.id : "");
    expect(w.ok && w.value.body).toBe("line one\nline two\n");
    expect(r.ok && r.value.body).toBe(w.ok && w.value.body);
    expect(r.ok && r.value.contentSha256).toBe(w.ok && w.value.contentSha256);
  });

  it("route words are reserved: a file named search.md or scan.md is reported, and the ids are refused on write", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/11"), { recursive: true });
    writeFileSync(join(root, "personal/2026/11/search.md"), `---\nid: search\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\nx\n`);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: "personal/2026/11/search.md", problem: expect.stringMatching(/reserved/) }]);
    const w = await store.write(PERSONAL, { id: "scan", namespace: "personal", body: "x", provenance: provenance("personal") });
    expect(!w.ok && w.error.code).toBe("invalid-input");
  });
});

describe("links are never followed, at any depth", () => {
  function outsideTree(): string {
    const outside = mkdtempSync(join(tmpdir(), "nova-memory-outside-"));
    extraDirs.push(outside);
    mkdirSync(join(outside, "2026/12"), { recursive: true });
    writeFileSync(join(outside, "2026/12/m-out.md"), `---\nid: m-out\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\n\nOUTSIDE secret\n`);
    return outside;
  }

  it("a symlinked namespace folder is reported; nothing behind it is served, written or deleted", async () => {
    const outside = outsideTree();
    symlinkSync(outside, join(root, "personal"));
    const { store } = await openStore();
    const s = await store.search(PERSONAL, { text: "OUTSIDE" });
    expect(s.ok && s.value).toEqual([]);
    expect((await store.read(PERSONAL, "m-out")).ok).toBe(false);
    const d = await store.delete(PERSONAL, "m-out", OWNER);
    expect(d.ok).toBe(false);
    expect(existsSync(join(outside, "2026/12/m-out.md"))).toBe(true);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: "personal", problem: expect.stringMatching(/symbolic link/) }]);
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-should-not-leave", provenance: provenance("personal") });
    expect(w.ok).toBe(false);
    expect(readdirSync(join(outside, "2026/12"))).toEqual(["m-out.md"]);
  });

  it("a symlinked year folder inside a real namespace is reported and not followed", async () => {
    const outside = outsideTree();
    mkdirSync(join(root, "personal"), { recursive: true });
    symlinkSync(outside, join(root, "personal/2025"));
    const { store } = await openStore();
    const l = await store.list(PERSONAL);
    expect(l.ok && l.value).toEqual([]);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: "personal/2025", problem: expect.stringMatching(/symbolic link/) }]);
  });

  it("a folder swapped for a link after the record was catalogued is not followed", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "inside", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const month = dirname(fileOf(rec.path));
    const outside = mkdtempSync(join(tmpdir(), "nova-memory-outside-"));
    extraDirs.push(outside);
    writeFileSync(join(outside, `${rec.id}.md`), readFileSync(fileOf(rec.path), "utf8").replace("inside", "OUTSIDE"));
    rmSync(month, { recursive: true });
    symlinkSync(outside, month);
    const r = await store.read(PERSONAL, rec.id);
    expect(r.ok && r.value.body).not.toBe("OUTSIDE");
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok).toBe(true);
    expect(existsSync(join(outside, `${rec.id}.md`))).toBe(true);
  });
});

describe("deletion sweeps every copy named for the record", () => {
  it("removes <id>.md and its <id>.*.md variants (Syncthing conflict copies) anywhere in the namespace folder", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-conflict", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const text = readFileSync(fileOf(rec.path), "utf8");
    const conflict = fileOf(rec.path).replace(".md", ".sync-conflict-20261206-120000-ABCDEFG.md");
    writeFileSync(conflict, text);
    mkdirSync(join(root, "personal/old"), { recursive: true });
    writeFileSync(join(root, "personal/old", `${rec.id}.orig.md`), text);
    const d = await store.delete(PERSONAL, rec.id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(conflict)).toBe(false);
    expect(holding("SECRET-conflict")).toEqual([]);
  });

  it("a file removed by hand also takes its conflict copies with it", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "SECRET-hand", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const conflict = fileOf(rec.path).replace(".md", ".sync-conflict-20261206-120000-ABCDEFG.md");
    writeFileSync(conflict, readFileSync(fileOf(rec.path)));
    rmSync(fileOf(rec.path));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([rec.id]);
    expect(holding("SECRET-hand")).toEqual([]);
  });
});

describe("logs never name a note", () => {
  it("a note outside the layout is counted in the log, not named", async () => {
    mkdirSync(join(root, "personal"), { recursive: true });
    writeFileSync(join(root, "personal", "Divorce lawyer shortlist.md"), "# notes\n");
    const { logs, store } = await openStore();
    await store.list(PERSONAL);
    expect(logs.join("\n")).not.toMatch(/Divorce/);
    expect(logs.join("\n")).toMatch(/1 file/);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems.map((p) => p.file)).toEqual(["personal/Divorce lawyer shortlist.md"]);
  });
});
