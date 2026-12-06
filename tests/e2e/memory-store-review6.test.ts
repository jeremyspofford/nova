// PR #5 review 6:
// 1. A delete removes only the record's own files: a plain note or another
//    live memory that merely shares the id in its file name survives.
// 2. Ids are per namespace: the same id in two namespaces is two independent
//    records (read, search, scan, delete, tombstone, restart).
// 3/4. No log line and no error returned to a caller carries Node's message
//    (an owner-typed file name, the absolute data path): error codes only.
// After each delete, nothing under the data dir and no log line holds the
// planted marker, and unrelated files survive.
//
// The chmod-based cases need a non-root user (root ignores permissions).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import { retrieve } from "@nova/core/context/retrieve";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const WORK: MemoryScope = { namespaces: ["work"] };
const BOTH: MemoryScope = { namespaces: ["personal", "work"] };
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

function put(rel: string, text: string): string {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}
const memfile = (id: string, ns: string, body: string) => `---\nid: ${id}\nprovenance: ${JSON.stringify(provenance(ns))}\n---\n\n${body}\n`;

/** Every file under the root (dot-folders included) whose bytes or name hold the marker. */
function filesHolding(marker: string, dir = root): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesHolding(marker, abs));
    else if (e.name.includes(marker) || readFileSync(abs).includes(marker)) out.push(abs.slice(root.length + 1));
  }
  return out;
}

function expectNoTrace(marker: string) {
  expect(filesHolding(marker)).toEqual([]);
  expect(logs.filter((l) => l.includes(marker))).toEqual([]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review6-"));
  logs = [];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("1. a delete removes only the record's own files", () => {
  it("a plain note named <id>.md and another live memory named <id>.<anything>.md survive", async () => {
    const mine = put("personal/2026/12/dell.md", memfile("dell", "personal", "DELLMARK the dell memory"));
    const note = put("personal/notes/dell.md", "# my plain obsidian note about the dell\nOWNERNOTE keep me\n");
    const other = put("personal/notes/dell.setup notes.md", memfile("m-other-live", "personal", "OTHERLIVE another memory renamed by hand"));
    const { store } = await openStore();
    expect((await store.read(PERSONAL, "m-other-live")).ok).toBe(true);

    const d = await store.delete(PERSONAL, "dell", OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(mine)).toBe(false);
    expect(readFileSync(note, "utf8")).toContain("OWNERNOTE");
    expect(readFileSync(other, "utf8")).toContain("OTHERLIVE");
    const r = await store.read(PERSONAL, "m-other-live");
    expect(r.ok && r.value.body).toContain("OTHERLIVE");
    expectNoTrace("DELLMARK");
  });

  it("a hand-renamed memory whose file name starts with the id survives (it is not a copy)", async () => {
    const mine = put("personal/2026/12/dell.md", memfile("dell", "personal", "DELLMARK x"));
    const other = put("personal/dell.backup.md", memfile("m-other-live", "personal", "OTHERLIVE y"));
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "dell", OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expectNoTrace("DELLMARK");
  });

  it("sync-conflict copies: removed when they hold the id or cannot be parsed, kept when they hold another memory", async () => {
    put("personal/2026/12/dell.md", memfile("dell", "personal", "DELLMARK x"));
    const holds = put("personal/2026/12/dell.sync-conflict-20261206-120000-ABCDEF.md", memfile("dell", "personal", "DELLMARK conflict"));
    const broken = put("personal/2026/12/dell.sync-conflict-20261206-130000-ABCDEF.md", "---\nid: dell\ntitle: [unclosed\n---\n\nDELLMARK broken conflict\n");
    const bare = put("personal/2026/12/dell.sync-conflict-20261206-140000-ABCDEF.md", "DELLMARK no frontmatter at all\n");
    const another = put("personal/2026/12/dell.sync-conflict-20261206-150000-ABCDEF.md", memfile("m-another", "personal", "ANOTHER keep me"));
    const backupOfMine = put("personal/2026/12/dell.orig.md", memfile("dell", "personal", "DELLMARK orig"));
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "dell", OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    for (const gone of [holds, broken, bare, backupOfMine]) expect(existsSync(gone)).toBe(false);
    expect(readFileSync(another, "utf8")).toContain("ANOTHER");
    expectNoTrace("DELLMARK");
  });

  it("a copy holding the same id but another namespace's memory survives", async () => {
    put("personal/2026/12/dell.md", memfile("dell", "personal", "DELLMARK x"));
    const child = put("personal/kids/2026/12/dell.md", memfile("dell", "personal/kids", "KIDSDELL keep"));
    const { store } = await openStore();
    // Ambiguous in a scope that reaches both: refused, nothing removed; the caller names the namespace.
    const d = await store.delete(PERSONAL, "dell", OWNER);
    expect(!d.ok && d.error.code).toBe("conflict");
    expect(existsSync(child)).toBe(true);
    const d2 = await store.delete(PERSONAL, "dell", OWNER, { namespace: "personal" });
    expect(d2.ok && d2.value).toMatchObject({ namespace: "personal", deletion: { state: "deleted" } });
    expect(existsSync(join(root, "personal/2026/12/dell.md"))).toBe(false);
    expect(readFileSync(child, "utf8")).toContain("KIDSDELL");
    const r = await store.read(PERSONAL, "dell");
    expect(r.ok && r.value.namespace).toBe("personal/kids");
    expectNoTrace("DELLMARK");
    // A namespace outside the scope is refused.
    const out = await store.read(PERSONAL, "dell", { namespace: "work" });
    expect(!out.ok && out.error.code).toBe("permission-denied");
  });
});

describe("2. ids are per namespace", () => {
  async function twoPins() {
    const personal = put("personal/Bank PIN for Chase.md", memfile("pin", "personal", "PERSONALSECRET 4321 bank pin"));
    const work = put("work/2026/12/pin.md", memfile("pin", "work", "WORKPIN badge pin"));
    return { personal, work, ...(await openStore()) };
  }

  it("a work scan, read and search never see the personal record or its file name", async () => {
    const { store } = await twoPins();
    const scan = await store.scan(WORK);
    expect(scan.ok).toBe(true);
    expect(JSON.stringify(scan.ok && scan.value)).not.toMatch(/Bank PIN|personal/);
    const w = await store.read(WORK, "pin");
    expect(w.ok && w.value.body).toContain("WORKPIN");
    const p = await store.read(PERSONAL, "pin");
    expect(p.ok && p.value.body).toContain("PERSONALSECRET");
    const sw = await store.search(WORK, { text: "WORKPIN" });
    expect(sw.ok && sw.value.map((h) => h.record.namespace)).toEqual(["work"]);
    const sp = await store.search(PERSONAL, { text: "PERSONALSECRET" });
    expect(sp.ok && sp.value.map((h) => h.record.namespace)).toEqual(["personal"]);
    expect((await store.search(PERSONAL, { text: "WORKPIN" })).ok && (await store.search(PERSONAL, { text: "WORKPIN" }))).toMatchObject({ value: [] });
    // Both namespaces in scope: both hits, the read is ambiguous until narrowed.
    const both = await store.search(BOTH, { text: "pin" });
    expect(both.ok && both.value.map((h) => h.record.namespace).sort()).toEqual(["personal", "work"]);
    const amb = await store.read(BOTH, "pin");
    expect(!amb.ok && amb.error.code).toBe("conflict");
    expect(!amb.ok && amb.error.message).not.toMatch(/Bank PIN/);
    expect(logs.filter((l) => l.includes("Bank PIN"))).toEqual([]);
  });

  it("deleting pin in personal removes only the personal file; work's pin stays live, also after a restart", async () => {
    const { store, work, personal } = await twoPins();
    const d = await store.delete(PERSONAL, "pin", OWNER);
    expect(d.ok && d.value).toMatchObject({ namespace: "personal", deletion: { state: "deleted" } });
    expect(existsSync(personal)).toBe(false);
    expect(readFileSync(work, "utf8")).toContain("WORKPIN");
    const w = await store.read(WORK, "pin");
    expect(w.ok && w.value.body).toContain("WORKPIN");
    const sw = await store.search(WORK, { text: "WORKPIN" });
    expect(sw.ok && sw.value.length).toBe(1);
    expect((await store.read(PERSONAL, "pin")).ok).toBe(false);
    const scan = await store.scan(WORK);
    expect(scan.ok && scan.value.problems).toEqual([]);
    expectNoTrace("PERSONALSECRET");

    const again = await openStore();
    const w2 = await again.store.read(WORK, "pin");
    expect(w2.ok && w2.value.body).toContain("WORKPIN");
    const s2 = await again.store.search(WORK, { text: "WORKPIN" });
    expect(s2.ok && s2.value.length).toBe(1);
    expect((await again.store.read(PERSONAL, "pin")).ok).toBe(false);

    // Work's own deletion is independent and completes.
    const dw = await again.store.delete(WORK, "pin", OWNER);
    expect(dw.ok && dw.value).toMatchObject({ namespace: "work", deletion: { state: "deleted" } });
    expect(existsSync(work)).toBe(false);
    expectNoTrace("WORKPIN");
  });

  it("a file holding a deleted personal id coming back stays hidden in personal only", async () => {
    const { store, work } = await twoPins();
    await store.delete(PERSONAL, "pin", OWNER);
    put("personal/2026/12/pin.md", memfile("pin", "personal", "RESTOREDMARK old backup"));
    expect((await store.read(PERSONAL, "pin")).ok).toBe(false);
    const w = await store.read(WORK, "pin");
    expect(w.ok && w.value.body).toContain("WORKPIN");
    expect(existsSync(work)).toBe(true);
  });

  it("removing work's file by hand tombstones work's pin only", async () => {
    const { store, work } = await twoPins();
    rmSync(work);
    await store.scan(WORK);
    expect((await store.read(WORK, "pin")).ok).toBe(false);
    const p = await store.read(PERSONAL, "pin");
    expect(p.ok && p.value.body).toContain("PERSONALSECRET");
    // And it comes back with its file, without touching personal.
    put("work/2026/12/pin.md", memfile("pin", "work", "WORKPIN back"));
    const back = await store.read(WORK, "pin");
    expect(back.ok && back.value.body).toContain("WORKPIN back");
  });

  it("retrieval over both namespaces returns both records, each from its own namespace", async () => {
    const { store } = await twoPins();
    const r = await retrieve(store, BOTH, "pin");
    expect(r.ok && r.value.map((s) => `${s.namespace}:${s.recordId}`).sort()).toEqual(["personal:pin", "work:pin"]);
    expect(r.ok && r.value.find((s) => s.namespace === "work")?.text).toContain("WORKPIN");
  });

  it("a duplicate id is a problem only within one namespace", async () => {
    put("work/2026/12/pin.md", memfile("pin", "work", "WORKPIN"));
    put("work/notes/pin copy.md", memfile("pin", "work", "WORKPIN twice"));
    put("personal/Bank PIN for Chase.md", memfile("pin", "personal", "PERSONALSECRET"));
    const { store } = await openStore();
    const ws = await store.scan(WORK);
    const problems = ws.ok ? ws.value.problems : [];
    expect(problems.length).toBe(1);
    expect(problems[0]!.problem).toMatch(/already used by work\//);
    expect(JSON.stringify(problems)).not.toMatch(/Bank PIN|personal/);
    const ps = await store.scan(PERSONAL);
    expect(ps.ok && ps.value.problems).toEqual([]);
  });
});

describe("3/4. logs and errors carry error codes, never a path", () => {
  it.skipIf(asRoot)("a delete blocked by a read-only folder logs no owner-typed file name; done after a restart", async () => {
    const first = await openStore();
    const w = await first.store.write(PERSONAL, { namespace: "personal", body: "body text", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const folder = join(root, "personal/Banking");
    mkdirSync(folder, { recursive: true });
    const renamed = join(folder, "Chase PINMARK 4321.md");
    renameSync(join(root, "personal", rec.path), renamed);
    await first.store.list(PERSONAL);
    const unrelated = put("personal/Banking/keep.md", "UNRELATED plain note\n");
    chmodSync(folder, 0o555);
    try {
      const d = await first.store.delete(PERSONAL, rec.id, OWNER);
      expect(d.ok && d.value.deletion.state).toBe("deleting");
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(logs.filter((l) => l.includes("PINMARK"))).toEqual([]);
    expect(logs.filter((l) => l.includes(root))).toEqual([]);
    expect(logs.some((l) => /EACCES/.test(l))).toBe(true);

    await openStore();
    expect(existsSync(renamed)).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toContain("UNRELATED");
    expectNoTrace("PINMARK");
    expect(logs.filter((l) => l.includes(root))).toEqual([]);
  });

  it.skipIf(asRoot)("an update of a hand-named file in a read-only folder: the error and logs name no path; no temp file keeps the name", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "body text", provenance: provenance("personal") });
    const rec = w.ok ? w.value : undefined!;
    const folder = join(root, "personal/Banking");
    mkdirSync(folder, { recursive: true });
    renameSync(join(root, "personal", rec.path), join(folder, "Chase PINMARK 4321.md"));
    await store.list(PERSONAL);
    chmodSync(folder, 0o555);
    try {
      const u = await store.write(PERSONAL, { id: rec.id, namespace: "personal", body: "new", provenance: provenance("personal") });
      expect(u.ok).toBe(false);
      expect(!u.ok && u.error.message).toMatch(/EACCES/);
      expect(!u.ok && u.error.message).not.toContain(root);
      expect(!u.ok && u.error.message).not.toContain("PINMARK");
    } finally {
      chmodSync(folder, 0o755);
    }
    // The live memory's link file (.links/, review 8) holds its path by design, until the memory is deleted; nothing else does.
    expect(filesHolding("PINMARK").filter((f) => f.startsWith(".") && !f.startsWith(".links/"))).toEqual([]);
    expect(logs.filter((l) => l.includes("PINMARK") || l.includes(root))).toEqual([]);
  });

  it.skipIf(asRoot)("a write that cannot land returns the error code only, never the absolute data path", async () => {
    const { store } = await openStore();
    const now = new Date();
    const month = join(root, "personal", String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"));
    mkdirSync(month, { recursive: true });
    chmodSync(month, 0o555);
    try {
      const w = await store.write(PERSONAL, { namespace: "personal", body: "x", provenance: provenance("personal") });
      expect(w.ok).toBe(false);
      expect(!w.ok && w.error.message).toMatch(/EACCES/);
      expect(!w.ok && w.error.message).not.toContain(root);
      expect(!w.ok && JSON.stringify(w.error)).not.toContain(root);
    } finally {
      chmodSync(month, 0o755);
    }
    expect(logs.filter((l) => l.includes(root))).toEqual([]);
  });
});
