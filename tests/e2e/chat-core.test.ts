// The chat core end to end, outside the hub: a session fixed to a seat, the
// owner's message, a reply streamed through the LLM provider contract
// suite's scripted upstream (via the test-only reference client), the reply
// stored as its own file, and content-free journal lines. Also: real
// deletion, the honest "no seat connected" error, the local-only rule at
// post time, and a rate limit marking the seat usage-limited.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ok } from "@nova/contracts/errors/result";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { ChatService, type ChatEvent } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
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
const SCOPE = ["personal"];

const API_SEAT: Seat = {
  id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway",
  models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud",
};
const LOCAL_SEAT: Seat = {
  id: "local-qwen", label: "Qwen (local)", kind: "local", agent: "ollama", machine: "dell", account: "local",
  models: ["local-qwen"], capabilities: ["chat"], costClass: "cheap", location: "local",
};

let root: string;
let upstream: ScriptedUpstream;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nova-chat-"));
  upstream = await ScriptedUpstream.start();
});
afterEach(async () => {
  await upstream.close();
  rmSync(root, { recursive: true, force: true });
});

async function setup(options: { providers?: (s: Seat) => LlmProviderPort | undefined; memory?: boolean; soul?: string } = {}) {
  const chatRoot = join(root, "chat");
  const store = await ChatStore.open({ root: chatRoot, validateJournal: validateJournalEntry });
  const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
  const providers = options.providers ?? (() => client);
  const seats = new SeatRegistry({ seats: [API_SEAT, LOCAL_SEAT], defaultSeatId: "claude-api", namespaces: { "personal/health": { localOnly: true } }, connected: (s) => providers(s) !== undefined });
  // The real validating bus (via the memory suite's recorder): memory events are checked against their schemas.
  const bus = new RecordingBus();
  const memory = options.memory
    ? await FileMemoryStore.open({ root: join(root, "memory"), indexes: { grep: new GrepIndex() }, bus, validate: memoryValidators, journal: { device: "beelink", agent: "hub", project: "memory", sessionId: "t" } })
    : undefined;
  const soulPath = join(root, "SOUL.md");
  if (options.soul !== undefined) writeFileSync(soulPath, options.soul);
  const chat = new ChatService({
    store,
    seats,
    providers,
    ...(memory ? { memory } : {}),
    ...(options.soul !== undefined ? { soul: async () => ({ path: soulPath, text: readFileSync(soulPath, "utf8") }) } : {}),
  });
  return { store, seats, chat, memory, chatRoot, bus };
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

/** Every file under dir whose bytes contain needle. */
function grep(dir: string, needle: string): string[] {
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

describe("chat core", () => {
  it("streams a reply through the provider port, stores it as its own file, and journals both messages without text", async () => {
    const { chat, store, chatRoot } = await setup();
    const created = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { session, pick } = created.value;
    expect(session).toMatchObject({ seatId: "claude-api", machine: "beelink", agent: "litellm", account: "nova-gateway", namespace: "personal", project: "general" });
    expect(pick.reason).toBe("Claude API on beelink: it is your Default Seat and it is free to take this.");

    upstream.script({ kind: "reply", chunks: ["The Beelink ", "is the ", "always-on hub."], inputTokens: 40, outputTokens: 9, costUsd: 0.004 });
    const events = await post(chat, session.id, "Which machine is the always-on hub?");
    expect(events.map((e) => e.type)).toEqual(["owner-message", "seat", "context", "text", "text", "text", "reply"]);
    const reply = events.at(-1);
    if (reply?.type !== "reply") throw new Error("no reply");
    expect(reply.message).toMatchObject({ role: "agent", text: "The Beelink is the always-on hub.", seatId: "claude-api", usage: { model: "front-model", inputTokens: 40, outputTokens: 9 } });
    expect(reply.message.usage?.costCents).toBeCloseTo(0.4, 5);
    expect(reply.message.provenance).toMatchObject({ source: { kind: "conversation", ref: session.id }, author: { kind: "agent", id: "claude-api" }, agentId: "claude-api", deviceId: "beelink", namespace: "personal" });

    // What reached the model: the owner's message, attributed to the seat and session.
    const sent = upstream.requests.at(-1)!.body;
    expect(sent["messages"]).toEqual([{ role: "user", content: "Which machine is the always-on hub?" }]);
    expect(sent["metadata"]).toEqual({ seatId: "claude-api", sessionId: session.id, namespace: "personal", project: "general", pace: "interactive" });

    // Both messages are files; the reply file holds the text and its usage.
    const listed = await store.listMessages(session);
    expect(listed.ok && listed.value.map((m) => [m.role, m.text])).toEqual([
      ["owner", "Which machine is the always-on hub?"],
      ["agent", "The Beelink is the always-on hub."],
    ]);
    const file = readFileSync(join(chatRoot, reply.message.path), "utf8");
    expect(file).toContain("role: agent");
    expect(file).toContain("The Beelink is the always-on hub.");

    // Journal: shard is the session's machine / seat agent / project; lines carry ids and paths, never text.
    const lines = journalLines(chatRoot);
    expect(lines.map((l) => [l.kind, l.role])).toEqual([["session.created", "owner"], ["message.appended", "owner"], ["message.appended", "agent"]]);
    expect(lines.every((l) => l.shard.device === "beelink" && l.shard.agent === "litellm" && l.shard.project === "general" && l.sessionId === session.id)).toBe(true);
    expect(lines[2]?.ref).toEqual({ kind: "message", id: reply.message.id, path: reply.message.path });
    const journalText = JSON.stringify(lines);
    expect(journalText).not.toContain("Beelink");
    expect(journalText).not.toContain("always-on");

    // A second turn carries the first as the recent window.
    upstream.script({ kind: "reply", chunks: ["Yes."], inputTokens: 60, outputTokens: 1 });
    await post(chat, session.id, "Is it on now?");
    expect(upstream.requests.at(-1)!.body["messages"]).toEqual([
      { role: "user", content: "Which machine is the always-on hub?" },
      { role: "assistant", content: "The Beelink is the always-on hub." },
      { role: "user", content: "Is it on now?" },
    ]);
  });

  it("puts SOUL and relevant memory into the context and reports what it included", async () => {
    const { chat, memory, bus } = await setup({ memory: true, soul: "You are Nova. Be brief." });
    await memory!.write({ namespaces: ["personal"] }, { namespace: "personal", title: "Dell tailnet", body: "The Dell XPS 8960 is tailnet node 8950.", provenance: provenance("personal") });
    await memory!.write({ namespaces: ["client"] }, { namespace: "client", body: "Acme's Dell is node 1234.", provenance: provenance("client") });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["8950."], inputTokens: 80, outputTokens: 2 });
    const events = await post(chat, c.value.session.id, "Which tailnet node is the Dell?");
    const ctx = events.find((e) => e.type === "context");
    if (ctx?.type !== "context") throw new Error("no context event");
    expect(ctx.report.included.map((i) => i.kind)).toEqual(["message", "soul", "slice"]);
    const system = (upstream.requests.at(-1)!.body["messages"] as { role: string; content: string }[])[0]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("You are Nova. Be brief.");
    expect(system.content).toContain("The Dell XPS 8960 is tailnet node 8950.");
    // Retrieval is scoped to the session's namespace: the client namespace never leaks in.
    expect(system.content).not.toContain("Acme");
    // Events carry ids only: no memory body or title, no chat message, and none was refused.
    expect(bus.rejected).toEqual([]);
    expect(bus.events.map((e) => e.type)).toEqual(["memory.written", "memory.written"]);
    // (Matched on the bodies' phrases: a random event id can contain "1234" or "8950" by chance.)
    expect(JSON.stringify(bus.events)).not.toMatch(/Dell|tailnet|node 8950|Acme|node 1234/);
  });

  it("deleting a message removes its text from the whole data root, journal included", async () => {
    const { chat, store, chatRoot, bus } = await setup({ memory: true });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const secret = "my bank PIN is 4417-unique-text";
    upstream.script({ kind: "reply", chunks: ["Noted."], inputTokens: 10, outputTokens: 1 });
    const events = await post(chat, c.value.session.id, secret);
    const owner = events[0];
    if (owner?.type !== "owner-message") throw new Error("no owner message");
    expect(grep(root, "4417-unique-text")).toEqual([join(chatRoot, owner.message.path)]);

    const del = await store.deleteMessage(c.value.session, owner.message.id, OWNER);
    expect(del).toEqual(ok({ id: owner.message.id, deleted: true }));
    expect(grep(root, "4417-unique-text")).toEqual([]);
    expect(grep(root, "bank PIN")).toEqual([]);
    const lines = journalLines(chatRoot);
    expect(lines.at(-1)).toMatchObject({ kind: "message.deleted", role: "owner", ref: { kind: "message", id: owner.message.id }, actor: OWNER });
    const after = await store.listMessages(c.value.session);
    expect(after.ok && after.value.map((m) => m.text)).toEqual(["Noted."]);
    expect((await store.deleteMessage(c.value.session, owner.message.id, OWNER)).ok).toBe(false);
    // Nothing the turn published (through the real validating bus) held the text.
    expect(bus.rejected).toEqual([]);
    expect(JSON.stringify(bus.events)).not.toMatch(/4417|bank PIN|Noted/);
  });

  it("with no provider connected, stores the owner's message and answers with an honest error, never a reply", async () => {
    // Connected when the session is made; every connection gone by the time the message is posted.
    let up = true;
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
    const { chat, store } = await setup({ providers: () => (up ? client : undefined) });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    up = false;
    const events = await post(chat, c.value.session.id, "Hello?");
    expect(events.map((e) => e.type)).toEqual(["owner-message", "error"]);
    const e = events[1];
    if (e?.type !== "error") throw new Error("no error");
    expect(e.error.code).toBe("unavailable");
    expect(e.error.message).toBe("No model seat is connected yet. This session's seat is Claude API, an API seat on beelink, and this hub has no connection to it, so nothing answered. Your message is saved.");
    const list = await store.listMessages(c.value.session);
    expect(list.ok && list.value.map((m) => m.role)).toEqual(["owner"]);
    expect(upstream.requests).toEqual([]);
  });

  it("a local-only namespace never reaches a cloud seat: session creation refuses the override and picks the local seat", async () => {
    const { chat } = await setup();
    const c = await chat.createSession(["personal"], OWNER, { namespace: "personal/health", project: "general", seat: "claude-api" });
    if (!c.ok) throw c.error;
    expect(c.value.session.seatId).toBe("local-qwen");
    expect(c.value.pick.override).toMatchObject({ honoured: false });
    expect(c.value.pick.reason).toContain("a local-only namespace never goes to a cloud seat");
  });

  it("a session on a cloud seat whose namespace later became local-only sends nothing", async () => {
    const { chat, store } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal/health", project: "general" });
    if (!c.ok) throw c.error;
    // Forge a session made before the policy: same store, cloud seat.
    const old = await store.createSession({ ...c.value.session, seatId: "claude-api", agent: "litellm", machine: "beelink", seatLocation: "cloud", localOnly: false });
    if (!old.ok) throw old.error;
    const events = await post(chat, old.value.id, "My blood test results are in.");
    const e = events.at(-1);
    expect(e?.type === "error" && e.error.code).toBe("permission-denied");
    expect(e?.type === "error" && e.error.message).toContain("never goes to a cloud seat, so nothing was sent");
    expect(upstream.requests).toEqual([]);
  });

  it("a rate limit marks the seat usage-limited, moves the session to a seat that can take it (spec 13 #10), and the reply continues", async () => {
    const { chat, seats } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "rate-limited", retryAfterSeconds: 600 }, { kind: "reply", chunks: ["Here."], inputTokens: 1, outputTokens: 1 });
    const events = await post(chat, c.value.session.id, "Hello?");
    const moved = events.find((e) => e.type === "seat-changed");
    if (moved?.type !== "seat-changed") throw new Error("expected a seat-changed event");
    expect([moved.from, moved.to]).toEqual(["claude-api", "local-qwen"]);
    expect(moved.reason).toMatch(/^Moved from Claude API to Qwen \(local\): Claude API hit its usage limit and is free again at .* UTC\. /);
    const e = events.at(-1);
    expect(e?.type === "reply" && [e.message.text, e.message.seatId]).toEqual(["Here.", "local-qwen"]);
    expect(seats.availability("claude-api").state).toBe("usage-limited");
    expect(seats.pick({ task: { kind: "chat" }, namespace: "personal" }).chosen?.id).toBe("local-qwen");
  });

  it("a reply that breaks part-way is not stored, and the journal notes the failure without text", async () => {
    const { chat, store, chatRoot } = await setup();
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "break-mid-stream", chunks: ["Half an ans"] });
    const events = await post(chat, c.value.session.id, "Tell me something.");
    expect(events.map((e) => e.type)).toEqual(["owner-message", "seat", "context", "text", "error"]);
    const list = await store.listMessages(c.value.session);
    expect(list.ok && list.value.map((m) => m.role)).toEqual(["owner"]);
    expect(journalLines(chatRoot).at(-1)).toMatchObject({ kind: "message.reply-failed", role: "system" });
    expect(grep(root, "Half an ans")).toEqual([]);
  });

  it("sessions are scoped: another namespace's session does not exist for the caller", async () => {
    const { chat, store } = await setup();
    const c = await chat.createSession(["personal", "client"], OWNER, { namespace: "client", project: "acme" });
    if (!c.ok) throw c.error;
    expect(store.getSession(["personal"], c.value.session.id).ok).toBe(false);
    expect(store.listSessions(["personal"])).toEqual([]);
    const r = await chat.post(["personal"], OWNER, c.value.session.id, "hi");
    expect(!r.ok && r.error.code).toBe("not-found");
    const denied = await chat.createSession(["personal"], OWNER, { namespace: "client", project: "acme" });
    expect(!denied.ok && denied.error.code).toBe("permission-denied");
  });

  it("sessions survive a restart", async () => {
    let up = true;
    const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
    const { chat } = await setup({ providers: () => (up ? client : undefined) });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    up = false;
    await post(chat, c.value.session.id, "Remember me.");
    const reopened = await ChatStore.open({ root: join(root, "chat"), validateJournal: validateJournalEntry });
    const s = reopened.getSession(SCOPE, c.value.session.id);
    expect(s.ok && s.value.seatId).toBe("claude-api");
    const m = s.ok ? await reopened.listMessages(s.value) : undefined;
    expect(m?.ok && m.value.map((x) => x.text)).toEqual(["Remember me."]);
  });
});
