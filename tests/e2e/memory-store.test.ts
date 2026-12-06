// The file store on disk: files are truth, the journal is append-only,
// deletion is real, hand edits are picked up, broken files are reported.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { MemoryIndexPort } from "@nova/contracts/ports/memory-index.port";
import type { MemoryScope } from "@nova/contracts/ports/memory.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { retrieve } from "@nova/core/context/retrieve";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { parseMemoryFile, serializeMemoryFile } from "@nova/core/memory/frontmatter";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators, validateJournalEntry } from "@nova/shared/memory-validator";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const PERSONAL: MemoryScope = { namespaces: ["personal"] };
const OWNER = { kind: "owner" as const, id: "jeremy" };
let root: string;

async function openStore(grep: MemoryIndexPort = new GrepIndex(), bus = new RecordingBus()) {
  const store = await FileMemoryStore.open({
    root,
    indexes: { grep },
    bus,
    validate: memoryValidators,
    journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "e2e" },
  });
  return { store, grep, bus };
}

const fileOf = (path: string, ns = "personal") => join(root, ns, path);
const ids = (r: { ok: boolean; value?: unknown }) => (r.ok ? (r.value as { id?: string; record?: { id: string } }[]).map((x) => x.record?.id ?? x.id) : null);

function journalLines(): JournalEntry[] {
  const dir = join(root, ".journal", "beelink", "hub", "memory");
  return readdirSync(dir).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-memory-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("memory file format", () => {
  it("round-trips, keeps unknown keys, and accepts plain hand-written values", () => {
    const f = { id: "m-1", title: 'Dell: "the big one"', tags: ["hardware"], provenance: provenance("personal"), body: "\nLine one.\n\nLine two.\n", extra: [["aliases", ["the Dell"]]] as [string, unknown][] };
    const parsed = parseMemoryFile(serializeMemoryFile(f));
    expect(parsed).toEqual({ ok: true, file: f });
    const hand = parseMemoryFile(`---\nid: m-2\ntitle: Beelink is the hub\ntags: hub, hardware\nprovenance: {"a":1}\n---\nbody`);
    expect(hand.ok && hand.file).toMatchObject({ id: "m-2", title: "Beelink is the hub", tags: ["hub", "hardware"], body: "body" });
  });

  it("explains what is wrong with a broken file", () => {
    expect(parseMemoryFile("just text")).toEqual({ ok: false, problem: expect.stringMatching(/no frontmatter/) });
    expect(parseMemoryFile("---\nid: x\n")).toEqual({ ok: false, problem: expect.stringMatching(/not closed/) });
    expect(parseMemoryFile("---\nid: x\n---\n")).toEqual({ ok: false, problem: expect.stringMatching(/provenance/) });
    expect(parseMemoryFile("---\nid: x\nprovenance: {broken\n---\n")).toEqual({ ok: false, problem: expect.stringMatching(/not valid YAML/) });
    expect(parseMemoryFile("---\n  - nested yaml\n---\n")).toEqual({ ok: false, problem: expect.stringMatching(/key: value/) });
  });
});

describe("memory store on disk", () => {
  it("writes one readable Markdown file per record in <namespace>/<yyyy>/<mm>/<id>.md, atomically", async () => {
    const { store } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", title: "Beelink is the always-on hub", tags: ["hub"], body: "The Beelink mini PC is the always-on hub.", provenance: provenance("personal") });
    expect(r.ok).toBe(true);
    const rec = r.ok ? r.value : undefined!;
    expect(rec.path).toMatch(/^\d{4}\/\d{2}\/m-[a-z0-9]+-[0-9a-f]{10}\.md$/);
    const text = readFileSync(fileOf(rec.path), "utf8");
    expect(text).toBe(
      `---\nid: ${rec.id}\ntitle: "Beelink is the always-on hub"\ntags: ["hub"]\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\n\nThe Beelink mini PC is the always-on hub.`,
    );
    expect(readdirSync(join(root, ".tmp"))).toEqual([]);
  });

  it("journals every write and delete, append-only, valid, with no memory content", async () => {
    const { store } = await openStore();
    const a = await store.write(PERSONAL, { namespace: "personal", body: "The Dell XPS 8960 is tailnet node 8950.", provenance: provenance("personal") });
    const b = await store.write(PERSONAL, { namespace: "personal", body: "The Beelink is the always-on hub.", provenance: provenance("personal") });
    const before = readdirSync(join(root, ".journal/beelink/hub/memory")).map((f) => readFileSync(join(root, ".journal/beelink/hub/memory", f), "utf8")).join("");
    await store.delete(PERSONAL, b.ok ? b.value.id : "", OWNER);
    const after = readdirSync(join(root, ".journal/beelink/hub/memory")).map((f) => readFileSync(join(root, ".journal/beelink/hub/memory", f), "utf8")).join("");
    expect(after.startsWith(before)).toBe(true); // nothing rewritten, only appended

    const lines = journalLines();
    expect(lines.map((l) => l.kind)).toEqual(["memory.written", "memory.written", "memory.delete-requested", "memory.deleted"]);
    const bId = b.ok ? b.value.id : "";
    expect(lines.map((l) => l.ref)).toEqual([
      { kind: "memory", id: a.ok ? a.value.id : "", path: `personal/${a.ok ? a.value.path : ""}` },
      { kind: "memory", id: bId, path: `personal/${b.ok ? b.value.path : ""}` },
      { kind: "memory", id: bId },
      { kind: "memory", id: bId },
    ]);
    for (const l of lines) expect(Object.keys(l)).not.toContain("content");
    expect(lines.map((l) => l.seq)).toEqual([0, 1, 2, 3]);
    for (const l of lines) expect(validateJournalEntry(l).ok).toBe(true);
    expect(JSON.stringify(lines)).not.toMatch(/Dell XPS|always-on/);
    expect(a.ok).toBe(true);

    // A reopened store continues the shard's sequence without gaps.
    const { store: again } = await openStore();
    await again.write(PERSONAL, { namespace: "personal", body: "VividCloud standup is at 09:30.", provenance: provenance("personal") });
    expect(journalLines().map((l) => l.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("real deletion: no file, not in any index, not listed, tombstone without content", async () => {
    const { store, grep } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", title: "Beelink is the always-on hub", body: "The Beelink mini PC is the always-on hub.", provenance: provenance("personal") });
    const rec = r.ok ? r.value : undefined!;
    const del = await store.delete(PERSONAL, rec.id, OWNER);
    expect(del.ok && del.value.deletion.state).toBe("deleted");

    expect(existsSync(fileOf(rec.path))).toBe(false);
    const inIndex = await grep.search({ text: "Beelink always-on hub", namespaces: ["personal"] });
    expect(inIndex.ok && inIndex.value).toEqual([]);
    expect(ids(await store.list(PERSONAL))).toEqual([]);
    const tomb = readFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), "utf8");
    expect(tomb).not.toMatch(/Beelink|always-on|mini PC|provenance|title|path/);
    expect(JSON.parse(tomb)).toMatchObject({ id: rec.id, namespace: "personal", deletion: { state: "deleted", pending: [] } });

    // After a restart the indexes are rebuilt from the files: still gone.
    const { store: reopened, grep: fresh } = await openStore();
    const s = await fresh.search({ text: "Beelink", namespaces: ["personal"] });
    expect(s.ok && s.value).toEqual([]);
    expect((await reopened.read(PERSONAL, rec.id)).ok).toBe(false);
  });

  it("ADR 0001: a deleted secret survives nowhere under the memory root, journal and tombstones included", async () => {
    const { store } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", title: "Bank PIN 4921", tags: ["pin-4921"], body: "Typed by mistake: bank PIN 4921.", provenance: provenance("personal") });
    expect(r.ok).toBe(true);
    await store.delete(PERSONAL, r.ok ? r.value.id : "", OWNER);
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    const files = walk(root);
    expect(files.some((f) => f.includes(".journal"))).toBe(true);
    expect(files.some((f) => f.includes(".tombstones"))).toBe(true);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toContain("4921");
  });

  it("a deletion an index has not confirmed stays 'deleting' and finishes on retry", async () => {
    const grep = new GrepIndex();
    let failRemove = true;
    const flaky: MemoryIndexPort = {
      upsert: (r) => grep.upsert(r),
      search: (q) => grep.search(q),
      rebuildFrom: (r) => grep.rebuildFrom(r),
      health: () => grep.health(),
      remove: async (id, ns) => (failRemove ? err(new NovaUnavailableError("index offline")) : grep.remove(id, ns)),
    };
    const { store, bus } = await openStore(flaky);
    const r = await store.write(PERSONAL, { namespace: "personal", body: "Acme's VPN uses WireGuard.", provenance: provenance("personal") });
    const id = r.ok ? r.value.id : "";
    const first = await store.delete(PERSONAL, id, OWNER);
    expect(first.ok && first.value.deletion).toMatchObject({ state: "deleting", pending: ["index"] });
    expect(first.ok && "completedAt" in first.value.deletion).toBe(false);
    expect((await store.health()).status).toBe("degraded");
    // The file is already gone, so nothing serves it meanwhile.
    expect(ids(await store.search(PERSONAL, { text: "WireGuard" }))).toEqual([]);
    failRemove = false;
    const second = await store.delete(PERSONAL, id, OWNER);
    expect(second.ok && second.value.deletion.state).toBe("deleted");
    // memory.deleted is published once, when every target has confirmed.
    expect(bus.events.filter((e) => e.type === "memory.deleted").map((e) => e.payload)).toEqual([{ recordId: id, state: "deleted" }]);
    expect(bus.rejected).toEqual([]);
  });

  it("picks up a hand edit on the next search and read, by content hash", async () => {
    const { store, grep, bus } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", title: "The Dell", body: "The Dell XPS 8960 is tailnet node 8950.", provenance: provenance("personal") });
    const rec = r.ok ? r.value : undefined!;
    const file = fileOf(rec.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("tailnet node 8950", "tailnet node 8950. It sits under the desk in the office"));

    const s = await store.search(PERSONAL, { text: "under the desk" });
    expect(ids(s)).toEqual([rec.id]);
    const g = await grep.search({ text: "under the desk", namespaces: ["personal"] });
    expect(g.ok && g.value.map((h) => h.id)).toEqual([rec.id]);
    const read = await store.read(PERSONAL, rec.id);
    expect(read.ok && read.value.body).toContain("under the desk");
    expect(read.ok && read.value.contentSha256).not.toBe(rec.contentSha256);
    expect(journalLines().at(-1)).toMatchObject({ kind: "memory.changed-on-disk", ref: { kind: "memory", id: rec.id, path: `personal/${rec.path}` } });
    expect(bus.events.filter((e) => e.type === "memory.written")).toHaveLength(2);

    // Touching the file without changing it is not an edit.
    writeFileSync(file, readFileSync(file, "utf8"));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.changed).toEqual([]);
  });

  it("a malformed hand edit is reported, not crashed on, not deleted, and not served from the stale index", async () => {
    const { store } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", body: "The Beelink is the always-on hub.", provenance: provenance("personal") });
    const rec = r.ok ? r.value : undefined!;
    writeFileSync(fileOf(rec.path), "I deleted the frontmatter by accident. The Beelink is the always-on hub.");

    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems).toEqual([{ file: `personal/${rec.path}`, problem: expect.stringMatching(/no frontmatter/) }]);
    expect(existsSync(fileOf(rec.path))).toBe(true);
    expect(ids(await store.search(PERSONAL, { text: "always-on hub" }))).toEqual([]);
    const read = await store.read(PERSONAL, rec.id);
    expect(!read.ok && read.error.code).toBe("conflict");

    // Fixing the file brings it back.
    writeFileSync(fileOf(rec.path), `---\nid: ${rec.id}\nprovenance: ${JSON.stringify(provenance("personal"))}\n---\nThe Beelink is the always-on hub, fixed.`);
    expect(ids(await store.search(PERSONAL, { text: "always-on hub" }))).toEqual([rec.id]);
  });

  it("a file added by hand in the layout is served; one outside it is reported", async () => {
    const { store } = await openStore();
    mkdirSync(join(root, "personal/2026/12"), { recursive: true });
    writeFileSync(join(root, "personal/2026/12/m-hand-made.md"), `---\nid: m-hand-made\ntitle: Glossary\nprovenance: ${JSON.stringify(provenance("personal", "owner"))}\n---\n"the Dell" = Dell XPS 8960 = tailnet "8950".`);
    writeFileSync(join(root, "personal/loose-note.md"), "a note outside the layout");
    const s = await store.search(PERSONAL, { text: "glossary" });
    expect(ids(s)).toEqual(["m-hand-made"]);
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.problems.map((p) => p.file)).toEqual(["personal/loose-note.md"]);
  });

  it("a file removed by hand is a deletion: gone from the indexes, tombstoned", async () => {
    const { store, grep } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", body: "VividCloud standup is at 09:30 Central.", provenance: provenance("personal") });
    const rec = r.ok ? r.value : undefined!;
    rmSync(fileOf(rec.path));
    const scan = await store.scan(PERSONAL);
    expect(scan.ok && scan.value.removed).toEqual([rec.id]);
    const g = await grep.search({ text: "standup", namespaces: ["personal"] });
    expect(g.ok && g.value).toEqual([]);
    expect(JSON.parse(readFileSync(join(root, ".tombstones", `${rec.id}@personal.json`), "utf8")).deletion).toMatchObject({ state: "deleted", requestedBy: { kind: "owner", id: "file-removed-on-disk" } });
  });

  it("a deleted record's file restored from an old backup stays hidden and is reported", async () => {
    const { store } = await openStore();
    const r = await store.write(PERSONAL, { namespace: "personal", body: "Acme's VPN uses WireGuard on port 51820.", provenance: provenance("personal") });
    const rec = r.ok ? r.value : undefined!;
    const backup = readFileSync(fileOf(rec.path));
    await store.delete(PERSONAL, rec.id, OWNER);
    writeFileSync(fileOf(rec.path), backup); // the restore

    for (const s of [store, (await openStore()).store]) {
      expect(ids(await s.search(PERSONAL, { text: "WireGuard" }))).toEqual([]);
      expect((await s.read(PERSONAL, rec.id)).ok).toBe(false);
      const scan = await s.scan(PERSONAL);
      expect(scan.ok && scan.value.problems).toEqual([{ file: `personal/${rec.path}`, problem: expect.stringMatching(/was deleted on .*stays hidden/) }]);
    }
    expect(existsSync(fileOf(rec.path))).toBe(true);
  });

  it("on open, every index is rebuilt from the files", async () => {
    const { store } = await openStore();
    await store.write(PERSONAL, { namespace: "personal", body: "The Dell XPS 8960 is tailnet node 8950.", provenance: provenance("personal") });
    await store.write(PERSONAL, { namespace: "personal", body: "The Beelink is the always-on hub.", provenance: provenance("personal") });
    const fresh = new GrepIndex();
    await openStore(fresh);
    const h = await fresh.search({ text: "tailnet", namespaces: ["personal"] });
    expect(h.ok && h.value).toHaveLength(1);
    expect(statSync(root).isDirectory()).toBe(true);
  });
});

describe("retrieval (core/context)", () => {
  it("returns the relevant slices with provenance, only from the given namespaces", async () => {
    const { store } = await openStore();
    const w = (namespace: string, title: string, body: string) => store.write({ namespaces: [namespace] }, { namespace, title, body, provenance: provenance(namespace) });
    await w("personal", "The Dell is tailnet node 8950", "Hardware notes.\n\nThe Dell XPS 8960 is tailnet node 8950 and runs the local models.\n\nIt has 64 GB of RAM.");
    await w("personal", "Beelink is the always-on hub", "The Beelink mini PC is the always-on hub. It wakes the Dell with Wake-on-LAN.");
    await w("client/acme", "Acme VPN", "Acme's VPN uses WireGuard; the Dell has a client profile for it.");

    const r = await retrieve(store, PERSONAL, "what tailnet node is the Dell?", { limit: 3 });
    expect(r.ok).toBe(true);
    const slices = r.ok ? r.value : [];
    expect(slices[0]?.title).toBe("The Dell is tailnet node 8950");
    expect(slices[0]?.text).toBe("The Dell XPS 8960 is tailnet node 8950 and runs the local models.");
    expect(slices[0]?.provenance).toEqual(provenance("personal"));
    expect(slices.every((s) => s.namespace === "personal")).toBe(true);
    expect(slices.map((s) => s.title)).not.toContain("Acme VPN");
  });
});
