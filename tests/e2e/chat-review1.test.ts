// PR #7 review 1: each finding as a test written before its fix.
//
// 1. A cloud seat never receives anything from a local-only namespace: not
//    memory from a local-only namespace below the session's, not a SOUL file
//    kept in one. A local seat still gets that memory.
// 2. The picker knows which seats are connected: "not connected yet" is a
//    hard block, a connected seat wins over a disconnected Default Seat, no
//    seat connected is said honestly, and no error suggests a seat that is
//    not connected. Subscription seats are not served through the provider
//    port, so the hub counts them as not connected.
// 3. A deletion is journalled with the real actor (ids only), and the delete
//    route refuses a principal that may not change chat, like memory DELETE.
// 4. The SOUL read failure is logged as an error code, never a path or message.
// 5. GET /api/seats shows a non-owner only the seats usable in its namespaces.
// 6. listMessages skips only a message deleted meanwhile (ENOENT); any other
//    read error fails the list with its code.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ok, type Result } from "@nova/contracts/errors/result";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort } from "@nova/contracts/ports/memory.port";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { ChatService, type ChatEvent } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { seatsRoute, sessionsRoute, type ChatRoutesOptions } from "@nova/core/hub/chat-routes";
import { HttpError } from "@nova/core/hub/http";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { failedWords, problemThen } from "@nova/core/seats/relay";
import { SeatRegistry } from "@nova/core/seats/registry";
import type { Seat } from "@nova/core/seats/seat";
import { memoryValidators, validateJournalEntry } from "@nova/shared/memory-validator";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const OWNER = { kind: "owner" as const, id: "jeremy" };
const SCOPE = ["personal"];

const API_SEAT: Seat = {
  id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway",
  models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud",
};
const LOCAL_SEAT: Seat = {
  id: "local-qwen", label: "Qwen (local)", kind: "local", agent: "ollama", machine: "dell", account: "local",
  models: ["local-qwen"], capabilities: ["chat"], costClass: "cheap", location: "local",
};
const SUB_SEAT: Seat = {
  id: "claude-sub", label: "Claude (subscription)", kind: "subscription", agent: "claude-code", machine: "beelink", account: "owner-claude",
  models: ["claude-sonnet"], capabilities: ["chat"], costClass: "front", location: "cloud",
};

let root: string;
let upstream: ScriptedUpstream;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nova-chat-r1-"));
  upstream = await ScriptedUpstream.start();
});
afterEach(async () => {
  await upstream.close();
  rmSync(root, { recursive: true, force: true });
});

interface SetupOptions {
  seats?: Seat[];
  defaultSeatId?: string;
  /** Seat ids with a provider; default every seat. */
  connected?: Set<string>;
  memory?: MemoryPort | true;
  soul?: { text: string; namespace?: string };
}

async function setup(o: SetupOptions = {}) {
  const chatRoot = join(root, "chat");
  const store = await ChatStore.open({ root: chatRoot, validateJournal: validateJournalEntry });
  const seatList = o.seats ?? [API_SEAT, LOCAL_SEAT];
  const connected = o.connected ?? new Set(seatList.map((s) => s.id));
  const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
  const providers = (s: Seat): LlmProviderPort | undefined => (connected.has(s.id) ? client : undefined);
  const seats = new SeatRegistry({
    seats: seatList,
    defaultSeatId: o.defaultSeatId ?? seatList[0]!.id,
    namespaces: { "personal/health": { localOnly: true } },
    connected: (s) => providers(s) !== undefined,
  });
  const bus = new RecordingBus();
  const memory: MemoryPort | undefined =
    o.memory === true
      ? await FileMemoryStore.open({ root: join(root, "memory"), indexes: { grep: new GrepIndex() }, bus, validate: memoryValidators, journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "t" } })
      : o.memory;
  const chat = new ChatService({
    store,
    seats,
    providers,
    ...(memory ? { memory } : {}),
    ...(o.soul ? { soul: async () => ({ path: join(root, "SOUL.md"), text: o.soul!.text, ...(o.soul!.namespace ? { namespace: o.soul!.namespace } : {}) }) } : {}),
  });
  return { store, seats, chat, memory, chatRoot, connected };
}

async function post(chat: ChatService, sessionId: string, text: string, scope = SCOPE): Promise<ChatEvent[]> {
  const r = await chat.post(scope, OWNER, sessionId, text);
  if (!r.ok) throw r.error;
  const out: ChatEvent[] = [];
  for await (const e of r.value) out.push(e);
  return out;
}

function journalLines(dir: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".jsonl")) out.push(...readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
    }
  };
  walk(join(dir, ".journal"));
  return out.sort((a, b) => a.seq - b.seq);
}

const sentText = () => JSON.stringify(upstream.requests.map((r) => r.body));

/** Words only true at the time they were written. "Your message is saved" stays true. */
const PRESENT = /\b(is|are|am|can|cannot|has|have|does|do|stays|now|yet|runs|says|goes)\b/;

describe("review 1, finding 1: nothing from a local-only namespace reaches a cloud seat", () => {
  it("the reviewer's repro: a personal session on a cloud seat never receives personal/health memory", async () => {
    const { chat, memory } = await setup({ memory: true });
    const mem = memory as FileMemoryStore;
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/health", title: "Blood test", body: "My blood test cholesterol result is 312 MARKERX.", provenance: provenance("personal/health") });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    expect(c.value.session.seatId).toBe("claude-api");
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const events = await post(chat, c.value.session.id, "What was my blood test cholesterol result?");
    expect(events.at(-1)?.type).toBe("reply");
    expect(sentText()).not.toContain("MARKERX");
    expect(sentText()).not.toContain("cholesterol result is");
    // The report says memory was withheld, by namespace, without naming the record.
    const ctx = events.find((e) => e.type === "context");
    if (ctx?.type !== "context") throw new Error("no context event");
    expect(ctx.report.included.filter((i) => i.kind === "slice")).toEqual([]);
    expect(ctx.report.left.filter((i) => i.kind === "slice")).toEqual([]);
    expect(ctx.report.notes.join(" ")).toContain("personal/health is local-only");
  });

  it("a parent session on a cloud seat gets its own memory but none from a local-only child, at any depth", async () => {
    const { chat, memory } = await setup({ memory: true });
    const mem = memory as FileMemoryStore;
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal", body: "The Dell tailnet node is 8950 OPENFACT.", provenance: provenance("personal") });
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/health/labs", body: "The Dell tailnet node lab result DEEPMARK.", provenance: provenance("personal/health/labs") });
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/healthy", body: "The Dell tailnet node recipe SIBLINGOK.", provenance: provenance("personal/healthy") });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["8950"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "Which tailnet node is the Dell?");
    const sent = sentText();
    expect(sent).toContain("OPENFACT");
    // personal/healthy is a sibling, not below personal/health: it is not local-only.
    expect(sent).toContain("SIBLINGOK");
    expect(sent).not.toContain("DEEPMARK");
  });

  it("a hit is checked by the namespace its record reads back with, not only the one the search named", async () => {
    // A memory port whose search names one namespace and whose read returns the record from a local-only one.
    const record = { id: "rec-1", namespace: "personal/health", path: "2026/12/rec-1.md", body: "LIARMARK lab value", provenance: provenance("personal/health") };
    const lying = {
      search: async () => ok([{ record: { ...record, namespace: "personal", body: undefined }, score: 1, snippet: "" }]),
      read: async () => ok(record),
    } as unknown as MemoryPort;
    const { chat } = await setup({ memory: lying });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "lab value?");
    expect(sentText()).not.toContain("LIARMARK");
  });

  it("a hit the search places in a local-only namespace is never even read for a cloud seat", async () => {
    const reads: string[] = [];
    const port = {
      search: async () => ok([{ record: { id: "rec-2", namespace: "personal/health", path: "2026/12/rec-2.md", provenance: provenance("personal/health") }, score: 1, snippet: "" }]),
      read: async (_s: unknown, id: string): Promise<Result<unknown>> => {
        reads.push(id);
        return ok({ id, namespace: "personal/health", path: "2026/12/rec-2.md", body: "NEVERREAD", provenance: provenance("personal/health") });
      },
    } as unknown as MemoryPort;
    const { chat } = await setup({ memory: port });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "anything?");
    expect(reads).toEqual([]);
    expect(sentText()).not.toContain("NEVERREAD");
  });

  it("a local seat still gets the local-only child's memory", async () => {
    const { chat, memory } = await setup({ memory: true });
    const mem = memory as FileMemoryStore;
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/health", title: "Blood test", body: "My blood test cholesterol result is 312 MARKERX.", provenance: provenance("personal/health") });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "local-qwen" });
    if (!c.ok) throw c.error;
    expect(c.value.session.seatId).toBe("local-qwen");
    upstream.script({ kind: "reply", chunks: ["312"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "What was my blood test cholesterol result?");
    expect(sentText()).toContain("MARKERX");
  });

  it("a SOUL file kept in a local-only namespace is left out for a cloud seat and sent to a local one", async () => {
    const { chat } = await setup({ soul: { text: "SOULMARK be brief", namespace: "personal/health" } });
    const cloud = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!cloud.ok) throw cloud.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const events = await post(chat, cloud.value.session.id, "hello");
    expect(sentText()).not.toContain("SOULMARK");
    const ctx = events.find((e) => e.type === "context");
    if (ctx?.type !== "context") throw new Error("no context event");
    expect(ctx.report.notes.join(" ")).toContain("SOUL/rules was left out");

    const local = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "local-qwen" });
    if (!local.ok) throw local.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    await post(chat, local.value.session.id, "hello");
    expect(JSON.stringify(upstream.requests.at(-1)!.body)).toContain("SOULMARK");
  });
});

describe("review 1, finding 2: the picker knows which seats are connected", () => {
  it("every seat disconnected: no session is made on a pretend seat, and the reason says so plainly", async () => {
    const { chat, seats } = await setup({ connected: new Set() });
    const pick = seats.pick({ task: { kind: "chat" }, namespace: "personal" });
    expect(pick.chosen).toBeNull();
    expect(pick.considered.map((c) => c.reason)).toEqual(["Skipped: it is not connected yet.", "Skipped: it is not connected yet."]);
    expect(pick.reason).toBe("No model seat is connected yet, so nothing can answer. Claude API: it is not connected yet. Qwen (local): it is not connected yet.");
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    expect(!c.ok && c.error.code).toBe("unavailable");
    expect(!c.ok && c.error.message).toBe(pick.reason);
    expect(upstream.requests).toEqual([]);
  });

  it("a connected local seat is preferred over a disconnected Default subscription seat", async () => {
    const { chat } = await setup({ seats: [SUB_SEAT, LOCAL_SEAT], defaultSeatId: "claude-sub", connected: new Set(["local-qwen"]) });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    expect(c.value.session.seatId).toBe("local-qwen");
    expect(c.value.pick.reason).toBe("Qwen (local) on dell: Your Default Seat Claude (subscription) can't take this: it is not connected yet. Qwen (local) is the first seat in your order that can.");
  });

  it("an override of a disconnected seat is refused with the reason", async () => {
    const { seats } = await setup({ connected: new Set(["local-qwen"]) });
    const r = seats.pick({ task: { kind: "chat" }, namespace: "personal", override: "claude-api" });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.override).toMatchObject({ honoured: false, reason: "You asked for Claude API, but it is not connected yet." });
  });

  it("a rate-limited seat's error never suggests a seat that is not connected", async () => {
    const { chat, connected } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    connected.delete("local-qwen");
    upstream.script({ kind: "rate-limited", retryAfterSeconds: 600 });
    const events = await post(chat, c.value.session.id, "Hello?");
    const e = events.at(-1);
    if (e?.type !== "error") throw new Error("expected an error");
    expect(e.error.code).toBe("rate-limited");
    // Since review 2 the session would move (spec 13 #10); with nothing connected to move to, it says so and suggests nothing.
    expect(e.error.message).not.toMatch(/Qwen \(local\) could take/);
    expect(e.error.message).toMatch(/No other seat could take this session then/);
  });

  it("a session whose seat is no longer connected answers honestly", async () => {
    const { chat, connected } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    connected.delete("claude-api");
    const events = await post(chat, c.value.session.id, "Hello?");
    expect(events.map((e) => e.type)).toEqual(["owner-message", "error"]);
    const e = events[1];
    if (e?.type !== "error") throw new Error("no error");
    expect(e.error.code).toBe("unavailable");
    expect(e.error.message).toBe("When this was sent, the hub had no connection to Claude API, an API seat on beelink, so nothing answered. Your message is saved.");
    connected.delete("local-qwen");
    const again = await post(chat, c.value.session.id, "Anyone?");
    const e2 = again.at(-1);
    expect(e2?.type === "error" && e2.error.message).toBe("When this was sent, the hub had no connection to Claude API, an API seat on beelink, so nothing answered. Your message is saved.");
    expect(upstream.requests).toEqual([]);
  });
});

describe("review 1, finding 3: deletions are journalled with the real actor", () => {
  it("the journal line names who deleted, by kind and id only", async () => {
    const { chat, store, chatRoot } = await setup({ connected: new Set(["claude-api"]) });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const a = await store.append(c.value.session, { role: "owner", text: "one", author: OWNER });
    const b = await store.append(c.value.session, { role: "owner", text: "two", author: OWNER });
    if (!a.ok || !b.ok) throw new Error("append failed");
    expect((await store.deleteMessage(c.value.session, a.value.id, { kind: "device", id: "phone-1" })).ok).toBe(true);
    expect((await store.deleteMessage(c.value.session, b.value.id, OWNER)).ok).toBe(true);
    const lines = journalLines(chatRoot).filter((l) => l.kind === "message.deleted");
    expect(lines.map((l) => [l.role, (l as JournalEntry & { actor?: unknown }).actor])).toEqual([
      ["system", { kind: "device", id: "phone-1" }],
      ["owner", { kind: "owner", id: "jeremy" }],
    ]);
    for (const l of lines) expect(validateJournalEntry(l).ok).toBe(true);
  });
});

/** A ServerResponse stand-in that records what send() wrote. */
function fakeRes() {
  const r = { status: 0, body: "" as string, headersSent: false, writableFinished: false };
  const res = {
    writeHead(status: number) {
      r.status = status;
      r.headersSent = true;
      return res;
    },
    end(text?: string) {
      r.body = text ?? "";
      r.writableFinished = true;
    },
    on() {
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, r };
}

const principal = (kind: Principal["kind"], namespaces: string[]): Principal => ({ id: `${kind}-1`, kind, via: "test", namespaces });

describe("review 1, finding 3: the delete route uses the actor rules of posting", () => {
  it("a principal that may not change chat gets 403 and nothing is deleted; a device's delete is journalled as that device", async () => {
    const { chat, store, seats, chatRoot } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const m = await store.append(c.value.session, { role: "owner", text: "keep me", author: OWNER });
    if (!m.ok) throw m.error;
    const o: ChatRoutesOptions = { chat, store, seats, maxBodyBytes: 1024, log: () => {} };
    const req = {} as IncomingMessage;

    const user = fakeRes();
    const refused = await sessionsRoute(req, user.res, [c.value.session.id, "messages", m.value.id], "DELETE", principal("user", ["personal"]), o).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(403);
    const still = await store.listMessages(c.value.session);
    expect(still.ok && still.value.map((x) => x.text)).toEqual(["keep me"]);

    const device = fakeRes();
    await sessionsRoute(req, device.res, [c.value.session.id, "messages", m.value.id], "DELETE", principal("device", ["personal"]), o);
    expect(device.r.status).toBe(200);
    expect(journalLines(chatRoot).at(-1)).toMatchObject({ kind: "message.deleted", role: "system", actor: { kind: "device", id: "device-1" } });
  });
});

describe("review 1, finding 5: GET /api/seats shows a non-owner only the seats usable in its namespaces", () => {
  it("a principal whose namespaces are all local-only sees no cloud seat; the owner sees every seat", async () => {
    const { chat, store, seats } = await setup();
    const o: ChatRoutesOptions = { chat, store, seats, maxBodyBytes: 1024, log: () => {} };
    const url = new URL("http://hub/api/seats");
    const asDevice = fakeRes();
    seatsRoute(asDevice.res, url, principal("device", ["personal/health"]), o);
    const d = JSON.parse(asDevice.r.body) as { seats: { id: string }[]; defaultSeat: string | null };
    expect(d.seats.map((s) => s.id)).toEqual(["local-qwen"]);
    expect(d.defaultSeat).toBeNull();

    const none = fakeRes();
    seatsRoute(none.res, url, principal("service", []), o);
    expect((JSON.parse(none.r.body) as { seats: unknown[] }).seats).toEqual([]);

    const asOwner = fakeRes();
    seatsRoute(asOwner.res, url, principal("owner", ["personal/health"]), o);
    expect((JSON.parse(asOwner.r.body) as { seats: { id: string }[] }).seats.map((s) => s.id)).toEqual(["claude-api", "local-qwen"]);

    // With ?namespace=, a non-owner's considered list holds only the seats it may see too.
    const picked = fakeRes();
    seatsRoute(picked.res, new URL("http://hub/api/seats?namespace=personal/health"), principal("device", ["personal/health"]), o);
    const p = JSON.parse(picked.r.body) as { seats: { id: string }[]; pick: { considered: { seatId: string }[] } };
    expect(p.seats.map((s) => s.id)).toEqual(["local-qwen"]);
    expect(p.pick.considered.map((x) => x.seatId)).toEqual(["local-qwen"]);
  });
});

describe("review 1, finding 6: listMessages skips only a message deleted meanwhile", () => {
  it("a message file that cannot be read for another reason fails the list with its code, never a silent gap", async () => {
    const { chat, store, chatRoot } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const m = await store.append(c.value.session, { role: "owner", text: "fine", author: OWNER });
    if (!m.ok) throw m.error;
    // A folder where a message file should be: reading it fails with EISDIR, not ENOENT.
    mkdirSync(join(chatRoot, "sessions", c.value.session.id, "msg-broken.md"));
    const r = await store.listMessages(c.value.session);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("unavailable");
    expect(r.error.message).toBe("a message in this session could not be read (EISDIR); the list is not shown with a gap in it");
    expect(r.error.message).not.toContain(chatRoot);
    // Posting into the session fails the same way, before anything is stored or sent.
    const p = await chat.post(SCOPE, OWNER, c.value.session.id, "hello");
    expect(!p.ok && p.error.code).toBe("unavailable");
    expect(upstream.requests).toEqual([]);
  });
});

describe("review 1, findings 2 and 4 in the hub", () => {
  let dataDir: string;
  let hub: Hub | undefined;
  afterEach(async () => {
    await hub?.close();
    hub = undefined;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function start(options: { providers?: (s: Seat) => LlmProviderPort | undefined; soulFile?: string; log?: (l: string) => void } = {}) {
    dataDir = mkdtempSync(join(tmpdir(), "nova-hub-r1-"));
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;
    delete raw["llm"]; // tests reach no real gateway
    const config = parseHubConfig({ ...raw, listen: { host: "127.0.0.1", port: 0 }, dataDir, memory: { device: "beelink" }, ...(options.soulFile ? { chat: { soulFile: options.soulFile } } : {}) }, process.cwd());
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: options.log ?? (() => {}), ...(options.providers ? { providers: options.providers } : {}) });
    await hub.listen();
    return hub;
  }

  it("a subscription seat counts as not connected even when a provider is handed in: it is not served through the provider port", async () => {
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["gemma4"] });
    const h = await start({ providers: () => client });
    expect(h.seats.status().map((s) => [s.seat.id, h.seats.isConnected(s.seat.id)])).toEqual([
      ["claude-sub", false],
      ["codex-sub", false],
      ["local-gemma", true],
    ]);
    const pick = h.seats.pick({ task: { kind: "chat" }, namespace: "personal" });
    expect(pick.chosen?.id).toBe("local-gemma");
    expect(pick.reason).toContain("Your Default Seat Claude (subscription) can't take this: it is not connected: no paired machine named beelink offers it.");
  });

  it("a SOUL file that cannot be read is logged with its error code only", async () => {
    const lines: string[] = [];
    const missing = join(tmpdir(), "nova-r1-no-such-dir", "SECRETNAME-SOUL.md");
    // The dev config's local seat uses gemma4: the upstream serves it, so the local-only placement check (review 2) passes.
    await upstream.close();
    upstream = await ScriptedUpstream.start([{ id: "gemma4", owned_by: "ollama" }]);
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["gemma4"] });
    const h = await start({ soulFile: missing, providers: () => client, log: (l) => lines.push(l) });
    const c = await h.chat.createSession(["personal"], OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    await post(h.chat, c.value.session.id, "hello");
    const soulLines = lines.filter((l) => l.includes("SOUL"));
    expect(soulLines).toEqual(["hub: the SOUL file could not be read (ENOENT); replies go without it"]);
    expect(lines.join("\n")).not.toContain("SECRETNAME");
  });
});

describe("review 6: why a reply failed reads as true an hour later", () => {
  const past = (e: ChatEvent | undefined) => {
    if (e?.type !== "error") throw new Error("no error");
    expect(e.error.message.replaceAll("Your message is saved", "").replace(/A local-only session never goes to a cloud seat|Nova does not carry a conversation across that change/, "")).not.toMatch(PRESENT);
  };
  const started = async (o: SetupOptions = {}) => {
    const x = await setup(o);
    const c = await x.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    return { ...x, session: c.value.session, send: async () => past((await post(x.chat, c.value.session.id, "Hello?")).at(-1)) };
  };
  it("offline", async () => {
    const x = await started();
    x.seats.markOffline("claude-api", "its CLI is not signed in");
    await x.send();
  });
  it("not connected", async () => {
    const x = await started();
    x.connected.delete("claude-api");
    await x.send();
  });
  it("usage limit, nowhere to move", async () => {
    const x = await started();
    x.connected.delete("local-qwen");
    x.seats.markUsageLimited("claude-api", new Date(Date.now() + 600_000));
    await x.send();
  });
  it("usage limit the provider reported", async () => {
    const x = await started({ seats: [API_SEAT] });
    upstream.script({ kind: "rate-limited", retryAfterSeconds: 600 });
    await x.send();
  });
  it("location changed", async () => {
    const x = await started();
    const u = await x.store.updateSession(x.session, { seatLocation: "local" }, "session.seat-changed");
    expect(u.ok).toBe(true);
    await x.send();
  });
  it("local-only", async () => {
    const x = await started();
    const u = await x.store.updateSession(x.session, { localOnly: true }, "session.local-only");
    expect(u.ok).toBe(true);
    await x.send();
  });
  it("the seat is not registered any more", async () => {
    const x = await started();
    const u = await x.store.updateSession(x.session, { seatId: "gone" }, "session.seat-changed");
    expect(u.ok).toBe(true);
    await x.send();
  });
  it("every reason a driven seat gives", () => {
    const codes = ["cli-missing", "not-signed-in", "cli-failed", "bad-output", "refused", "busy", "stopped", "timeout", "cli-unsupported", "cli-unsafe", "output-too-long"] as const;
    for (const c of codes) expect(failedWords(c)).not.toMatch(PRESENT);
    const problems = ["cli-missing", "not-signed-in", "cli-failed", "unsupported-agent", "cli-unsupported", "cli-unsafe", "machine-offline", "not-offered", "agent-mismatch", "machine-ambiguous"] as const;
    for (const p of problems) expect(problemThen(p)).not.toMatch(PRESENT);
  });
});
