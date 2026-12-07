// The deletion carriers a restore runs (review 1 of #26): each carries the
// deletions newer knowledge holds into a staged (older) tree so that they
// stay carried in later backups, removes what they cover, and never reads
// through a link.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ok } from "@nova/contracts/errors/result";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import { memoryValidators, validateJournalEntry } from "@nova/shared/memory-validator";
import { ChatStore } from "@nova/core/chat/store";
import { makeChatCarrier } from "@nova/core/chat/restore-deletions";
import { FileMemoryStore, recordKey } from "@nova/core/memory/file-store";
import { makeMemoryCarrier } from "@nova/core/memory/restore-deletions";
import { carryDeviceUnpairings, unreadUnpairings } from "@nova/core/devices/restore-deletions";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "nova-carriers-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const bus: EventBusPort = { publish: async () => ok(undefined), subscribe: () => ok({ unsubscribe() {} }) as never, health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }) };
const scope = { namespaces: ["personal"] };
const owner = { kind: "owner" as const, id: "dev-owner" };
const openMemory = (root: string) => FileMemoryStore.open({ root, indexes: {}, bus, validate: memoryValidators, journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "s-1" } });
const memoryCarrier = makeMemoryCarrier({ validate: memoryValidators, device: "beelink", bus });

function grepTree(dir: string, needle: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && readFileSync(p).includes(needle)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe("memory carrier", () => {
  it("an owner's deletion replaces an older removed-on-disk tombstone in the staged tree, and its files go", async () => {
    const live = join(work, "live");
    const m = await openMemory(live);
    const w = await m.write(scope, { namespace: "personal", body: "body 5e5e-marker", provenance: { source: { kind: "owner-edit", ref: "hub-api" }, createdAt: new Date().toISOString(), namespace: "personal", author: owner } });
    expect(w.ok).toBe(true);
    const id = w.ok ? w.value.id : "";
    const staged = join(work, "staged");
    cpSync(live, staged, { recursive: true });
    // The staged tree says the file was removed on disk (a removed-on-disk tombstone), yet the file is there (it came back).
    mkdirSync(join(staged, ".tombstones"), { recursive: true });
    const key = recordKey("personal", id);
    const at = new Date().toISOString();
    writeFileSync(join(staged, ".tombstones", `${key}.json`), JSON.stringify({ id, namespace: "personal", deletion: { state: "deleted", requestedAt: at, requestedBy: { kind: "owner", id: "file-removed-on-disk" }, completedAt: at, pending: [] } }));
    expect((await m.delete(scope, id, owner)).ok).toBe(true);

    expect(await memoryCarrier.carry([live], staged)).toBe(1);
    const t = JSON.parse(readFileSync(join(staged, ".tombstones", `${key}.json`), "utf8")) as { deletion: { state: string; requestedBy: { id: string } } };
    expect(t.deletion).toMatchObject({ state: "deleted", requestedBy: { id: "dev-owner" } });
    expect(grepTree(staged, "5e5e-marker")).toEqual([]);
    // The journal lines of the deletion are in the staged journal too (ids only).
    expect(grepTree(join(staged, ".journal"), '"memory.deleted"').length).toBeGreaterThan(0);
  });

  it("an older removed-on-disk tombstone never replaces an owner's deletion already in the staged tree", async () => {
    const staged = join(work, "staged");
    const newer = join(work, "newer");
    const at = new Date().toISOString();
    const tomb = (by: string) => JSON.stringify({ id: "m-1", namespace: "personal", deletion: { state: "deleted", requestedAt: at, requestedBy: { kind: "owner", id: by }, completedAt: at, pending: [] } });
    for (const [root, by] of [[staged, "dev-owner"], [newer, "file-removed-on-disk"]] as const) {
      mkdirSync(join(root, ".tombstones"), { recursive: true });
      writeFileSync(join(root, ".tombstones", "m-1@personal.json"), tomb(by));
    }
    await memoryCarrier.carry([newer], staged);
    expect(readFileSync(join(staged, ".tombstones", "m-1@personal.json"), "utf8")).toContain('"dev-owner"');
  });

  it("never reads through a link in the newer tree", async () => {
    const outside = join(work, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "m-2@personal.json"), "{}");
    const newer = join(work, "newer");
    mkdirSync(newer);
    symlinkSync(outside, join(newer, ".tombstones"));
    const staged = join(work, "staged");
    mkdirSync(staged);
    expect(await memoryCarrier.carry([newer], staged)).toBe(0);
    expect(existsSync(join(staged, ".tombstones", "m-2@personal.json"))).toBe(false);
  });
});

describe("memory carrier: removed by hand is not carried, a delete() is (review 3, B1)", () => {
  const at = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
  const tomb = (root: string, by: string, when: string) => {
    mkdirSync(join(root, ".tombstones"), { recursive: true });
    writeFileSync(join(root, ".tombstones", "m-1@personal.json"), JSON.stringify({ id: "m-1", namespace: "personal", deletion: { state: "deleted", requestedAt: when, requestedBy: { kind: "owner", id: by }, completedAt: when, pending: [] } }));
  };
  const file = (root: string) => {
    mkdirSync(join(root, "personal"), { recursive: true });
    writeFileSync(join(root, "personal", "m-1.md"), `---\nid: m-1\nprovenance: {"source":{"kind":"owner-edit","ref":"x"},"createdAt":"${at(1)}","namespace":"personal","author":{"kind":"owner","id":"o"}}\n---\n\nbody 7g7g\n`);
  };
  const ROD = "file-removed-on-disk";

  for (const order of [[ROD, "dev-owner"], ["dev-owner", ROD]] as const) {
    it(`newer snapshots say ${order.join(", then ")}: the delete() wins whatever the times`, async () => {
      const [staged, a, b] = ["staged", "a", "b"].map((n) => join(work, n)) as [string, string, string];
      file(staged);
      tomb(a, order[0], at(2));
      tomb(b, order[1], at(3));
      expect(await memoryCarrier.carry([a, b], staged)).toBe(1);
      expect(await memoryCarrier.cameBack([a, b], staged)).toBe(0);
      expect(grepTree(staged, "7g7g")).toEqual([]);
      expect(grepTree(join(staged, ".tombstones"), "dev-owner")).toHaveLength(1);
    });
  }

  it("only removed by hand: nothing is carried, the file stays and counts as come back", async () => {
    const [staged, a] = ["staged", "a"].map((n) => join(work, n)) as [string, string];
    file(staged);
    tomb(a, ROD, at(2));
    expect(await memoryCarrier.carry([a], staged)).toBe(0);
    expect(await memoryCarrier.cameBack([a], staged)).toBe(1);
    expect(existsSync(join(staged, ".tombstones"))).toBe(false);
    expect(await memoryCarrier.cameBack([a], join(work, "empty"))).toBe(0);
  });
});

describe("memory carrier: a deletion record that cannot be read (review 4, B2)", () => {
  const key = "m-1@personal.json";
  const tombIn = (root: string) => join(root, ".tombstones", key);
  const valid = (by: string) => JSON.stringify({ id: "m-1", namespace: "personal", deletion: { state: "deleted", requestedAt: "2026-12-02T00:00:00.000Z", requestedBy: { kind: "owner", id: by }, completedAt: "2026-12-02T00:00:00.000Z", pending: [] } });
  const put = (root: string, text: string) => {
    mkdirSync(join(root, ".tombstones"), { recursive: true });
    writeFileSync(tombIn(root), text);
  };
  const roots = () => {
    const [staged, a, b] = ["staged", "a", "b"].map((n) => join(work, n)) as [string, string, string];
    mkdirSync(join(staged, "personal"), { recursive: true });
    writeFileSync(join(staged, "personal", "m-1.md"), `---\nid: m-1\nprovenance: {"source":{"kind":"owner-edit","ref":"x"},"createdAt":"2026-12-01T00:00:00.000Z","namespace":"personal","author":{"kind":"owner","id":"o"}}\n---\n\nbody\n`);
    for (const r of [a, b]) mkdirSync(r);
    return { staged, a, b };
  };
  const served = async (root: string) => (await (await openMemory(root)).read(scope, "m-1")).ok;

  const unreadable: Record<string, (root: string) => void> = {
    empty: (r) => put(r, ""),
    "another shape": (r) => put(r, "{}"),
    "of another memory": (r) => put(r, valid("dev-owner").replace('"m-1"', '"m-2"')),
    "too large": (r) => put(r, `${valid("dev-owner")}${" ".repeat(70_000)}`),
    "a link": (r) => {
      mkdirSync(join(r, ".tombstones"));
      writeFileSync(join(r, "elsewhere"), valid("dev-owner"));
      symlinkSync(join(r, "elsewhere"), tombIn(r));
    },
  };
  for (const [what, make] of Object.entries(unreadable)) {
    it(`${what}: the memory stays hidden, and nothing of it is removed`, async () => {
      const { staged, a } = roots();
      make(a);
      expect(await memoryCarrier.carry([a], staged)).toBe(0);
      expect(await memoryCarrier.hiddenUnread(staged)).toBe(1);
      expect(await served(staged)).toBe(false);
      expect(existsSync(join(staged, "personal", "m-1.md"))).toBe(true);
    });
  }

  it("removed by hand in one, unreadable in a later one: hidden, not counted as come back", async () => {
    const { staged, a, b } = roots();
    put(a, valid("file-removed-on-disk"));
    put(b, "");
    await memoryCarrier.carry([a, b], staged);
    expect(await memoryCarrier.cameBack([a, b], staged)).toBe(0);
    expect(await served(staged)).toBe(false);
  });

  it("readable later: removed by hand comes back, a delete() is carried whichever is later", async () => {
    const one = roots();
    put(one.a, "");
    put(one.b, valid("file-removed-on-disk"));
    await memoryCarrier.carry([one.a, one.b], one.staged);
    expect(await memoryCarrier.hiddenUnread(one.staged)).toBe(0);
    put(one.b, valid("dev-owner"));
    expect(await memoryCarrier.carry([one.b, one.a], one.staged)).toBe(1);
    expect(existsSync(join(one.staged, "personal", "m-1.md"))).toBe(false);
  });

  it("a restored record that a delete() made is never replaced by an unreadable one", async () => {
    const { staged, a } = roots();
    put(staged, valid("dev-owner"));
    put(a, "");
    await memoryCarrier.carry([a], staged);
    expect(readFileSync(tombIn(staged), "utf8")).toBe(valid("dev-owner"));
  });

  it("what is not carried by name counts as unread: a folder of records that is a link, a damaged unfinished deletion", async () => {
    const { a, b } = roots();
    expect(await memoryCarrier.unread(a)).toEqual([]);
    put(a, "");
    expect(await memoryCarrier.unread(a)).toEqual([]);
    symlinkSync(a, join(b, ".tombstones"));
    mkdirSync(join(b, ".deleting"));
    writeFileSync(join(b, ".deleting", key), "{");
    symlinkSync(a, join(b, ".journal"));
    expect(await memoryCarrier.unread(b)).toEqual([".tombstones", ".deleting", ".journal"]);
  });
});

describe("chat and devices: what cannot be read (review 4, B2)", () => {
  const chat = makeChatCarrier({ validateJournal: validateJournalEntry });
  const line = (kind: string) => JSON.stringify({ id: "j-1", shard: { device: "d", agent: "a", project: "p", date: "2026-12-06" }, seq: 0, time: "2026-12-06T00:00:00.000Z", namespace: "personal", sessionId: "s-1", role: "owner", kind, ref: { kind: "message", id: "m-1" } });
  const cases: [string, string, boolean][] = [
    ["nothing (emptied)", "", true],
    ["only blank lines", "\n\n", true],
    ["whole lines", `${line("message.appended")}\n${line("message.deleted")}\n`, false],
    ["a torn line of another kind", line("message.appended").slice(0, -8), false],
    ["a torn deletion", line("message.deleted").slice(0, -8), true],
    ["a line torn before its kind", line("message.appended").slice(0, 60), true],
    ["a line torn inside its kind", line("message.appended").replace(/appended.*/, "app"), true],
    ["a damaged kind", line("message.deleted").replace('"kind":"message.deleted"', '"k!nd":"message.deleted'), true],
    ["zeros after a power cut", `${line("message.appended")}\n\0\0\0\0`, true],
    ["a deletion whose message id is gone", `${line("message.deleted").replace('"m-1"', '""')}\n`, true],
    ["JSON that is no entry", "[]\n", true],
  ];
  for (const [what, text, unread] of cases) {
    it(`a chat journal holding ${what}: ${unread ? "unread" : "read"}`, async () => {
      const dir = join(work, ".journal", "d", "a", "p");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-12-06.jsonl"), text);
      expect(await chat.unread(work)).toEqual(unread ? [".journal"] : []);
    });
  }

  const record = { deviceId: "d-1", fingerprint: "f-1", unpairedAt: "2026-12-03T00:00:00.000Z" };
  const registries: [string, string | undefined, boolean][] = [
    ["missing", undefined, false],
    ["with no unpairings", JSON.stringify({ devices: [] }), false],
    ["with a record", JSON.stringify({ devices: [], unpaired: [record] }), false],
    ["empty", "", true],
    ["a list", "[]", true],
    ["with a damaged record", JSON.stringify({ devices: [], unpaired: [record, { deviceId: "d-2" }] }), true],
    ["with records that are no list", JSON.stringify({ devices: [], unpaired: {} }), true],
  ];
  for (const [what, text, unread] of registries) {
    it(`a devices.json ${what}: ${unread ? "unread" : "read"}`, async () => {
      if (text !== undefined) writeFileSync(join(work, "devices.json"), text);
      expect(await unreadUnpairings(work)).toEqual(unread ? ["devices.json"] : []);
    });
  }
});

describe("chat carrier", () => {
  it("drops the deleted message and writes its journal line into the staged journal once, however often it is carried", async () => {
    const live = join(work, "chat");
    const store = await ChatStore.open({ root: live, validateJournal: validateJournalEntry });
    const s = await store.createSession({ namespace: "personal", project: "general", machine: "beelink", task: "chat", seatId: "local", agent: "ollama", account: "local", createdBy: owner, seatReason: "x", consideredSeats: [], seatLocation: "local", localOnly: false });
    if (!s.ok) throw s.error;
    const msg = await store.append(s.value, { role: "owner", text: "text 8a8a-marker", author: owner });
    if (!msg.ok) throw msg.error;
    const staged = join(work, "staged");
    cpSync(live, staged, { recursive: true });
    expect((await store.deleteMessage(s.value, msg.value.id, owner)).ok).toBe(true);

    const carrier = makeChatCarrier({ validateJournal: validateJournalEntry });
    expect(await carrier.carry([live], staged)).toBe(1);
    expect(await carrier.carry([live], staged)).toBe(0);
    expect(grepTree(staged, "8a8a-marker")).toEqual([]);
    const lines = grepTree(join(staged, ".journal"), '"message.deleted"');
    expect(lines.length).toBe(1);
    const all = readFileSync(lines[0]!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { seq: number; kind: string });
    expect(all.filter((e) => e.kind === "message.deleted").length).toBe(1);
    expect(all.map((e) => e.seq)).toEqual(all.map((_e, i) => i)); // seq stays gap-free in the staged shard
    // The staged store opens and serves the session without the message.
    const reopened = await ChatStore.open({ root: staged, validateJournal: validateJournalEntry });
    const got = reopened.getSession(["personal"], s.value.id);
    const list = got.ok ? await reopened.listMessages(got.value) : undefined;
    expect(list?.ok && list.value.length).toBe(0);
  });
});

describe("chat carrier: a deleted reply (#32)", () => {
  it("the message it answered still says so after the restore", async () => {
    const live = join(work, "chat");
    const store = await ChatStore.open({ root: live, validateJournal: validateJournalEntry });
    const s = await store.createSession({ namespace: "personal", project: "general", machine: "beelink", task: "chat", seatId: "local", agent: "ollama", account: "local", createdBy: owner, seatReason: "x", consideredSeats: [], seatLocation: "local", localOnly: false });
    if (!s.ok) throw s.error;
    const asked = await store.append(s.value, { role: "owner", text: "q", author: owner });
    if (!asked.ok) throw asked.error;
    const reply = await store.append(s.value, { role: "agent", text: "a", author: { kind: "agent", id: "local" }, inReplyTo: asked.value.id });
    if (!reply.ok) throw reply.error;
    const staged = join(work, "staged");
    cpSync(live, staged, { recursive: true });
    await store.deleteMessage(s.value, reply.value.id, owner);
    await makeChatCarrier({ validateJournal: validateJournalEntry }).carry([live], staged);
    const reopened = await ChatStore.open({ root: staged, validateJournal: validateJournalEntry });
    expect([...(await reopened.repliesDeleted(s.value))]).toEqual([asked.value.id]);
  });
});

describe("devices carrier", () => {
  const identity = (pub: string) => JSON.stringify({ publicKey: pub, privateKey: "k" });
  const rec = (deviceId: string, fingerprint: string, pairedAt: string) => ({ deviceId, fingerprint, pairedAt });
  const registry = (devices: ReturnType<typeof rec>[], unpaired: { deviceId: string; fingerprint: string; unpairedAt: string }[] = []) =>
    JSON.stringify({ devices, lastAccepted: Object.fromEntries(devices.map((d) => [`device:${d.deviceId}`, 1])), unpaired });
  const read = (dir: string) => JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { devices: { deviceId: string }[]; lastAccepted: Record<string, number>; unpaired: { deviceId: string }[] };

  it("an unpairing recorded in any newer registry drops the device, whatever hub key that registry has, and is carried", async () => {
    const staged = join(work, "staged");
    const sameHub = join(work, "same");
    const freshHub = join(work, "fresh");
    for (const d of [staged, sameHub, freshHub]) mkdirSync(d);
    writeFileSync(join(staged, "hub-identity.json"), identity("A"));
    writeFileSync(join(staged, "devices.json"), registry([rec("d-1", "f-1", "2026-12-01T00:00:00.000Z"), rec("d-2", "f-2", "2026-12-01T00:00:00.000Z"), rec("d-3", "f-3", "2026-12-01T00:00:00.000Z")]));
    writeFileSync(join(sameHub, "hub-identity.json"), identity("A"));
    writeFileSync(join(sameHub, "devices.json"), registry([], [{ deviceId: "d-1", fingerprint: "f-1", unpairedAt: "2026-12-02T00:00:00.000Z" }]));
    // A fresh hub (another key) that unpaired the machine with key f-3 (a lost laptop).
    writeFileSync(join(freshHub, "hub-identity.json"), identity("B"));
    writeFileSync(join(freshHub, "devices.json"), registry([], [{ deviceId: "z-9", fingerprint: "f-3", unpairedAt: "2026-12-03T00:00:00.000Z" }]));
    expect(await carryDeviceUnpairings([sameHub, freshHub], staged)).toBe(2);
    const after = read(staged);
    expect(after.devices.map((d) => d.deviceId)).toEqual(["d-2"]);
    expect(Object.keys(after.lastAccepted)).toEqual(["device:d-2"]);
    expect(after.unpaired.map((u) => u.deviceId).sort()).toEqual(["d-1", "z-9"]);
    expect(await carryDeviceUnpairings([sameHub, freshHub], staged)).toBe(0);
    expect(read(staged).unpaired).toHaveLength(2);
  });

  it("a machine paired again after it was unpaired stays paired; a registry with no records teaches nothing", async () => {
    const staged = join(work, "staged");
    const newer = join(work, "newer");
    for (const d of [staged, newer]) mkdirSync(d);
    writeFileSync(join(staged, "devices.json"), registry([rec("d-5", "f-5", "2026-12-04T00:00:00.000Z")]));
    writeFileSync(join(newer, "devices.json"), registry([], [{ deviceId: "d-4", fingerprint: "f-5", unpairedAt: "2026-12-03T00:00:00.000Z" }]));
    expect(await carryDeviceUnpairings([newer], staged)).toBe(0);
    writeFileSync(join(newer, "devices.json"), registry([]));
    expect(await carryDeviceUnpairings([newer], staged)).toBe(0);
    expect(read(staged).devices.map((d) => d.deviceId)).toEqual(["d-5"]);
  });

  it("review 3 (N1): a staged folder with no devices.json gets one holding the records; a damaged one is left for the hub to refuse", async () => {
    const staged = join(work, "staged");
    const newer = join(work, "newer");
    for (const d of [staged, newer]) mkdirSync(d);
    writeFileSync(join(newer, "devices.json"), registry([], [{ deviceId: "d-1", fingerprint: "f-1", unpairedAt: "2026-12-03T00:00:00.000Z" }]));
    expect(await carryDeviceUnpairings([newer], staged)).toBe(0);
    expect(read(staged)).toMatchObject({ devices: [], lastAccepted: {}, unpaired: [{ deviceId: "d-1" }] });
    writeFileSync(join(staged, "devices.json"), "not json");
    await carryDeviceUnpairings([newer], staged);
    expect(readFileSync(join(staged, "devices.json"), "utf8")).toBe("not json");
    // Nothing to carry: nothing is made.
    rmSync(join(staged, "devices.json"));
    rmSync(join(newer, "devices.json"));
    await carryDeviceUnpairings([newer], staged);
    expect(existsSync(join(staged, "devices.json"))).toBe(false);
  });
});

describe("review 5 (2): the deletion records are gone, the journal still holds the request", () => {
  const prov = () => ({ source: { kind: "owner-edit" as const, ref: "hub-api" }, createdAt: new Date().toISOString(), namespace: "personal", author: owner });
  /** A live store with one memory, and a staged (older) copy of it taken before anything below. */
  async function start() {
    const live = join(work, "live");
    const m = await openMemory(live);
    const w = await m.write(scope, { namespace: "personal", body: "body 2k2k", provenance: prov() });
    if (!w.ok) throw w.error;
    const staged = join(work, "staged");
    cpSync(live, staged, { recursive: true });
    return { live, staged, m, id: w.value.id };
  }
  const loseTombstones = (root: string) => rmSync(join(root, ".tombstones"), { recursive: true, force: true });
  const served = async (root: string, id: string) => (await (await openMemory(root)).read(scope, id)).ok;

  it("a delete(): the memory stays hidden, nothing of it is removed, and it is counted", async () => {
    const t = await start();
    expect((await t.m.delete(scope, t.id, owner)).ok).toBe(true);
    loseTombstones(t.live);
    expect(await memoryCarrier.carry([t.live], t.staged)).toBe(0);
    expect(await memoryCarrier.hiddenUnread(t.staged)).toBe(1);
    expect(grepTree(t.staged, "2k2k")).toHaveLength(1);
    expect(await served(t.staged, t.id)).toBe(false);
  });

  it("a removal by hand comes back (D6), its record there or lost", async () => {
    const t = await start();
    rmSync(grepTree(join(t.live, "personal"), "2k2k")[0]!);
    await t.m.scan(scope);
    await memoryCarrier.carry([t.live], t.staged);
    expect(await served(t.staged, t.id)).toBe(true);
    loseTombstones(t.live);
    await memoryCarrier.carry([t.live], t.staged);
    expect(await served(t.staged, t.id)).toBe(true);
  });

  it("a memory that is live again in the newer folder is not hidden; nor is one whose deletion the backup already knew", async () => {
    const t = await start();
    const file = grepTree(join(t.live, "personal"), "2k2k")[0]!;
    const bytes = readFileSync(file);
    expect((await t.m.delete(scope, t.id, owner)).ok).toBe(true);
    loseTombstones(t.live);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
    expect(await served(t.live, t.id)).toBe(true);
    await memoryCarrier.carry([t.live], t.staged);
    expect(await served(t.staged, t.id)).toBe(true);
    // A backup of it live again, restored over a folder that has lost everything but its journal.
    const later = join(work, "later");
    cpSync(t.live, later, { recursive: true });
    rmSync(join(t.live, ".links"), { recursive: true, force: true });
    await memoryCarrier.carry([t.live], later);
    expect(await served(later, t.id)).toBe(true);
  });

  it("lost in one newer backup, live in a later one: not hidden; readable in another: a real deletion", async () => {
    const t = await start();
    const alive = join(work, "alive");
    cpSync(t.live, alive, { recursive: true });
    expect((await t.m.delete(scope, t.id, owner)).ok).toBe(true);
    const deleted = join(work, "deleted");
    cpSync(t.live, deleted, { recursive: true });
    loseTombstones(t.live);
    const other = join(work, "other");
    cpSync(t.staged, other, { recursive: true });
    await memoryCarrier.carry([t.live, alive], other);
    expect(await served(other, t.id)).toBe(true);
    expect(await memoryCarrier.carry([deleted, t.live], t.staged)).toBe(1);
    expect(grepTree(t.staged, "2k2k")).toEqual([]);
  });
});

describe("review 6: what a carried deletion removes, and what stays hidden", () => {
  const prov = () => ({ source: { kind: "owner-edit" as const, ref: "hub-api" }, createdAt: new Date().toISOString(), namespace: "personal", author: owner });
  async function start(body: string) {
    const live = join(work, "live");
    const m = await openMemory(live);
    const w = await m.write(scope, { namespace: "personal", body, provenance: prov() });
    if (!w.ok) throw w.error;
    const staged = join(work, "staged");
    cpSync(live, staged, { recursive: true });
    return { live, staged, m, id: w.value.id, key: recordKey("personal", w.value.id), file: grepTree(join(live, "personal"), body)[0]!.slice(live.length + 1) };
  }
  const served = async (root: string, id: string) => (await (await openMemory(root)).read(scope, id)).ok;

  it("N1: an owner's plain note is not removed because a deleted memory had that path in a newer backup", async () => {
    const t = await start("body n1n1");
    const note = join("personal", "shopping.md");
    writeFileSync(join(t.staged, note), "milk and eggs\n"); // in the restored backup: a plain note
    renameSync(join(t.live, t.file), join(t.live, note)); // later: the memory's file has that name
    await t.m.scan(scope);
    const newer = join(work, "newer");
    cpSync(t.live, newer, { recursive: true });
    expect(existsSync(join(newer, ".links", `${t.key}.json`))).toBe(true);
    mkdirSync(join(newer, ".deleting"), { recursive: true });
    writeFileSync(join(newer, ".deleting", `${t.key}.json`), JSON.stringify({ key: t.key, paths: [note] }));
    expect((await t.m.delete(scope, t.id, owner)).ok).toBe(true);
    expect(await memoryCarrier.carry([newer, t.live], t.staged)).toBe(1);
    expect(grepTree(t.staged, "n1n1")).toEqual([]);
    expect(readFileSync(join(t.staged, note), "utf8")).toBe("milk and eggs\n");
  });

  it("N2: a memory un-hidden in a later root stays visible; one still hidden, being deleted or with records that cannot be listed does not", async () => {
    const t = await start("body n2n2");
    const hid = join(work, "hid");
    cpSync(t.live, hid, { recursive: true });
    mkdirSync(join(hid, ".tombstones"), { recursive: true });
    writeFileSync(join(hid, ".tombstones", `${t.key}.json`), "{}");
    const fresh = (n: string) => {
      const d = join(work, n);
      cpSync(t.staged, d, { recursive: true });
      return d;
    };
    const back = fresh("s-back");
    await memoryCarrier.carry([hid, t.live], back);
    expect(await served(back, t.id)).toBe(true);

    const variants: Record<string, (root: string) => void> = {
      deleting: (r) => {
        mkdirSync(join(r, ".deleting"), { recursive: true });
        writeFileSync(join(r, ".deleting", `${t.key}.json`), JSON.stringify({ key: t.key, paths: [t.file] }));
      },
      unlisted: (r) => {
        rmSync(join(r, ".tombstones"), { recursive: true, force: true });
        symlinkSync(join(hid, ".tombstones"), join(r, ".tombstones"));
      },
      "no-link": (r) => rmSync(join(r, ".links"), { recursive: true }),
    };
    for (const [n, change] of Object.entries(variants)) {
      const later = fresh(`later-${n}`);
      change(later);
      const s = fresh(`s-${n}`);
      await memoryCarrier.carry([hid, later], s);
      expect(await served(s, t.id), n).toBe(false);
    }
    // The other way round: live, then hidden. And a real deletion wins over any later life.
    const s3 = fresh("s3");
    await memoryCarrier.carry([t.live, hid], s3);
    expect(await served(s3, t.id)).toBe(false);
    const deleted = join(work, "deleted");
    cpSync(t.live, deleted, { recursive: true });
    expect((await (await openMemory(deleted)).delete(scope, t.id, owner)).ok).toBe(true);
    const s4 = fresh("s4");
    expect(await memoryCarrier.carry([deleted, hid, t.live], s4)).toBe(1);
    expect(grepTree(s4, "n2n2")).toEqual([]);
  });
});
