// PR #5 review 7 (the reviewer's probes p1.ts and p3.ts, ported):
// 1. A delete asked for after the owner removed a memory's main file while
//    the hub was down removes the copies it left (a Syncthing conflict copy)
//    and answers deleted; on open, a memory the journal knows whose files are
//    gone is a removed-on-disk deletion, as if the hub had seen it go.
// 2. Frontmatter is YAML: an Obsidian property edit (block style, nested
//    maps) keeps the memory; hostile YAML is a problem, never a crash or hang.
// 3. Read/update errors carry the id and codes, never a path; scan reports a
//    file only to a caller who can see its folder and its namespace.
// 4. A finished delete does not block a later delete of the same id in
//    another namespace; delete and read agree.
// 5. A parent namespace's delete never touches a child namespace's files.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { parseMemoryFile } from "@nova/core/memory/frontmatter";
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
const memfile = (id: string, ns: string, body: string, extra = "") => `---\nid: ${id}\n${extra}provenance: ${JSON.stringify(provenance(ns))}\n---\n\n${body}\n`;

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
function journal(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as JournalEntry));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review7-"));
  logs = [];
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("1. a delete after the main file was removed while the hub was down", () => {
  async function writePin() {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "PINMARK 4321 bank pin", provenance: provenance("personal") });
    if (!w.ok) throw w.error;
    return { store, id: w.value.id, rel: `personal/${w.value.path}` };
  }

  it("p1: a sync-conflict copy with the same bytes is removed and the delete answers deleted", async () => {
    const { id, rel } = await writePin();
    put(rel.replace(/\.md$/, ".sync-conflict-20261206-101010-ABCDEFG.md"), readFileSync(join(root, rel), "utf8"));
    // The hub stops; the owner removes the main file; the hub starts.
    rmSync(join(root, rel));
    const { store, bus } = await openStore();
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value).toMatchObject({ id, namespace: "personal", deletion: { state: "deleted" } });
    expectNoTrace("PINMARK");
    expect(bus.events.filter((e) => e.type === "memory.deleted")).not.toEqual([]);
  });

  it("an unparseable sync-conflict copy (half-synced) is removed too", async () => {
    const { id, rel } = await writePin();
    put(rel.replace(/\.md$/, ".sync-conflict-20261206-101010-ABCDEFG.md"), "PINMARK half-synced, no frontmatter\n");
    rmSync(join(root, rel));
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expectNoTrace("PINMARK");
  });

  it("p1b: the same while the hub runs, no scan in between", async () => {
    const { store, id, rel } = await writePin();
    put(rel.replace(/\.md$/, ".sync-conflict-20261206-101010-ABCDEFG.md"), readFileSync(join(root, rel), "utf8"));
    rmSync(join(root, rel));
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expectNoTrace("PINMARK");
  });

  it("with no journal at all, the copy is still found by its id and namespace", async () => {
    const { id, rel } = await writePin();
    put(rel.replace(/\.md$/, ".sync-conflict-20261206-101010-ABCDEFG.md"), readFileSync(join(root, rel), "utf8"));
    rmSync(join(root, rel));
    rmSync(join(root, ".journal"), { recursive: true, force: true });
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expectNoTrace("PINMARK");
  });

  it("on open, a memory the journal knows whose file is gone becomes a removed-on-disk deletion, and comes back with its file", async () => {
    const { id, rel } = await writePin();
    const saved = readFileSync(join(root, rel), "utf8");
    rmSync(join(root, rel));
    const { store, bus } = await openStore();
    expect((await store.read(PERSONAL, id)).ok).toBe(false);
    const tomb = JSON.parse(readFileSync(join(root, ".tombstones", `${id}@personal.json`), "utf8")) as { deletion: { requestedBy: { id: string } } };
    expect(tomb.deletion.requestedBy.id).toBe("file-removed-on-disk");
    expect(journal().filter((e) => e.ref?.id === id).map((e) => e.kind)).toContain("memory.removed-on-disk");
    expect(bus.events.some((e) => e.type === "memory.deleted")).toBe(true);
    // Not final: the file put back is the memory again.
    put(rel, saved);
    const r = await store.read(PERSONAL, id);
    expect(r.ok && r.value.body).toContain("PINMARK");
  });

  it("an id nothing knows is still not found, and nothing is written", async () => {
    put("personal/notes/plain.md", "# a note\n");
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "m-nothing-here", OWNER);
    expect(!d.ok && d.error.code).toBe("not-found");
    expect(existsSync(join(root, ".tombstones"))).toBe(false);
    expect(existsSync(join(root, "personal/notes/plain.md"))).toBe(true);
  });

  it("a copy left in another namespace (out of scope) is not touched by this caller's delete", async () => {
    const { id, rel } = await writePin();
    const workCopy = put(`work/${id}.sync-conflict-20261206-101010-ABCDEFG.md`, "WORKCOPY unparseable\n");
    rmSync(join(root, rel));
    rmSync(join(root, ".journal"), { recursive: true, force: true });
    const { store } = await openStore();
    expect((await store.delete(PERSONAL, id, OWNER)).ok).toBe(false);
    expect(readFileSync(workCopy, "utf8")).toContain("WORKCOPY");
  });
});

describe("2. frontmatter is YAML: Obsidian's property edits keep the memory", () => {
  it("p2: a file rewritten by yaml.stringify (block style, nested provenance) scans clean, is searchable, readable and updatable", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "Beelink is the hub", title: "Beelink", tags: ["hub"], provenance: provenance("personal") });
    if (!w.ok) throw w.error;
    const rel = `personal/${w.value.path}`;
    const fm = { id: w.value.id, title: "Beelink", tags: ["hub", "hardware"], aliases: ["the Beelink", "mini PC"], cssclasses: ["wide"], provenance: w.value.provenance };
    const yaml = stringify(fm);
    expect(yaml).toContain("tags:\n  - hub\n  - hardware");
    expect(yaml).toMatch(/provenance:\n {2}source:\n {4}kind:/);
    writeFileSync(join(root, rel), `---\n${yaml}---\n\nBeelink is the hub\n`);

    const sc = await store.scan(PERSONAL);
    expect(sc.ok && sc.value.problems).toEqual([]);
    const se = await store.search(PERSONAL, { text: "Beelink" });
    expect(se.ok && se.value.map((h) => h.record.id)).toEqual([w.value.id]);
    const r = await store.read(PERSONAL, w.value.id);
    expect(r.ok && r.value).toMatchObject({ title: "Beelink", tags: ["hub", "hardware"], provenance: provenance("personal") });

    const up = await store.write(PERSONAL, { id: w.value.id, namespace: "personal", body: "Beelink is the always-on hub", provenance: { ...provenance("personal"), author: { kind: "agent", id: "chat" } } });
    expect(up.ok && up.value).toMatchObject({ provenance: provenance("personal"), tags: ["hub", "hardware"] });
    // Obsidian's own keys survive Nova's rewrite, with their values.
    const after = parseMemoryFile(readFileSync(join(root, rel), "utf8"));
    expect(after.ok && after.file.extra).toEqual([
      ["aliases", ["the Beelink", "mini PC"]],
      ["cssclasses", ["wide"]],
    ]);
    const again = await openStore();
    const r2 = await again.store.read(PERSONAL, w.value.id);
    expect(r2.ok && r2.value).toMatchObject({ body: "Beelink is the always-on hub", provenance: provenance("personal") });
  });

  it("plain YAML values: unquoted timestamps stay text, a plain number title is text, tags as plain text still work", () => {
    const p = parseMemoryFile(
      "---\nid: m-1\ntitle: 2026\ntags: hub, hardware\nprovenance:\n  source: {kind: conversation, ref: chat}\n  createdAt: 2026-12-05T14:03:00Z\n  namespace: personal\n  author: {kind: owner, id: jeremy}\n---\nbody",
    );
    expect(p.ok && p.file).toMatchObject({ id: "m-1", title: "2026", tags: ["hub", "hardware"], provenance: { createdAt: "2026-12-05T14:03:00Z" } });
  });

  it("an empty Obsidian property (tags:) is no tags, and duplicate keys are a problem", () => {
    const p = parseMemoryFile(`---\nid: m-1\ntags:\nprovenance: {"namespace":"personal"}\n---\nbody`);
    expect(p.ok && p.file.tags).toBeUndefined();
    const dup = parseMemoryFile(`---\nid: m-1\nid: m-2\nprovenance: {}\n---\nbody`);
    expect(!dup.ok && dup.problem).toMatch(/DUPLICATE_KEY, line 3/);
  });

  const hostile: [string, string][] = [
    [
      "an alias bomb",
      `a: &a ["SECRETLINE","x","x","x","x","x","x","x","x"]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]\nf: [*e,*e,*e,*e,*e,*e,*e,*e,*e]`,
    ],
    ["very deep flow nesting", `x: ${"[".repeat(100_000)}SECRETLINE${"]".repeat(100_000)}`],
    ["very deep block nesting", `x:\n${Array.from({ length: 3000 }, (_, i) => `${" ".repeat(i + 2)}k${i}:`).join("\n")} SECRETLINE`],
    ["nesting over the limit", `x: ${"[".repeat(40)}SECRETLINE${"]".repeat(40)}`],
    ["a !!binary tag", "x: !!binary U0VDUkVUTElORQ=="],
    ["a !!str tag", "x: !!str SECRETLINE"],
    ["a custom tag", "x: !secret SECRETLINE"],
    ["a non-text key", "? [SECRETLINE]\n: x"],
  ];
  for (const [what, block] of hostile) {
    it(`${what} is a problem, fast, without quoting the file`, async () => {
      const text = `---\nid: m-hostile\n${block}\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\n\nbody\n`;
      const t0 = performance.now();
      const p = parseMemoryFile(text);
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(p.ok).toBe(false);
      expect(!p.ok && p.problem).not.toMatch(/SECRETLINE|U0VDUkVU/);

      put("personal/2026/12/m-hostile.md", text);
      const { store } = await openStore();
      const sc = await store.scan(PERSONAL);
      expect(sc.ok && sc.value.problems).toEqual([{ file: "personal/2026/12/m-hostile.md", problem: expect.any(String) }]);
      expect(JSON.stringify(sc.ok && sc.value)).not.toContain("SECRETLINE");
      expect((await store.read(PERSONAL, "m-hostile")).ok).toBe(false);
      expect(logs.join("\n")).not.toContain("SECRETLINE");
    });
  }
});

describe("3. errors carry ids and codes, never paths; scan reports a file only to who can see it", () => {
  it("read and update of a memory whose hand-named file broke name neither the file nor the problem", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "x", provenance: provenance("personal") });
    if (!w.ok) throw w.error;
    const named = join(root, "personal", "Chase PIN 4321.md");
    renameSync(join(root, "personal", w.value.path), named);
    expect((await store.read(PERSONAL, w.value.id)).ok).toBe(true);
    writeFileSync(named, `---\nid: ${w.value.id}\nprovenance: {broken\n---\nx\n`);
    for (const r of [await store.read(PERSONAL, w.value.id), await store.write(PERSONAL, { id: w.value.id, namespace: "personal", body: "y", provenance: provenance("personal") })]) {
      expect(!r.ok && r.error.code).toBe("conflict");
      expect(!r.ok && r.error.message).toContain(w.value.id);
      expect(!r.ok && `${r.error.message} ${JSON.stringify(r.error.details ?? {})}`).not.toMatch(/Chase|4321|\.md/);
    }
  });

  it("a duplicate's error does not name the other file", async () => {
    put("personal/Chase PIN 4321.md", memfile("m-dup", "personal", "one"));
    put("personal/Other Secret.md", memfile("m-dup", "personal", "two"));
    const { store } = await openStore();
    const r = await store.read(PERSONAL, "m-dup");
    if (!r.ok) expect(r.error.message).not.toMatch(/Chase|4321|Other Secret|\.md/);
  });

  it.skipIf(asRoot)("an unreadable folder's error carries the code, not the folder's name", async () => {
    const { store } = await openStore();
    const w = await store.write(PERSONAL, { namespace: "personal", body: "x", provenance: provenance("personal") });
    if (!w.ok) throw w.error;
    mkdirSync(join(root, "personal", "Secret Folder"));
    renameSync(join(root, "personal", w.value.path), join(root, "personal", "Secret Folder", `${w.value.id}.md`));
    expect((await store.read(PERSONAL, w.value.id)).ok).toBe(true);
    chmodSync(join(root, "personal", "Secret Folder"), 0o000);
    try {
      const r = await store.read(PERSONAL, w.value.id);
      expect(!r.ok && r.error.code).toBe("unavailable");
      expect(!r.ok && r.error.message).toMatch(/EACCES/);
      expect(!r.ok && r.error.message).not.toMatch(/Secret|\.md/);
    } finally {
      chmodSync(join(root, "personal", "Secret Folder"), 0o755);
    }
  });

  it("p4: a personal file in work's folder is reported to neither personal nor work alone, only to a caller who sees both", async () => {
    put("work/Acquisition of Contoso - confidential.md", memfile("m-x", "personal", "body"));
    const { store } = await openStore();
    for (const scope of [PERSONAL, WORK]) {
      const sc = await store.scan(scope);
      expect(JSON.stringify(sc.ok && sc.value)).not.toContain("Contoso");
    }
    const both = await store.scan(BOTH);
    expect(both.ok && both.value.problems.map((p) => p.file)).toEqual(["work/Acquisition of Contoso - confidential.md"]);
    const r = await store.read(PERSONAL, "m-x");
    expect(!r.ok && r.error.message).not.toContain("Contoso");
  });

  it("a copy whose provenance names another namespace is not reported to the folder's namespace alone", async () => {
    put("work/pin.backup.md", memfile("pin", "personal", "x"));
    const { store } = await openStore();
    const sc = await store.scan(WORK);
    expect(JSON.stringify(sc.ok && sc.value)).not.toContain("pin.backup");
    const both = await store.scan(BOTH);
    expect(both.ok && both.value.problems.map((p) => p.file)).toEqual(["work/pin.backup.md"]);
  });

  it("files in no namespace's folder are reported only to an owner's scan", async () => {
    put("Loose note.md", "# loose\n");
    put("My Stuff/plan.md", "# plan\n");
    const { store } = await openStore();
    const sc = await store.scan(BOTH);
    expect(JSON.stringify(sc.ok && sc.value)).not.toMatch(/Loose|My Stuff/);
    const own = await store.scan(BOTH, { owner: true });
    expect(own.ok && own.value.problems.map((p) => p.file).sort()).toEqual(["Loose note.md", "My Stuff/plan.md"]);
  });
});

describe("4. a finished delete does not block a later one", () => {
  it("p3: after personal's pin is deleted, a caller of both deletes and reads work's pin", async () => {
    put("personal/2026/12/pin.md", memfile("pin", "personal", "PERSMARK personal pin"));
    put("work/2026/12/pin.md", memfile("pin", "work", "WORKMARK work pin"));
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "pin", OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect((await store.read(WORK, "pin")).ok).toBe(true);
    expectNoTrace("PERSMARK");

    const r = await store.read(BOTH, "pin");
    expect(r.ok && r.value.namespace).toBe("work");
    const d2 = await store.delete(BOTH, "pin", OWNER);
    expect(d2.ok && d2.value).toMatchObject({ namespace: "work", deletion: { state: "deleted" } });
    expectNoTrace("WORKMARK");
    // With nothing live, both deletions are answered for: name the namespace.
    const d3 = await store.delete(BOTH, "pin", OWNER);
    expect(!d3.ok && d3.error.code).toBe("conflict");
  });
});

describe("5. a parent namespace's delete leaves a child namespace's files alone", () => {
  it("p5: a child's unparseable conflict copy of the same id survives the parent's delete", async () => {
    put("personal/2026/12/pin.md", memfile("pin", "personal", "PARENTMARK parent"));
    const child = put("personal/taxes/2026/12/pin.md", memfile("pin", "personal/taxes", "CHILDMARK child"));
    const childCopy = put("personal/taxes/2026/12/pin.sync-conflict-20261206-101010-AAAAAAA.md", "CHILDMARK half-synced, no frontmatter\n");
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "pin", OWNER, { namespace: "personal" });
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(existsSync(child)).toBe(true);
    expect(existsSync(childCopy)).toBe(true);
    expectNoTrace("PARENTMARK");
    const r = await store.read(PERSONAL, "pin");
    expect(r.ok && r.value.namespace).toBe("personal/taxes");
  });

  it("the parent's own conflict copy is still removed", async () => {
    put("personal/2026/12/pin.md", memfile("pin", "personal", "PARENTMARK parent"));
    put("personal/2026/12/pin.sync-conflict-20261206-101010-AAAAAAA.md", "PARENTMARK half-synced\n");
    put("personal/taxes/2026/12/pin.md", memfile("pin", "personal/taxes", "CHILDMARK child"));
    const { store } = await openStore();
    const d = await store.delete(PERSONAL, "pin", OWNER, { namespace: "personal" });
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expectNoTrace("PARENTMARK");
    expect(filesHolding("CHILDMARK")).toEqual(["personal/taxes/2026/12/pin.md"]);
  });
});
