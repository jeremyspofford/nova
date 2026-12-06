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

describe("memory carrier: a file removed by hand (review 3, B1)", () => {
  const ROD = { kind: "owner", id: "file-removed-on-disk" };
  const key = (id: string) => recordKey("personal", id);
  async function liveMemory() {
    const live = join(work, "live");
    const m = await openMemory(live);
    const w = await m.write(scope, { namespace: "personal", body: "body 6f6f-marker", provenance: { source: { kind: "owner-edit", ref: "hub-api" }, createdAt: new Date().toISOString(), namespace: "personal", author: owner } });
    if (!w.ok) throw w.error;
    const [file] = grepTree(live, "6f6f-marker");
    const bytes = readFileSync(file!);
    const staged = (n: string) => {
      cpSync(live, join(work, n), { recursive: true });
      return join(work, n);
    };
    const tick = () => new Promise((r) => setTimeout(r, 3));
    return {
      live,
      m,
      id: w.value.id,
      file: file!,
      staged,
      remove: async () => {
        await tick();
        rmSync(file!);
        await m.scan(scope);
      },
      putBack: async () => {
        await tick();
        writeFileSync(file!, bytes);
        await m.scan(scope);
      },
      bytes,
    };
  }
  const served = async (root: string, id: string) => (await (await openMemory(root)).read(scope, id)).ok;

  it("its file under any name is left out; a copy (<id>.orig.md) stays the owner's and is not served", async () => {
    const t = await liveMemory();
    const copy = t.file.replace(/\.md$/, ".orig.md");
    writeFileSync(copy, t.bytes);
    const staged = t.staged("staged");
    const inStaged = join(staged, t.file.slice(t.live.length + 1));
    writeFileSync(join(inStaged, "..", "Renamed by hand.md"), t.bytes);
    await t.remove();
    expect(await memoryCarrier.carry([t.live], staged)).toBe(1);
    expect(grepTree(staged, "6f6f-marker").map((f) => f.slice(staged.length))).toEqual([inStaged.replace(/\.md$/, ".orig.md").slice(staged.length)]);
    expect(await served(staged, t.id)).toBe(false);
    expect(await served(staged, t.id)).toBe(false);
  });

  it("removed, put back, removed, put back: the last one decides, also through a chain of restores", async () => {
    const t = await liveMemory();
    const s1 = t.staged("s1");
    await t.remove();
    const s2 = t.staged("s2");
    await t.putBack();
    await t.remove();
    const s3 = t.staged("s3");
    const a = join(work, "a");
    cpSync(s1, a, { recursive: true });
    expect(await memoryCarrier.carry([s2, s3], a)).toBe(1);
    expect(await served(a, t.id)).toBe(false);
    // S2 (removed, not put back yet) is restored while S3 is known: what it carries still says "removed last".
    const b = join(work, "b");
    cpSync(s2, b, { recursive: true });
    await memoryCarrier.carry([s3], b);
    const c = join(work, "c");
    cpSync(s1, c, { recursive: true });
    expect(await memoryCarrier.carry([b], c)).toBe(1);
    expect(await served(c, t.id)).toBe(false);

    await t.putBack();
    const d = join(work, "d");
    cpSync(s1, d, { recursive: true });
    expect(await memoryCarrier.carry([s2, s3, t.live], d)).toBe(0);
    expect(await served(d, t.id)).toBe(true);
    // Only what d carried is known now, beside the older snapshots.
    const e = join(work, "e");
    cpSync(s1, e, { recursive: true });
    expect(await memoryCarrier.carry([s2, s3, d], e)).toBe(0);
    expect(await served(e, t.id)).toBe(true);
  });

  it("a file put back in the live folder the hub has not looked at yet comes back, as it would have without the restore", async () => {
    const t = await liveMemory();
    const s1 = t.staged("s1");
    await t.remove();
    writeFileSync(t.file, t.bytes);
    expect(existsSync(join(t.live, ".tombstones", `${key(t.id)}.json`))).toBe(true);
    expect(await memoryCarrier.carry([t.live], s1)).toBe(0);
    expect(await served(s1, t.id)).toBe(true);
  });

  it("a deletion asked for after it was removed by hand stays final", async () => {
    const t = await liveMemory();
    const s1 = t.staged("s1");
    await t.remove();
    const s2 = t.staged("s2");
    expect(JSON.parse(readFileSync(join(s2, ".tombstones", `${key(t.id)}.json`), "utf8")).deletion.requestedBy).toEqual(ROD);
    await t.putBack();
    expect((await t.m.delete(scope, t.id, owner)).ok).toBe(true);
    expect(await memoryCarrier.carry([s2, t.live], s1)).toBe(1);
    expect(await served(s1, t.id)).toBe(false);
    expect(grepTree(s1, "6f6f-marker")).toEqual([]);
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
