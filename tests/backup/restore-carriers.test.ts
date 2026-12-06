// The deletion carriers a restore runs (review 1 of #26): each carries the
// deletions newer knowledge holds into a staged (older) tree so that they
// stay carried in later backups, removes what they cover, and never reads
// through a link.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { carryDeviceUnpairings } from "@nova/core/devices/restore-deletions";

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

    expect(await memoryCarrier.carry(live, staged)).toBe(1);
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
    await memoryCarrier.carry(newer, staged);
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
    expect(await memoryCarrier.carry(newer, staged)).toBe(0);
    expect(existsSync(join(staged, ".tombstones", "m-2@personal.json"))).toBe(false);
  });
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
    expect(await carrier.carry(live, staged)).toBe(1);
    expect(await carrier.carry(live, staged)).toBe(0);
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

describe("devices carrier", () => {
  const identity = (pub: string) => JSON.stringify({ publicKey: pub, privateKey: "k" });
  const devices = (ids: string[]) => JSON.stringify({ devices: ids.map((deviceId) => ({ deviceId })), lastAccepted: Object.fromEntries(ids.map((i) => [`device:${i}`, 1])) });

  it("a device unpaired since the snapshot is dropped from the staged registry; a registry of another hub teaches nothing", async () => {
    const staged = join(work, "staged");
    const newer = join(work, "newer");
    for (const d of [staged, newer]) mkdirSync(d);
    writeFileSync(join(staged, "hub-identity.json"), identity("A"));
    writeFileSync(join(staged, "devices.json"), devices(["d-1", "d-2"]));
    writeFileSync(join(newer, "hub-identity.json"), identity("A"));
    writeFileSync(join(newer, "devices.json"), devices(["d-2", "d-3"]));
    expect(await carryDeviceUnpairings(newer, staged)).toBe(1);
    const after = JSON.parse(readFileSync(join(staged, "devices.json"), "utf8")) as { devices: { deviceId: string }[]; lastAccepted: Record<string, number> };
    expect(after.devices.map((d) => d.deviceId)).toEqual(["d-2"]);
    expect(Object.keys(after.lastAccepted)).toEqual(["device:d-2"]);

    writeFileSync(join(newer, "hub-identity.json"), identity("B")); // a fresh hub made on a new machine
    writeFileSync(join(newer, "devices.json"), devices([]));
    expect(await carryDeviceUnpairings(newer, staged)).toBe(0);
    expect((JSON.parse(readFileSync(join(staged, "devices.json"), "utf8")) as { devices: unknown[] }).devices.length).toBe(1);
  });
});
