// Stopping a reply: POST /api/sessions/:id/messages/:mid/stop. It names the
// message whose reply it stops, so it can never stop a later one; it ends the
// work at its source; and nothing partial is ever stored.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { ok } from "@nova/contracts/errors/result";
import type { ChatStreamEvent, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { ChatService } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
import { sessionsRoute } from "@nova/core/hub/chat-routes";
import { HttpError, sendError } from "@nova/core/hub/http";
import { SeatRegistry } from "@nova/core/seats/registry";
import type { Seat } from "@nova/core/seats/seat";
import { validateJournalEntry } from "@nova/shared/memory-validator";
import { waitFor } from "../contract/wait.ts";

const SEAT: Seat = { id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway", models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud" };
const DONE: ChatStreamEvent = { type: "done", finishReason: "stop", usage: { model: "front-model", inputTokens: 1, outputTokens: 1 } };

/** One call of the provider, driven by the test. */
interface Call {
  signal: AbortSignal | undefined;
  say: (e: ChatStreamEvent) => void;
}
class Provider implements LlmProviderPort {
  calls: Call[] = [];
  /** Open the stream at all; false: stream() itself never answers. */
  opens = true;
  async models() {
    return ok([]);
  }
  async complete(): Promise<never> {
    throw new Error("not used");
  }
  async health() {
    return { status: "healthy" as const, checkedAt: new Date().toISOString() };
  }
  async stream(req: { signal?: AbortSignal }) {
    const queue: ChatStreamEvent[] = [];
    let wake = () => {};
    this.calls.push({ signal: req.signal, say: (e) => (queue.push(e), wake()) });
    if (!this.opens) await new Promise(() => {});
    // Never ends by itself when it is aborted: the chat must not depend on it.
    return ok(
      (async function* () {
        for (;;) {
          if (queue.length === 0) await new Promise<void>((r) => (wake = r));
          yield queue.shift()!;
        }
      })(),
    );
  }
}

let root: string;
let server: Server | undefined;
let p: Provider;
let store: ChatStore;
let seats: SeatRegistry;
let chat: ChatService;
let sid: string;
let base: string;
let logs: string[];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nova-stop-"));
  p = new Provider();
  logs = [];
  store = await ChatStore.open({ root, validateJournal: validateJournalEntry });
  seats = new SeatRegistry({ seats: [SEAT], defaultSeatId: SEAT.id, connected: () => true });
  chat = new ChatService({ store, seats, providers: () => p });
  const r = await chat.createSession(["personal"], { kind: "owner", id: "jeremy" }, { namespace: "personal", project: "general" });
  if (!r.ok) throw r.error;
  sid = r.value.session.id;
  const who: Record<string, unknown> = { device: { id: "device-1", kind: "device", namespaces: ["personal"] }, user: { id: "katie", kind: "user", namespaces: ["personal"] }, outsider: { id: "device-2", kind: "device", namespaces: ["client"] }, device2: { id: "device-3", kind: "device", namespaces: ["personal"] } };
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const principal = who[String(req.headers["x-as"])] ?? { id: "jeremy", kind: "owner", namespaces: ["personal"] };
    sessionsRoute(req, res, req.url!.split("/").slice(3), req.method!, principal as never, { chat, store, seats, maxBodyBytes: 1 << 20, log: (l) => logs.push(l) }).catch((e: unknown) => (e instanceof HttpError ? sendError(res, e.error, e.status) : res.destroy()));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions/${sid}/messages`;
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server!.close(r));
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** Posts a message; its id once stored, and every event of its stream. */
async function send(text: string, o: { sendId?: string | null; as?: string } = {}) {
  const sendId = o.sendId === null ? undefined : (o.sendId ?? `send-0123456789-${++n}`);
  const calls = p.calls.length;
  const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json", ...(o.as ? { "x-as": o.as } : {}) }, body: JSON.stringify({ text, ...(sendId ? { sendId } : {}) }) });
  const events = res.text().then((t) => [...t.matchAll(/^event: (.*)\ndata: (.*)$/gm)].map((m) => ({ type: m[1]!, ...(JSON.parse(m[2]!) as Record<string, unknown>) }) as Record<string, unknown>));
  await waitFor("the provider to be asked", () => p.calls.length > calls, 5000, 5);
  const m = (await list()).filter((x) => x.role === "owner" && x.text === text).at(-1)!;
  return { id: m.id, sendId: sendId!, events, call: p.calls.at(-1)! };
}
interface Listed { id: string; role: string; text: string; reply?: { state: string; error?: unknown } }
const list = async () => ((await (await fetch(base)).json()) as { messages: Listed[] }).messages;
const stop = async (id: string, as?: string) => {
  const res = await fetch(`${base}/${id}/stop`, { method: "POST", ...(as ? { headers: { "x-as": as } } : {}) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const onDisk = (dir = root): string => readdirSync(dir).map((f) => (statSync(join(dir, f)).isDirectory() ? onDisk(join(dir, f)) : readFileSync(join(dir, f), "utf8"))).join("\n");

for (const sendId of [undefined, null] as const) {
  it(`ends the reply at once and at its source, stores nothing of it, and says so (${sendId === null ? "without" : "with"} a sendId)`, async () => {
    const a = await send("Write a long story", sendId === null ? { sendId } : {});
    a.call.say({ type: "text", text: "Once upon PARTIALMARK" });
    const t = Date.now();
    expect(await stop(a.id)).toEqual({ status: 200, body: { state: "stopped" } });
    expect(Date.now() - t).toBeLessThan(1000);
    expect(a.call.signal?.aborted).toBe(true);
    const events = await a.events;
    expect(events.at(-1)).toMatchObject({ type: "error", stopped: true });
    expect(events.filter((e) => e["type"] === "error" || e["type"] === "reply")).toHaveLength(1);
    expect(await list()).toMatchObject([{ id: a.id, text: "Write a long story", reply: { state: "stopped" } }]);
    expect(onDisk()).not.toContain("PARTIALMARK");
    expect(onDisk()).toContain('"kind":"message.reply-stopped"');
    expect(onDisk()).not.toContain("reply-failed");
    expect(logs.join("\n")).not.toMatch(/PARTIALMARK|long story/);
    // The seat is not held against it: the next message is answered.
    const b = await send("And now?");
    b.call.say({ type: "text", text: "Now this." });
    b.call.say(DONE);
    expect((await b.events).at(-1)).toMatchObject({ type: "reply" });
  });
}

it("before the first word, even when the model has not answered at all", async () => {
  p.opens = false;
  const a = await send("Hello?");
  expect((await stop(a.id)).body).toEqual({ state: "stopped" });
  expect((await a.events).at(-1)).toMatchObject({ type: "error", stopped: true });
});

it("a model that ends tidily when it is stopped does not get its part stored as a reply", async () => {
  const a = await send("Count to ten");
  a.call.say({ type: "text", text: "One, two" });
  a.call.signal!.addEventListener("abort", () => a.call.say(DONE));
  expect((await stop(a.id)).body).toEqual({ state: "stopped" });
  expect((await list()).map((m) => m.role)).toEqual(["owner"]);
});

it("pressed as the reply finishes: the reply is whole, stored, and the answer says finished", async () => {
  const a = await send("Say hi");
  a.call.say({ type: "text", text: "Hi." });
  a.call.say(DONE);
  await a.events;
  expect(await stop(a.id)).toEqual({ status: 200, body: { state: "finished" } });
  expect((await list()).map((m) => m.text)).toEqual(["Say hi", "Hi."]);
});

it("twice, also at the same moment: the same answer", async () => {
  const a = await send("Go on");
  expect((await Promise.all([stop(a.id), stop(a.id)])).map((r) => r.body)).toEqual([{ state: "stopped" }, { state: "stopped" }]);
  expect((await stop(a.id)).body).toEqual({ state: "stopped" });
});

it("stops the reply it names, never a later one", async () => {
  const a = await send("First");
  await stop(a.id);
  await a.events;
  const b = await send("Second");
  expect((await stop(a.id)).body).toEqual({ state: "stopped" });
  expect(b.call.signal?.aborted).toBe(false);
  b.call.say({ type: "text", text: "Two." });
  b.call.say(DONE);
  expect((await b.events).at(-1)).toMatchObject({ type: "reply" });
});

it("a repeat of the same Send after a stop hears that it was stopped, and runs nothing", async () => {
  const a = await send("Once");
  await stop(a.id);
  await a.events;
  const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Once", sendId: a.sendId }) });
  expect(await res.text()).toMatch(/event: error\ndata: .*"stopped":true/);
  expect(p.calls).toHaveLength(1);
});

it("something that breaks as a reply is stopped is a stop, not a seat failure: the seat is not left out", async () => {
  // What the reply reads first (here the soul) fails just after Stop: the stop is the reason, and the seat did nothing wrong.
  let asked = () => {};
  const reading = new Promise<void>((r) => (asked = r));
  let breakIt: (e: Error) => void = () => {};
  chat = new ChatService({ store, seats, providers: () => p, soul: () => (asked(), new Promise((_, fail) => (breakIt = fail))) });
  const res = fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Cut", sendId: "send-0123456789-cut" }) });
  await reading;
  const id = (await list()).find((m) => m.text === "Cut")!.id;
  const stopping = stop(id);
  await new Promise((r) => setTimeout(r, 50));
  breakIt(Object.assign(new Error("disk gone"), { code: "EIO" }));
  expect((await stopping).body).toEqual({ state: "stopped" });
  expect(await (await res).text()).toMatch(/event: error\ndata: .*"stopped":true/);
  expect(seats.availability(SEAT.id)).toEqual({ state: "available" });
  // And the journal says it was stopped, not that it failed.
  expect(onDisk()).toContain('"message.reply-stopped"');
  expect(onDisk()).not.toContain('"message.reply-failed"');
});

it("a reply that fails as Stop is pressed: the journal and the answer say the same", async () => {
  // The failure is being written to the journal when Stop comes: it failed, in both.
  let noted = () => {};
  const noting = new Promise<void>((r) => (noted = r));
  let go = () => {};
  const held = new Promise<void>((r) => (go = r));
  const note = store.note.bind(store);
  store.note = (async (...args: Parameters<typeof note>) => {
    if (args[2] === "message.reply-failed") {
      noted();
      await held;
    }
    return note(...args);
  }) as typeof store.note;
  const a = await send("Fail now");
  a.call.say({ type: "error", error: new NovaUnavailableError("The model broke.") });
  await noting;
  const stopping = stop(a.id);
  await new Promise((r) => setTimeout(r, 50));
  go();
  await stopping;
  const events = await a.events;
  expect(events.at(-1)).toMatchObject({ type: "error" });
  expect(events.at(-1)!["stopped"]).toBeUndefined();
  expect(onDisk()).toContain('"message.reply-failed"');
  expect(onDisk()).not.toContain('"message.reply-stopped"');
});

it("only for whoever may send here", async () => {
  const a = await send("Mine");
  expect((await stop(a.id, "user")).status).toBe(403);
  expect((await stop(a.id, "outsider")).status).toBe(404);
  expect(a.call.signal?.aborted).toBe(false);
  // A paired machine gains none of the owner's powers (spec 13): the owner's reply is not its to stop.
  expect((await stop(a.id, "device")).status).toBe(403);
  expect(a.call.signal?.aborted).toBe(false);
  expect((await stop(a.id)).body).toEqual({ state: "stopped" });
});

it("a paired machine stops a reply to its own message, and nobody else's but the owner's", async () => {
  const d = await send("From the machine", { as: "device" });
  expect((await stop(d.id, "device2")).status).toBe(403);
  expect(d.call.signal?.aborted).toBe(false);
  expect((await stop(d.id, "device")).body).toEqual({ state: "stopped" });
  expect(d.call.signal?.aborted).toBe(true);
  // The owner's message deleted while its reply is written: still not the machine's to stop.
  const o = await send("The owner's, deleted");
  expect((await fetch(`${base}/${o.id}`, { method: "DELETE" })).status).toBe(200);
  expect((await stop(o.id, "device")).status).toBe(403);
  expect(o.call.signal?.aborted).toBe(false);
  await stop(o.id);
  // Its own message deleted while its reply is written: still its own to stop.
  const g = await send("From the machine, deleted", { as: "device" });
  expect((await fetch(`${base}/${g.id}`, { method: "DELETE" })).status).toBe(200);
  expect((await stop(g.id, "device2")).status).toBe(403);
  expect((await stop(g.id, "device")).body).toEqual({ state: "stopped" });
  expect(g.call.signal?.aborted).toBe(true);
  const e = await send("From the machine again", { as: "device" });
  expect((await stop(e.id)).body).toEqual({ state: "stopped" });
});

it("a message of another session, a reply, or one that is not there: not found; one whose reply failed: none", async () => {
  const other = await chat.createSession(["personal"], { kind: "owner", id: "jeremy" }, { namespace: "personal", project: "general" });
  if (!other.ok) throw other.error;
  const a = await send("Here");
  const elsewhere = await fetch(`${base.replace(sid, other.value.session.id)}/${a.id}/stop`, { method: "POST" });
  expect(elsewhere.status).toBe(404);
  expect(a.call.signal?.aborted).toBe(false);
  a.call.say({ type: "text", text: "Yes." });
  a.call.say(DONE);
  await a.events;
  const reply = (await list()).at(-1)!;
  expect((await stop(reply.id)).status).toBe(404);
  const missing = await stop("msg-nope");
  expect(missing.status).toBe(404);
  expect(JSON.stringify(missing.body)).not.toContain("msg-nope");
  const b = await send("Fails");
  b.call.say({ type: "error", error: new (await import("@nova/contracts/errors/errors")).NovaUnavailableError("It broke.") });
  await b.events;
  expect((await stop(b.id)).body).toEqual({ state: "none" });
  expect((await list()).find((m) => m.id === b.id)!.reply).toMatchObject({ state: "none", error: { message: "It broke." } });
});
