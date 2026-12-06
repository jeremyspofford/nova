// PR #5 review 8 (the reviewer's probe probe8.test.ts, ported):
// 1. A file with many YAML keys never freezes the hub: the frontmatter is
//    capped (size, top-level keys, nodes) before and while it is parsed,
//    duplicate keys are found in linear time, and a scan of a folder of
//    hostile files keeps the event loop responsive.
// 2. A memory's file renamed and broken by hand stays that memory's file
//    across restarts (the link (namespace, id) -> paths and inodes is kept in
//    .links/): never a false removed-on-disk tombstone, and a delete removes
//    it. At restart, no memory is tombstoned while a file in its namespace
//    folder cannot be parsed.
// 3. A frontmatter line "---" closes the block only at column 0, so Nova's
//    own update of a multi-line property reads back the same.
// 4. A plain note at a layout-shaped path is never a memory.
// 5. An owner scan counts each file once.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { parseMemoryFile, serializeMemoryFile } from "@nova/core/memory/frontmatter";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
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
function put(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}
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
const tombstones = () => (existsSync(join(root, ".tombstones")) ? readdirSync(join(root, ".tombstones")) : []);
function journal(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as JournalEntry));
}
async function writeOne(body: string) {
  const { store } = await openStore();
  const w = await store.write(PERSONAL, { namespace: "personal", body, provenance: provenance("personal") });
  if (!w.ok) throw w.error;
  return { store, id: w.value.id, rel: `personal/${w.value.path}` };
}
const breakProvenance = (text: string) => text.replace("provenance:", "provenance: [unclosed\nx:");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-review8-"));
  logs = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("1. many YAML keys never freeze the hub", () => {
  const manyKeys = (n: number) => Array.from({ length: n }, (_, i) => `k${i}: v`).join("\n");

  it("a 1 MiB file of 134k keys is rejected in under 1 s", () => {
    const text = `---\nid: a\nprovenance: {}\n${manyKeys(134_000)}\n---\nbody`;
    expect(text.length).toBeGreaterThan(1_000_000);
    const t = performance.now();
    const p = parseMemoryFile(text);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.problem).toMatch(/frontmatter (is larger than 64 KiB|has more than 1000 properties)/);
    // Over 64 KiB with few lines: the size cap.
    const wide = parseMemoryFile(`---\nid: a\nprovenance: {}\nx: "${"y".repeat(70_000)}"\n---\nbody`);
    expect(!wide.ok && wide.problem).toMatch(/larger than 64 KiB/);
  });

  it("more than 1,000 top-level keys within 64 KiB is a problem, found quickly", () => {
    const text = `---\nid: a\nprovenance: {}\n${manyKeys(1_200)}\n---\nbody`;
    const t = performance.now();
    const p = parseMemoryFile(text);
    expect(performance.now() - t).toBeLessThan(200);
    expect(p).toEqual({ ok: false, problem: expect.stringMatching(/more than 1000 properties/) });
  });

  it("many nodes in one flow value is a problem, found quickly", () => {
    const flow = `x: [${Array.from({ length: 20_000 }, () => "1").join(",")}]`;
    const t = performance.now();
    const p = parseMemoryFile(`---\nid: a\nprovenance: {}\n${flow}\n---\nbody`);
    expect(performance.now() - t).toBeLessThan(500);
    expect(p).toEqual({ ok: false, problem: expect.stringMatching(/more than 10000 values/) });
  });

  it("duplicate keys are still a problem, at the top and nested, with the line", () => {
    expect(parseMemoryFile("---\nid: a\nprovenance: {}\nid: b\n---\nx")).toEqual({ ok: false, problem: expect.stringMatching(/DUPLICATE_KEY, line 4/) });
    expect(parseMemoryFile("---\nid: a\nprovenance: {}\nx:\n  a: 1\n  a: 2\n---\nx")).toEqual({ ok: false, problem: expect.stringMatching(/DUPLICATE_KEY, line 6/) });
    expect(parseMemoryFile("---\nid: a\nprovenance: {a: 1, a: 2}\n---\nx")).toEqual({ ok: false, problem: expect.stringMatching(/DUPLICATE_KEY/) });
    // 1,000 distinct keys (within 64 KiB) parse, in linear time.
    const t = performance.now();
    expect(parseMemoryFile(`---\nid: a\nprovenance: {}\n${manyKeys(990)}\n---\nbody`).ok).toBe(true);
    expect(performance.now() - t).toBeLessThan(500);
  });

  it("a scan of a folder of hostile files is bounded and keeps the event loop responsive", async () => {
    const { store } = await writeOne("good");
    for (let i = 0; i < 40; i++) put(`personal/hostile/h${i}.md`, `---\nid: h${i}\nprovenance: {}\n${manyKeys(i % 2 === 0 ? 70_000 : 990)}\n---\nbody`);
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const t = performance.now();
    const s = await store.scan(PERSONAL, {});
    const took = performance.now() - t;
    delay.disable();
    expect(s.ok && s.value.files).toBe(41);
    expect(took).toBeLessThan(10_000);
    // No single stretch without a turn of the event loop longer than 250 ms (a /health call waits at most that).
    expect(delay.max / 1e6).toBeLessThan(250);
  });
});

describe("2. a renamed, broken file stays its memory's file", () => {
  it("A: rename, scan, break the YAML, restart: no tombstone; delete removes the file; no marker left", async () => {
    const { store, id, rel } = await writeOne("SECRETMARK bank pin 4321");
    renameSync(join(root, rel), join(root, "personal/My bank pin.md"));
    await store.scan(PERSONAL, {});
    writeFileSync(join(root, "personal/My bank pin.md"), breakProvenance(readFileSync(join(root, "personal/My bank pin.md"), "utf8")));
    const s1 = await store.scan(PERSONAL, {});
    expect(s1.ok && s1.value.removed).toEqual([]);

    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    expect(journal().map((j) => j.kind)).not.toContain("memory.removed-on-disk");
    const scan = await s2.scan(PERSONAL, {});
    expect(scan.ok && scan.value.problems.map((p) => p.file)).toEqual(["personal/My bank pin.md"]);
    const r = await s2.read(PERSONAL, id);
    expect(!r.ok && r.error.code).toBe("conflict"); // its file has a problem; not served, not "not found"

    const d = await s2.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(filesHolding("SECRETMARK")).toEqual([]);
    expect(filesHolding("My bank pin")).toEqual([]); // the link file (.links/) is gone too
    expect(existsSync(join(root, ".links")) ? readdirSync(join(root, ".links")) : []).toEqual([]);
    expect(logs.join("\n")).not.toContain("My bank pin");
  });

  it("the link survives a restart even when the id line is broken too (matched by inode)", async () => {
    const { store, id, rel } = await writeOne("INODEMARK");
    renameSync(join(root, rel), join(root, "personal/Renamed.md"));
    await store.scan(PERSONAL, {});
    // Break it in place (same inode), id line included.
    writeFileSync(join(root, "personal/Renamed.md"), readFileSync(join(root, "personal/Renamed.md"), "utf8").replace(/^id: .*$/m, "id: [oops"));
    // Renamed again while the hub is down: neither the path nor the id says what it is; the inode does.
    renameSync(join(root, "personal/Renamed.md"), join(root, "personal/Again.md"));
    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    const d = await s2.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(filesHolding("INODEMARK")).toEqual([]);
  });

  it("J: rename and break in one step while the hub runs: not removed; delete removes the file", async () => {
    const { store, id, rel } = await writeOne("JMARK secret");
    const txt = breakProvenance(readFileSync(join(root, rel), "utf8"));
    rmSync(join(root, rel));
    put("personal/Renamed.md", txt);
    const s = await store.scan(PERSONAL, {});
    expect(s.ok && s.value.removed).toEqual([]);
    expect(tombstones()).toEqual([]);
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(filesHolding("JMARK")).toEqual([]);
  });

  it("A2: the id broken too, renamed while the hub was down: no tombstone at restart, reported; fixing it brings it back", async () => {
    const { id, rel } = await writeOne("A2MARK");
    const good = readFileSync(join(root, rel), "utf8");
    rmSync(join(root, rel));
    put("personal/Renamed note.md", good.replace(/^id: .*$/m, "id: [oops"));
    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    expect(journal().map((j) => j.kind)).not.toContain("memory.removed-on-disk");
    const scan = await s2.scan(PERSONAL, {});
    expect(scan.ok && scan.value.problems.map((p) => p.file).sort()).toEqual(["personal", "personal/Renamed note.md"]);
    // Fixed by hand: the memory is back, served.
    writeFileSync(join(root, "personal/Renamed note.md"), good);
    const r = await s2.read(PERSONAL, id);
    expect(r.ok && r.value.body).toBe("A2MARK");
    const scan2 = await s2.scan(PERSONAL, {});
    expect(scan2.ok && scan2.value.problems).toEqual([]);
  });

  it("A2, then the broken note is removed: the memory is a removed-on-disk deletion on the next scan", async () => {
    const { id, rel } = await writeOne("A2GONE");
    const good = readFileSync(join(root, rel), "utf8");
    rmSync(join(root, rel));
    put("personal/Broken.md", "---\nid: [oops\n---\nunrelated");
    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    rmSync(join(root, "personal/Broken.md"));
    const s = await s2.scan(PERSONAL, {});
    expect(s.ok && s.value.removed).toEqual([id]);
    expect(tombstones()).toEqual([`${id}@personal.json`]);
    void good;
  });

  it("fixing a renamed broken file after a restart brings the memory back (never hidden for good)", async () => {
    const { store, id, rel } = await writeOne("FIXMARK");
    const good = readFileSync(join(root, rel), "utf8");
    renameSync(join(root, rel), join(root, "personal/Mine.md"));
    await store.scan(PERSONAL, {});
    writeFileSync(join(root, "personal/Mine.md"), breakProvenance(good));
    const { store: s2 } = await openStore();
    writeFileSync(join(root, "personal/Mine.md"), good);
    const r = await s2.read(PERSONAL, id);
    expect(r.ok && r.value.body).toBe("FIXMARK");
    const { store: s3 } = await openStore();
    expect((await s3.read(PERSONAL, id)).ok).toBe(true);
  });

  it("I: an oversized file renamed while the hub was down: no tombstone, delete removes it", async () => {
    const { id, rel } = await writeOne("IMARK");
    const txt = readFileSync(join(root, rel), "utf8") + "x".repeat(1024 * 1024 + 10);
    rmSync(join(root, rel));
    put("personal/Big note.md", txt);
    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    const d = await s2.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(filesHolding("IMARK")).toEqual([]);
  });

  it("the link file holds paths and inodes only, and is removed when the memory is deleted", async () => {
    const { store, id, rel } = await writeOne("LINKMARK");
    renameSync(join(root, rel), join(root, "personal/Typed name.md"));
    await store.scan(PERSONAL, {});
    const links = readdirSync(join(root, ".links"));
    expect(links).toEqual([`${id}@personal.json`]);
    const link = readFileSync(join(root, ".links", links[0]!), "utf8");
    expect(link).toContain("personal/Typed name.md");
    expect(link).not.toContain("LINKMARK");
    expect(journal().map((j) => JSON.stringify(j)).join("\n")).not.toContain("Typed name");
    const d = await store.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(readdirSync(join(root, ".links"))).toEqual([]);
    expect(filesHolding("Typed name")).toEqual([]);
  });

  it("a removed-on-disk deletion removes the link too", async () => {
    const { store, id, rel } = await writeOne("RODMARK");
    rmSync(join(root, rel));
    const s = await store.scan(PERSONAL, {});
    expect(s.ok && s.value.removed).toEqual([id]);
    expect(readdirSync(join(root, ".links"))).toEqual([]);
  });
});

describe("3. a '---' line closes the frontmatter only at column 0", () => {
  it("a summary holding '\\n---\\n' survives Nova's update and a restart", async () => {
    const { store, id, rel } = await writeOne("hello");
    writeFileSync(join(root, rel), readFileSync(join(root, rel), "utf8").replace("---\n\nhello", 'summary: "part one\\n---\\npart two"\n---\n\nhello'));
    const u = await store.write(PERSONAL, { id, namespace: "personal", body: "hello2", provenance: provenance("personal") });
    expect(u.ok).toBe(true);
    const p = parseMemoryFile(readFileSync(join(root, rel), "utf8"));
    expect(p.ok && p.file.extra).toEqual([["summary", "part one\n---\npart two"]]);
    expect(p.ok && p.file.body).toBe("hello2");
    const { store: s2 } = await openStore();
    const r = await s2.read(PERSONAL, id);
    expect(r.ok && r.value.body).toBe("hello2");
  });

  it("round trip of extra values holding a '---' line", () => {
    const f = { id: "a", provenance: { namespace: "personal" }, body: "b\n---\nc", extra: [["summary", "x\n---\ny"], ["list", ["---", "a\n---"]]] as [string, unknown][] };
    const p = parseMemoryFile(serializeMemoryFile(f));
    expect(p.ok && p.file).toEqual(f);
  });

  it("an indented '---' neither opens nor closes the block", () => {
    expect(parseMemoryFile("  ---\nid: a\nprovenance: {}\n---\nb").ok).toBe(false);
    expect(parseMemoryFile("---\nid: a\nprovenance: {}\nx: |\n  ---\n---\nb")).toMatchObject({ ok: true, file: { body: "b", extra: [["x", "---\n"]] } });
  });
});

describe("4. a plain note at a layout path is never a memory", () => {
  it("F: delete(<its name>) answers not found and the note stays", async () => {
    const { store } = await openStore();
    put("personal/2026/12/standup.md", "NOTEMARK my standup notes, no frontmatter\n");
    await store.scan(PERSONAL, {});
    const d = await store.delete(PERSONAL, "standup", OWNER);
    expect(!d.ok && d.error.code).toBe("not-found");
    expect(filesHolding("NOTEMARK")).toEqual(["personal/2026/12/standup.md"]);
    const r = await store.read(PERSONAL, "standup");
    expect(!r.ok && r.error.code).toBe("not-found");
  });

  it("a broken-frontmatter file at a layout path Nova never linked is not a memory either", async () => {
    const { store } = await openStore();
    put("personal/2026/12/draft.md", "---\nid: [oops\n---\nDRAFTMARK");
    const d = await store.delete(PERSONAL, "draft", OWNER);
    expect(!d.ok && d.error.code).toBe("not-found");
    expect(filesHolding("DRAFTMARK")).toEqual(["personal/2026/12/draft.md"]);
  });

  it("a memory's own file whose frontmatter was removed by hand is still that memory's (linked), and a delete removes it", async () => {
    const { store, id, rel } = await writeOne("STRIPMARK");
    writeFileSync(join(root, rel), "STRIPMARK no frontmatter any more\n");
    const { store: s2 } = await openStore();
    expect(tombstones()).toEqual([]);
    const d = await s2.delete(PERSONAL, id, OWNER);
    expect(d.ok && d.value.deletion.state).toBe("deleted");
    expect(filesHolding("STRIPMARK")).toEqual([]);
    void store;
  });
});

describe("5. an owner scan counts each file once", () => {
  it("files is the number of files", async () => {
    const { store } = await writeOne("one");
    await store.write(PERSONAL, { namespace: "personal", body: "two", provenance: provenance("personal") });
    put("personal/note.md", "a note");
    put("My Stuff/x.md", "stray");
    put("root.md", "at the root");
    const s = await store.scan(PERSONAL, { owner: true });
    expect(s.ok && s.value.files).toBe(5);
    const plain = await store.scan(PERSONAL, {});
    expect(plain.ok && plain.value.files).toBe(3);
  });
});
