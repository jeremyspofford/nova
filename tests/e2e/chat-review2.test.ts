// PR #7 review 2: each finding as a test written before its fix. Ports the
// reviewer's probes (zz-review2-probe, zz-review2-rt) as assertions.
//
// 1. A principal sees, in every reason and list, only the seats it may see:
//    a device scoped to a local-only namespace never reads a cloud seat's
//    name (seats, session create, session get, the saved seatReason). The
//    owner still sees every seat.
// 2. A session that ever used a local-only scope never reaches a cloud seat;
//    a seat whose location changed since the session recorded it is refused;
//    a cloud seat never receives a turn a local seat wrote.
// 3. Core sends placement "local-only" for local work, checks the model is
//    local before sending, and discards a reply a non-local model wrote.
// 4. A usage-limited seat hands the session to another allowed seat, says so,
//    and the reply continues.
// 5-15: the non-blocking findings (store robustness, query echo, SOUL id and
//    realpath, CRLF).

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err, ok } from "@nova/contracts/errors/result";
import type { ChatRequest, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort } from "@nova/contracts/ports/memory.port";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { parseMessage, serializeMessage } from "@nova/core/chat/message-file";
import { ChatService, type ChatEvent } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { seatsRoute, sessionsRoute, type ChatRoutesOptions } from "@nova/core/hub/chat-routes";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { SeatRegistry } from "@nova/core/seats/registry";
import type { Seat } from "@nova/core/seats/seat";
import { memoryValidators, validateJournalEntry } from "@nova/shared/memory-validator";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";
import { RecordingBus } from "../contract/memory/suite.ts";
import { provenance } from "../fixtures/memory/records.ts";

const OWNER = { kind: "owner" as const, id: "jeremy" };
const DEVICE = { kind: "device" as const, id: "device-1" };
const SCOPE = ["personal"];
const HEALTH = ["personal/health"];

const API_SEAT: Seat = {
  id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway",
  models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud",
};
const LOCAL_SEAT: Seat = {
  id: "local-qwen", label: "Qwen (local)", kind: "local", agent: "ollama", machine: "dell", account: "local",
  models: ["local-qwen"], capabilities: ["chat"], costClass: "cheap", location: "local",
};
const LOCAL_TWO: Seat = {
  id: "local-spare", label: "Spare (local)", kind: "local", agent: "ollama", machine: "beelink", account: "local",
  models: ["local-qwen"], capabilities: ["chat"], costClass: "cheap", location: "local",
};

let root: string;
let upstream: ScriptedUpstream;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nova-chat-r2-"));
  upstream = await ScriptedUpstream.start();
});
afterEach(async () => {
  await upstream.close();
  rmSync(root, { recursive: true, force: true });
});

interface SetupOptions {
  seats?: Seat[];
  defaultSeatId?: string;
  memory?: true;
  /** Wrap the provider (to record requests or break it). */
  wrap?: (p: LlmProviderPort) => LlmProviderPort;
  logs?: string[];
}

async function setup(o: SetupOptions = {}) {
  const chatRoot = join(root, "chat");
  const store = await ChatStore.open({ root: chatRoot, validateJournal: validateJournalEntry, ...(o.logs ? { log: (l: string) => o.logs!.push(l) } : {}) });
  const seatList = o.seats ?? [API_SEAT, LOCAL_SEAT];
  const client: LlmProviderPort = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
  const provider = o.wrap ? o.wrap(client) : client;
  const seats = new SeatRegistry({
    seats: seatList,
    defaultSeatId: o.defaultSeatId ?? seatList[0]!.id,
    namespaces: { "personal/health": { localOnly: true } },
    connected: () => true,
  });
  const memory: MemoryPort | undefined = o.memory
    ? await FileMemoryStore.open({ root: join(root, "memory"), indexes: { grep: new GrepIndex() }, bus: new RecordingBus(), validate: memoryValidators, journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "t" } })
    : undefined;
  const chat = new ChatService({ store, seats, providers: () => provider, ...(memory ? { memory } : {}) });
  const routes: ChatRoutesOptions = { chat, store, seats, maxBodyBytes: 64 * 1024, log: () => {} };
  return { store, seats, chat, memory, chatRoot, routes };
}

async function drain(r: Awaited<ReturnType<ChatService["post"]>>): Promise<ChatEvent[]> {
  if (!r.ok) throw r.error;
  const out: ChatEvent[] = [];
  for await (const e of r.value) out.push(e);
  return out;
}

const post = (chat: ChatService, sessionId: string, text: string, scope = SCOPE, author: typeof OWNER | typeof DEVICE = OWNER) => chat.post(scope, author, sessionId, text).then(drain);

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
  return out;
}

function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (readFileSync(p).includes(Buffer.from(needle))) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

const chatBodies = () => upstream.requests.filter((r) => r.path === "/v1/chat/completions").map((r) => JSON.stringify(r.body));

function fakeRes() {
  const r = { status: 0, body: "", writes: [] as string[] };
  const res = {
    writableFinished: false,
    writeHead(status: number) {
      r.status = status;
      return res;
    },
    write(text: string) {
      r.writes.push(text);
      return true;
    },
    end(text?: string) {
      r.body = text ?? "";
      res.writableFinished = true;
    },
    on() {
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, r };
}

function jsonReq(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
}

const principal = (kind: Principal["kind"], namespaces: string[]): Principal => ({ id: kind === "owner" ? "jeremy" : `${kind}-1`, kind, via: "test", namespaces });

const CLOUD_NAMES = ["claude-api", "Claude API"];
const expectNoCloudName = (text: string) => {
  for (const n of CLOUD_NAMES) expect(text, `"${n}" was shown`).not.toContain(n);
};

describe("review 2, finding 1: reasons and lists name only seats the caller can see", () => {
  it("a device scoped to a local-only namespace sees no cloud seat name: seats, session create, session get, list, the saved reason", async () => {
    const { routes, chatRoot } = await setup(); // the Default Seat is the cloud seat
    const device = principal("device", HEALTH);

    for (const q of ["", "?namespace=personal/health", "?namespace=personal/health&seat=claude-api", "?namespace=personal/health&task=code"]) {
      const f = fakeRes();
      seatsRoute(f.res, new URL(`http://hub/api/seats${q}`), device, routes);
      expect(f.r.status).toBe(200);
      expectNoCloudName(f.r.body);
    }

    const created = fakeRes();
    await sessionsRoute(jsonReq({ namespace: "personal/health", project: "general" }), created.res, [], "POST", device, routes);
    expect(created.r.status).toBe(201);
    expectNoCloudName(created.r.body);
    const session = (JSON.parse(created.r.body) as { session: { id: string; seatId: string } }).session;
    expect(session.seatId).toBe("local-qwen");

    const one = fakeRes();
    await sessionsRoute({} as IncomingMessage, one.res, [session.id], "GET", device, routes);
    expect(one.r.status).toBe(200);
    expectNoCloudName(one.r.body);
    const list = fakeRes();
    await sessionsRoute({} as IncomingMessage, list.res, [], "GET", device, routes);
    expectNoCloudName(list.r.body);

    expectNoCloudName(readFileSync(join(chatRoot, "sessions", session.id, "session.json"), "utf8"));
  });

  it("an override of a seat the caller cannot see reads as no such seat, and the asked value is not echoed", async () => {
    const { routes } = await setup();
    const f = fakeRes();
    await sessionsRoute(jsonReq({ namespace: "personal/health", project: "general", seat: "claude-api" }), f.res, [], "POST", principal("device", HEALTH), routes);
    expect(f.r.status).toBe(201);
    expectNoCloudName(f.r.body);
    expect(f.r.body).toContain("There is no seat by that name.");
  });

  it("a session the owner made is read by that device without names it cannot see; the owner reads the full reason", async () => {
    const { chat, routes } = await setup();
    const c = await chat.createSession(SCOPE.concat(HEALTH), OWNER, { namespace: "personal/health", project: "general", seat: "claude-api" });
    if (!c.ok) throw c.error;
    expect(c.value.pick.reason).toContain("Claude API"); // the owner sees everything

    const asDevice = fakeRes();
    await sessionsRoute({} as IncomingMessage, asDevice.res, [c.value.session.id], "GET", principal("device", HEALTH), routes);
    expect(asDevice.r.status).toBe(200);
    expectNoCloudName(asDevice.r.body);
    expect((JSON.parse(asDevice.r.body) as { seatReason: string }).seatReason).toContain("Qwen (local)");

    const asOwner = fakeRes();
    await sessionsRoute({} as IncomingMessage, asOwner.res, [c.value.session.id], "GET", principal("owner", ["personal"]), routes);
    expect((JSON.parse(asOwner.r.body) as { seatReason: string }).seatReason).toContain("Claude API");
  });

  it("the owner still sees every seat and every reason", async () => {
    const { routes } = await setup();
    const f = fakeRes();
    seatsRoute(f.res, new URL("http://hub/api/seats?namespace=personal/health"), principal("owner", ["personal"]), routes);
    expect(f.r.body).toContain("claude-api");
    expect(f.r.body).toContain("Claude API");
  });
});

describe("review 2, finding 2: local-only content never reaches a cloud seat through history", () => {
  it("the reviewer's P2 repro: lan-api flips to cloud after a restart; nothing is sent to it", async () => {
    const { store, memory } = await setup({ memory: true });
    const mem = memory as FileMemoryStore;
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/health", title: "Blood", body: "cholesterol 312 HEALTHMARK", provenance: provenance("personal/health") });
    const X_LOCAL: Seat = { ...API_SEAT, id: "lan-api", label: "LAN API", location: "local", models: ["local-qwen"] };
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
    const mk = (seat: Seat) => {
      const seats = new SeatRegistry({ seats: [seat], defaultSeatId: seat.id, namespaces: { "personal/health": { localOnly: true } }, connected: () => true });
      return new ChatService({ store, seats, providers: () => client, memory: mem });
    };
    const chat1 = mk(X_LOCAL);
    const c = await chat1.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["Your cholesterol was 312 HEALTHMARK"], inputTokens: 1, outputTokens: 1 });
    await post(chat1, c.value.session.id, "What was my cholesterol?");
    expect(chatBodies().at(-1)).toContain("HEALTHMARK"); // a local seat may read local-only memory
    const before = chatBodies().length;

    // The owner points the same seat id at a cloud model and restarts.
    const chat2 = mk({ ...X_LOCAL, location: "cloud" });
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const ev = await post(chat2, c.value.session.id, "thanks, anything else?");
    const last = ev.at(-1);
    expect(last?.type).toBe("error");
    expect(["permission-denied", "conflict"]).toContain(last?.type === "error" ? last.error.code : "no error");
    expect(chatBodies().length, "something was sent to the cloud seat").toBe(before);
    expect(chatBodies().slice(before).join("")).not.toContain("HEALTHMARK");
  });

  it("a seat whose location changed since the session recorded it is refused, even with no local-only content", async () => {
    const { store } = await setup();
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
    const mk = (seat: Seat) => new ChatService({ store, seats: new SeatRegistry({ seats: [seat], defaultSeatId: seat.id, connected: () => true }), providers: () => client });
    const seat: Seat = { ...API_SEAT, id: "lan-api", label: "LAN API", location: "local", models: ["local-qwen"] };
    const c = await mk(seat).createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const ev = await post(mk({ ...seat, location: "cloud", models: ["front-model"] }), c.value.session.id, "hello");
    const last = ev.at(-1);
    expect(last?.type === "error" && last.error.code).toBe("conflict");
    expect(last?.type === "error" && last.error.message).toContain("LAN API");
    expect(chatBodies()).toEqual([]);
  });

  it("a session that used local-only memory is marked, on disk, and never moves to a cloud seat", async () => {
    const { chat, seats, memory, chatRoot } = await setup({ memory: true, seats: [LOCAL_SEAT, API_SEAT] });
    const mem = memory as FileMemoryStore;
    await mem.write({ namespaces: ["personal"] }, { namespace: "personal/health", title: "Blood", body: "cholesterol 312 HEALTHMARK", provenance: provenance("personal/health") });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    expect(c.value.session.localOnly).toBe(false);
    upstream.script({ kind: "reply", chunks: ["312 HEALTHMARK"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "What was my cholesterol?");
    const onDisk = JSON.parse(readFileSync(join(chatRoot, "sessions", c.value.session.id, "session.json"), "utf8")) as { localOnly: boolean };
    expect(onDisk.localOnly).toBe(true);

    seats.markUsageLimited("local-qwen", new Date(Date.now() + 3_600_000));
    const before = chatBodies().length;
    const ev = await post(chat, c.value.session.id, "anything else?");
    const last = ev.at(-1);
    expect(last?.type).toBe("error");
    expect(last?.type === "error" && last.error.message).toMatch(/local-only/);
    expect(chatBodies().length).toBe(before);
  });

  it("a cloud seat that takes over a session never receives a turn a local seat wrote", async () => {
    const { chat, seats } = await setup({ seats: [LOCAL_SEAT, API_SEAT] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["LOCALREPLYMARK"], inputTokens: 1, outputTokens: 1 });
    await post(chat, c.value.session.id, "OWNERTURNMARK first question");
    seats.markUsageLimited("local-qwen", new Date(Date.now() + 3_600_000));
    upstream.script({ kind: "reply", chunks: ["cloud answer"], inputTokens: 1, outputTokens: 1 });
    const ev = await post(chat, c.value.session.id, "second question");
    expect(ev.at(-1)?.type).toBe("reply");
    const sent = chatBodies().at(-1)!;
    expect(sent).toContain("OWNERTURNMARK");
    expect(sent).not.toContain("LOCALREPLYMARK");
    const ctx = ev.find((e) => e.type === "context");
    expect(ctx?.type === "context" && ctx.report.left.some((i) => /local seat/.test(i.reason))).toBe(true);
  });
});

describe("review 2, finding 3: placement is enforced by core", () => {
  function recording(sent: ChatRequest[]) {
    return (p: LlmProviderPort): LlmProviderPort => ({
      models: () => p.models(),
      health: () => p.health(),
      complete: (r) => p.complete(r),
      stream: (r) => {
        sent.push(r);
        return p.stream(r);
      },
    });
  }

  it("core sends placement local-only for a local seat or a local-only session, and any for a cloud seat", async () => {
    const sent: ChatRequest[] = [];
    const { chat } = await setup({ wrap: recording(sent) });
    const cloud = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    const local = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "local-qwen" });
    if (!cloud.ok || !local.ok) throw new Error("no session");
    upstream.script({ kind: "reply", chunks: ["a"], inputTokens: 1, outputTokens: 1 }, { kind: "reply", chunks: ["b"], inputTokens: 1, outputTokens: 1 });
    await post(chat, cloud.value.session.id, "hi");
    await post(chat, local.value.session.id, "hi");
    expect(sent.map((r) => [r.model, r.placement])).toEqual([
      ["front-model", "any"],
      ["local-qwen", "local-only"],
    ]);
  });

  it("a local seat whose model the provider does not report as local is never sent anything", async () => {
    const WRONG: Seat = { ...LOCAL_SEAT, models: ["front-model"] };
    const { chat } = await setup({ seats: [WRONG] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const ev = await post(chat, c.value.session.id, "hello");
    const last = ev.at(-1);
    expect(last?.type === "error" && last.error.code).toBe("permission-denied");
    expect(chatBodies()).toEqual([]);
  });

  it("a reply a non-local model wrote under local-only is discarded, never stored; the seat is marked unhealthy", async () => {
    // A provider that ignores placement (the broken variant): core is the second line.
    const broken = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"], fault: "ignore-placement" });
    const { chat, seats, store, chatRoot } = await setup({ seats: [LOCAL_SEAT], wrap: () => broken });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["CLOUDREPLYMARK"], inputTokens: 1, outputTokens: 1, model: "front-model" });
    const ev = await post(chat, c.value.session.id, "hello");
    const last = ev.at(-1);
    expect(last?.type === "error" && last.error.code).toBe("upstream-error");
    const msgs = await store.listMessages(c.value.session);
    expect(msgs.ok && msgs.value.map((m) => m.role)).toEqual(["owner"]);
    expect(filesHolding(chatRoot, "CLOUDREPLYMARK")).toEqual([]);
    expect(seats.availability("local-qwen").state).toBe("offline");
    expect(journalLines(chatRoot).map((j) => j.kind)).toContain("message.reply-failed");
  });
});

describe("review 2, finding 4: a usage-limited seat hands the session on and the work continues", () => {
  it("moves to another seat, says which and why in the stream and on the session, and replies", async () => {
    const { chat, seats, chatRoot } = await setup({ seats: [LOCAL_SEAT, LOCAL_TWO] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    seats.markUsageLimited("local-qwen", new Date(Date.now() + 3_600_000));
    upstream.script({ kind: "reply", chunks: ["from the spare"], inputTokens: 1, outputTokens: 1 });
    const ev = await post(chat, c.value.session.id, "hello");
    expect(ev.map((e) => e.type)).toEqual(["owner-message", "seat-changed", "seat", "context", "text", "reply"]);
    const moved = ev.find((e) => e.type === "seat-changed");
    expect(moved?.type === "seat-changed" && [moved.from, moved.to]).toEqual(["local-qwen", "local-spare"]);
    expect(moved?.type === "seat-changed" && moved.reason).toMatch(/Qwen \(local\) hit its usage limit/);
    const reply = ev.at(-1);
    expect(reply?.type === "reply" && reply.message.seatId).toBe("local-spare");
    const onDisk = JSON.parse(readFileSync(join(chatRoot, "sessions", c.value.session.id, "session.json"), "utf8")) as { seatId: string; seatReason: string; machine: string };
    expect(onDisk.seatId).toBe("local-spare");
    expect(onDisk.machine).toBe("beelink");
    expect(onDisk.seatReason).toMatch(/usage limit/);
    expect(journalLines(chatRoot).map((j) => j.kind)).toContain("session.seat-changed");
  });

  it("a rate limit before the first token moves the session, and the same message is answered", async () => {
    const { chat } = await setup({ seats: [LOCAL_SEAT, LOCAL_TWO] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "rate-limited", retryAfterSeconds: 60 }, { kind: "reply", chunks: ["continued"], inputTokens: 1, outputTokens: 1 });
    const ev = await post(chat, c.value.session.id, "hello");
    expect(ev.filter((e) => e.type === "seat-changed")).toHaveLength(1);
    const last = ev.at(-1);
    expect(last?.type === "reply" && [last.message.text, last.message.seatId]).toEqual(["continued", "local-spare"]);
  });

  it("a local-only session moves only to a local seat, never the cloud one first in order", async () => {
    const { chat, seats } = await setup({ seats: [LOCAL_SEAT, API_SEAT, LOCAL_TWO] });
    const c = await chat.createSession(HEALTH, OWNER, { namespace: "personal/health", project: "general" });
    if (!c.ok) throw c.error;
    seats.markUsageLimited("local-qwen", new Date(Date.now() + 3_600_000));
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const ev = await post(chat, c.value.session.id, "hello", HEALTH);
    const last = ev.at(-1);
    expect(last?.type === "reply" && last.message.seatId).toBe("local-spare");
  });

  it("no seat qualifies: an honest reason, nothing sent", async () => {
    const { chat, seats } = await setup({ seats: [LOCAL_SEAT, API_SEAT] });
    const c = await chat.createSession(HEALTH, OWNER, { namespace: "personal/health", project: "general" });
    if (!c.ok) throw c.error;
    seats.markUsageLimited("local-qwen", new Date(Date.now() + 3_600_000));
    const ev = await post(chat, c.value.session.id, "hello", HEALTH);
    const last = ev.at(-1);
    expect(last?.type === "error" && last.error.code).toBe("rate-limited");
    expect(last?.type === "error" && last.error.message).toMatch(/usage limit/);
    expect(last?.type === "error" && last.error.message).toMatch(/no other seat could take/i);
    expect(chatBodies()).toEqual([]);
  });
});

describe("review 2, findings 5-15", () => {
  it("5: a bad session.json is skipped and reported by code; the list never fails", async () => {
    const chatRoot = join(root, "chat");
    for (const [id, text] of [["s-bad", JSON.stringify({ id: "s-bad" })], ["s-junk", "{not json"], ["s-wrongtype", JSON.stringify({ id: "s-wrongtype", namespace: 7, createdAt: {} })]] as const) {
      mkdirSync(join(chatRoot, "sessions", id), { recursive: true });
      writeFileSync(join(chatRoot, "sessions", id, "session.json"), text);
    }
    const logs: string[] = [];
    const { chat, store, routes } = await setup({ seats: [LOCAL_SEAT], logs });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    expect(store.listSessions(SCOPE).map((s) => s.id)).toEqual([c.value.session.id]);
    const f = fakeRes();
    await sessionsRoute({} as IncomingMessage, f.res, [], "GET", principal("owner", SCOPE), routes);
    expect(f.r.status).toBe(200);
    expect(logs.filter((l) => l.includes("s-bad") || l.includes("s-junk") || l.includes("s-wrongtype"))).toHaveLength(3);
    expect(logs.join("\n")).not.toContain(chatRoot);
  });

  it("6: a huge retry-after is clamped; the stream ends with one error event, a journal line and the seat marked", async () => {
    const { chat, seats, chatRoot } = await setup({ seats: [LOCAL_SEAT] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "rate-limited", retryAfterSeconds: 1e17 });
    const ev = await post(chat, c.value.session.id, "hi");
    const last = ev.at(-1);
    expect(last?.type === "error" && last.error.code).toBe("rate-limited");
    const a = seats.availability("local-qwen");
    expect(a.state).toBe("usage-limited");
    expect(a.state === "usage-limited" && Number.isFinite(new Date(a.until).getTime())).toBe(true);
    expect(journalLines(chatRoot).map((j) => j.kind)).toContain("message.reply-failed");
  });

  it("6: a provider that throws mid-stream still ends the stream with an error event and a journal line, and the seat is marked", async () => {
    const throwing = (p: LlmProviderPort): LlmProviderPort => ({
      models: () => p.models(),
      health: () => p.health(),
      complete: (r) => p.complete(r),
      stream: async () =>
        ok(
          (async function* () {
            yield { type: "text" as const, text: "par" };
            throw new RangeError("Invalid time value");
          })(),
        ),
    });
    const { chat, seats, chatRoot } = await setup({ seats: [LOCAL_SEAT], wrap: throwing });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const ev = await post(chat, c.value.session.id, "hi");
    expect(ev.at(-1)?.type).toBe("error");
    expect(ev.filter((e) => e.type === "error")).toHaveLength(1);
    expect(journalLines(chatRoot).map((j) => j.kind)).toContain("message.reply-failed");
    expect(seats.availability("local-qwen").state).not.toBe("available");
  });

  it("7: query parameters are validated and unknown values are never echoed", async () => {
    const { routes } = await setup();
    const owner = principal("owner", SCOPE);
    const bad = fakeRes();
    seatsRoute(bad.res, new URL("http://hub/api/seats?namespace=personal&seat=%3Cimg%20src%3Dx%3E&task=%3Cb%3E&machine=zz"), owner, routes);
    expect(bad.r.status).toBe(400);
    expect(bad.r.body).not.toContain("<img");
    expect(bad.r.body).not.toContain("<b>");
    const unknown = fakeRes();
    seatsRoute(unknown.res, new URL("http://hub/api/seats?namespace=personal&seat=nosuchseat&task=nosuchtask&machine=nosuchmachine"), owner, routes);
    for (const v of ["nosuchseat", "nosuchtask", "nosuchmachine"]) expect(unknown.r.body).not.toContain(v);
  });

  it("8: a readdir error on the session folder fails the list with its code", async () => {
    const { chat, store, chatRoot } = await setup({ seats: [LOCAL_SEAT] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    rmSync(join(chatRoot, "sessions", c.value.session.id), { recursive: true });
    writeFileSync(join(chatRoot, "sessions", c.value.session.id), "not a folder");
    const r = await store.listMessages(c.value.session);
    expect(!r.ok && r.error.code).toBe("unavailable");
    expect(!r.ok && r.error.message).toContain("ENOTDIR");
    expect(!r.ok && r.error.message).not.toContain(chatRoot);
  });

  it("8: a message file that does not parse fails the list with a code, never a silent gap", async () => {
    const { chat, store, chatRoot } = await setup({ seats: [LOCAL_SEAT] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const m = await store.append(c.value.session, { role: "owner", text: "keep", author: OWNER });
    if (!m.ok) throw m.error;
    writeFileSync(join(chatRoot, "sessions", c.value.session.id, "msg-broken.md"), "no frontmatter here");
    const r = await store.listMessages(c.value.session);
    expect(!r.ok && r.error.code).toBe("unavailable");
    expect(!r.ok && r.error.message).toContain("msg-broken");
  });

  it("9: a delete whose journal line fails once still answers ok: it took effect, and the line is retried", async () => {
    const { chat, store, chatRoot } = await setup({ seats: [LOCAL_SEAT] });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const m = await store.append(c.value.session, { role: "owner", text: "DELMARK", author: OWNER });
    if (!m.ok) throw m.error;
    // Make the journal refuse exactly one line.
    const failing = await ChatStore.open({
      root: chatRoot,
      validateJournal: (() => {
        let n = 0;
        return (e: unknown) => (n++ === 0 ? err(new NovaUnavailableError("refused once")) : validateJournalEntry(e));
      })(),
    });
    const d = await failing.deleteMessage(c.value.session, m.value.id, OWNER);
    expect(d.ok).toBe(true);
    expect(filesHolding(chatRoot, "DELMARK")).toEqual([]);
    expect(journalLines(chatRoot).filter((j) => j.kind === "message.deleted")).toHaveLength(1);
  });

  it("9: an append whose journal line fails leaves no message behind and answers the error", async () => {
    const chatRoot = join(root, "chat");
    const store = await ChatStore.open({ root: chatRoot, validateJournal: validateJournalEntry });
    const seats = new SeatRegistry({ seats: [LOCAL_SEAT], defaultSeatId: "local-qwen", connected: () => true });
    const chat = new ChatService({ store, seats, providers: () => undefined });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const refusing = await ChatStore.open({ root: chatRoot, validateJournal: () => err(new NovaUnavailableError("refused")) });
    const r = await refusing.append(c.value.session, { role: "owner", text: "APPENDMARK", author: OWNER });
    expect(r.ok).toBe(false);
    expect(filesHolding(chatRoot, "APPENDMARK")).toEqual([]);
  });

  it("10 and 11: the SOUL file is reported by a fixed id, and found local-only through a symlink", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "nova-hub-r2-"));
    let hub: Hub | undefined;
    try {
      const memRoot = join(dataDir, "memory");
      mkdirSync(join(memRoot, "personal", "health"), { recursive: true });
      writeFileSync(join(memRoot, "personal", "health", "SOUL.md"), "SOULMARK be kind");
      const link = join(dataDir, "SOUL-link.md"); // outside the memory root, pointing into a local-only namespace
      symlinkSync(join(memRoot, "personal", "health", "SOUL.md"), link);
      const raw = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;
      const config = parseHubConfig({ ...raw, listen: { host: "127.0.0.1", port: 0 }, dataDir, memory: { device: "beelink", root: memRoot }, chat: { soulFile: link }, seats: { default: "claude-api", list: [{ ...API_SEAT }, { ...LOCAL_SEAT }] } }, process.cwd());
      const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
      hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, providers: () => client });
      const cloud = await hub.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
      if (!cloud.ok) throw cloud.error;
      upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 }, { kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
      await post(hub.chat, cloud.value.session.id, "hello");
      expect(chatBodies().at(-1)).not.toContain("SOULMARK");

      const local = await hub.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "local-qwen" });
      if (!local.ok) throw local.error;
      const ev = await post(hub.chat, local.value.session.id, "hello");
      expect(chatBodies().at(-1)).toContain("SOULMARK");
      const ctx = ev.find((e) => e.type === "context");
      const soul = ctx?.type === "context" ? ctx.report.included.find((i) => i.kind === "soul") : undefined;
      expect(soul?.id).toBe("soul");
      expect(JSON.stringify(ctx)).not.toContain(dataDir);
    } finally {
      await hub?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("15: message text round-trips, CRLF included (the reviewer's probe)", () => {
    for (const text of ["---\nid: evil\nprovenance: {}\n---\nhi", "  leading and trailing  \n\n", "a\r\nb", "a\r\nb\r\n", "x\n---\nsession: other\n"]) {
      const m = {
        id: "msg-1", sessionId: "s-1", role: "owner" as const, text, createdAt: "2026-12-06T00:00:00.000Z",
        provenance: { source: { kind: "conversation", ref: "s-1" }, createdAt: "2026-12-06T00:00:00.000Z", namespace: "personal", author: { kind: "owner", id: "o" } } as never,
      };
      const p = parseMessage(serializeMessage(m), "p");
      expect(p.ok && p.message.text).toBe(text);
    }
  });
});

