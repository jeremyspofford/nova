// One Send is one message (PR #8 review 4, B3). A client makes an id for each
// Send (`sendId`, optional); the hub stores and runs that Send once, however
// many copies of the POST reach it (a browser silently repeats a POST whose
// reused connection was reset before any answer).

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { err, ok } from "@nova/contracts/errors/result";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import type { ChatStreamEvent, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { Actor } from "@nova/contracts/schemas/common";
import { ChatService, type ChatEvent } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:http";
import { sessionsRoute } from "@nova/core/hub/chat-routes";
import { SeatRegistry } from "@nova/core/seats/registry";
import type { Seat } from "@nova/core/seats/seat";
import { validateJournalEntry } from "@nova/shared/memory-validator";
import { waitFor } from "../contract/wait.ts";

const OWNER: Actor = { kind: "owner", id: "jeremy" };
const DEVICE: Actor = { kind: "device", id: "device-1" };
const SCOPE = ["personal"];
const ID = "send-0123456789abcdef";
const TEXT = "Delete the old branch";
const SEAT: Seat = {
  id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway",
  models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud",
};

/** A provider the test steps through: each turn waits for `finish()` (or its abort). */
class SteppedProvider implements LlmProviderPort {
  turns = 0;
  aborted = 0;
  failWith: NovaUnavailableError | undefined;
  #release: () => void = () => {};
  #gate: Promise<void>;
  constructor(open = false) {
    this.#gate = open ? Promise.resolve() : new Promise((r) => (this.#release = r));
  }
  finish() {
    this.#release();
  }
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
    this.turns++;
    const n = this.turns;
    const self = this;
    if (self.failWith) return { ok: false as const, error: self.failWith };
    return ok(
      (async function* (): AsyncGenerator<ChatStreamEvent> {
        yield { type: "text", text: "Done" };
        const stopped = new Promise<"stopped">((r) => req.signal?.addEventListener("abort", () => r("stopped")));
        if (req.signal?.aborted || (await Promise.race([self.#gate, stopped])) === "stopped") {
          self.aborted++;
          yield { type: "error", error: new NovaUnavailableError("The reply was stopped.") };
          return;
        }
        yield { type: "text", text: ` (${n})` };
        yield { type: "done", finishReason: "stop", usage: { model: "front-model", inputTokens: 1, outputTokens: 1 } };
      })(),
    );
  }
}

let root: string;
let servers: Server[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nova-send-id-"));
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
  rmSync(root, { recursive: true, force: true });
});

async function setup(provider: LlmProviderPort = new SteppedProvider(true), repeatGraceMs = 2000) {
  const store = await ChatStore.open({ root, validateJournal: validateJournalEntry });
  const seats = new SeatRegistry({ seats: [SEAT], defaultSeatId: SEAT.id, connected: () => true });
  const chat = new ChatService({ store, seats, providers: () => provider, repeatGraceMs });
  return { store, seats, chat };
}
async function newSession(chat: ChatService) {
  const r = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
  if (!r.ok) throw r.error;
  return r.value.session;
}
async function collect(events: AsyncIterable<ChatEvent>) {
  const out: ChatEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
async function post(chat: ChatService, session: string, o: { text?: string; sendId?: string | undefined; author?: Actor; signal?: AbortSignal } = {}) {
  const r = await chat.post(SCOPE, o.author ?? OWNER, session, o.text ?? TEXT, o.signal, "sendId" in o ? o.sendId : ID);
  if (!r.ok) throw r.error;
  return r.value;
}
const texts = async (store: ChatStore, s: { id: string }) => {
  const session = store.getSession(SCOPE, s.id);
  if (!session.ok) throw session.error;
  const l = await store.listMessages(session.value);
  if (!l.ok) throw l.error;
  return l.value.map((m) => m.text);
};
const idOf = (events: ChatEvent[]) => (events[0]?.type === "owner-message" ? events[0].message.id : undefined);

describe("a repeat of the same Send never stores or runs a second turn", () => {
  it("once finished: the stored message and its stored reply", async () => {
    const p = new SteppedProvider(true);
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const first = await collect(await post(chat, s.id));
    const again = await collect(await post(chat, s.id));
    expect(await texts(store, s)).toEqual([TEXT, "Done (1)"]);
    expect(p.turns).toBe(1);
    expect(again.map((e) => e.type)).toEqual(["owner-message", "reply"]);
    expect(idOf(again)).toBe(idOf(first));
  });

  it("while the first still streams: joins it, from its start, to its end", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const first = collect(await post(chat, s.id));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    const again = collect(await post(chat, s.id));
    p.finish();
    const [a, b] = await Promise.all([first, again]);
    expect(b).toEqual(a);
    expect(b.at(-1)?.type).toBe("reply");
    expect(p.turns).toBe(1);
    expect(await texts(store, s)).toHaveLength(2);
  });

  it("two copies at the same moment: one message, one turn", async () => {
    const p = new SteppedProvider(true);
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const [a, b] = await Promise.all([post(chat, s.id).then(collect), post(chat, s.id).then(collect)]);
    expect(idOf(a)).toBe(idOf(b));
    expect(p.turns).toBe(1);
    expect(await texts(store, s)).toEqual([TEXT, "Done (1)"]);
  });

  it("the first copy's connection died: the repeat still gets the reply (the turn waits a moment for it)", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const gone = new AbortController();
    const first = collect(await post(chat, s.id, { signal: gone.signal }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    gone.abort();
    await first;
    const again = collect(await post(chat, s.id));
    p.finish();
    expect((await again).at(-1)).toMatchObject({ type: "reply" });
    expect(p).toMatchObject({ turns: 1, aborted: 0 });
    expect(await texts(store, s)).toEqual([TEXT, "Done (1)"]);
  });

  it("nobody comes back: the turn is stopped after that moment", async () => {
    const p = new SteppedProvider();
    const { chat } = await setup(p, 30);
    const s = await newSession(chat);
    const gone = new AbortController();
    const first = collect(await post(chat, s.id, { signal: gone.signal }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    gone.abort();
    await first;
    await waitFor("the turn to stop", () => p.aborted === 1, 5000, 5);
    // ...and to finish noting why (a journal line), before afterEach removes the folder.
    await waitFor("the turn to end", () => chat.sendsRunning().size === 0, 5000, 5);
  });

  it("the reply failed: the repeat hears why, and nothing runs again", async () => {
    const p = new SteppedProvider();
    p.failWith = new NovaUnavailableError("This seat is busy with another turn.");
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    await collect(await post(chat, s.id));
    const again = await collect(await post(chat, s.id));
    expect(again.map((e) => e.type)).toEqual(["owner-message", "error"]);
    expect(again[1]).toMatchObject({ error: { message: "This seat is busy with another turn." } });
    expect(p.turns).toBe(1);
    expect(await texts(store, s)).toEqual([TEXT]);
  });

  it("survives a hub restart", async () => {
    const before = await setup();
    const s = await newSession(before.chat);
    await collect(await post(before.chat, s.id));
    const p = new SteppedProvider(true);
    const after = await setup(p);
    const again = await collect(await post(after.chat, s.id));
    expect(again.map((e) => e.type)).toEqual(["owner-message", "reply"]);
    expect(p.turns).toBe(0);
    expect(await texts(after.store, s)).toEqual([TEXT, "Done (1)"]);
  });

  it("a restart before the reply: the message stays once, with an honest error", async () => {
    const before = await setup(new SteppedProvider());
    const s = await newSession(before.chat);
    void (await post(before.chat, s.id));
    const p = new SteppedProvider(true);
    const after = await setup(p);
    const again = await collect(await post(after.chat, s.id));
    expect(again.map((e) => e.type)).toEqual(["owner-message", "error"]);
    expect(p.turns).toBe(0);
    expect(await texts(after.store, s)).toEqual([TEXT]);
  });

  it("text whose line ends change on disk is still the same text", async () => {
    for (const [i, text] of ["a\r\nb\nc", "\n lead and trail \n\n", "---\nid: x\n---\n", "a\r\nb"].entries()) {
      const { chat, store } = await setup();
      const s = await newSession(chat);
      await collect(await post(chat, s.id, { text, sendId: `${ID}-${i}` }));
      const restarted = await setup();
      await collect(await post(restarted.chat, s.id, { text, sendId: `${ID}-${i}` }));
      expect(await texts(store, s)).toHaveLength(2);
    }
  });
});

describe("the id is this principal's, in this session, for this text", () => {
  it("different text with the same id is refused (conflict), running, finished or after a restart; nothing stored", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const first = collect(await post(chat, s.id));
    await expect(post(chat, s.id, { text: "Something else" })).rejects.toMatchObject({ code: "conflict" });
    p.finish();
    await first;
    await expect(post(chat, s.id, { text: "Something else" })).rejects.toMatchObject({ code: "conflict" });
    const restarted = await setup();
    await expect(post(restarted.chat, s.id, { text: "Something else" })).rejects.toMatchObject({ code: "conflict" });
    expect(await texts(store, s)).toEqual([TEXT, "Done (1)"]);
  });

  it("another session: a message of its own", async () => {
    const { chat, store } = await setup();
    const [a, b] = [await newSession(chat), await newSession(chat)];
    const x = await collect(await post(chat, a.id));
    const y = await collect(await post(chat, b.id, { text: "Other words" }));
    expect(idOf(x)).not.toBe(idOf(y));
    expect(await texts(store, b)).toEqual(["Other words", "Done (2)"]);
  });

  it("another principal: a message of its own, and no word of the first one's", async () => {
    const { chat, store } = await setup();
    const s = await newSession(chat);
    const x = await collect(await post(chat, s.id));
    const y = await collect(await post(chat, s.id, { author: DEVICE, text: "From the device" }));
    expect(idOf(x)).not.toBe(idOf(y));
    expect(JSON.stringify(y.filter((e) => e.type === "owner-message" || e.type === "reply"))).not.toContain(TEXT);
    expect(await texts(store, s)).toHaveLength(4);
  });

  it("no id (older clients): as before, each POST is a message", async () => {
    const { chat, store } = await setup();
    const s = await newSession(chat);
    for (let i = 0; i < 2; i++) await collect(await post(chat, s.id, { sendId: undefined }));
    expect(await texts(store, s)).toHaveLength(4);
  });

  it("two messages in flight: each reply says which message it answers", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const a = collect(await post(chat, s.id));
    const b = collect(await post(chat, s.id, { text: "And another", sendId: `${ID}-b` }));
    await waitFor("both turns", () => p.turns === 2, 5000, 5);
    p.finish();
    for (const events of [await a, await b]) {
      const last = events.at(-1);
      expect(last).toMatchObject({ type: "reply", message: { inReplyTo: idOf(events) } });
    }
    const restarted = await setup();
    const again = await collect(await post(restarted.chat, s.id));
    expect(again.at(-1)).toMatchObject({ type: "reply", message: { inReplyTo: idOf(again) } });
    expect(await texts(store, s)).toHaveLength(4);
  });
});

describe("a deleted message stays deleted", () => {
  const deleted = async (o: { restart: boolean; mid?: boolean }) => {
    const p = new SteppedProvider(!o.mid);
    const one = await setup(p);
    const s = await newSession(one.chat);
    const it = await post(one.chat, s.id);
    const run = collect(it);
    if (!o.mid) await run;
    const session = one.store.getSession(SCOPE, s.id);
    if (!session.ok) throw session.error;
    const list = await one.store.listMessages(session.value);
    if (!list.ok) throw list.error;
    const own = list.value.find((m) => m.role === "owner")!;
    const d = await one.store.deleteMessage(session.value, own.id, OWNER);
    expect(d.ok).toBe(true);
    const then = o.restart ? await setup() : one;
    await expect(post(then.chat, s.id)).rejects.toMatchObject({ code: "conflict" });
    p.finish();
    await run;
    expect((await texts(then.store, s)).filter((t) => t === TEXT)).toEqual([]);
  };
  it("a late repeat is refused", () => deleted({ restart: false }));
  it("also after a restart", () => deleted({ restart: true }));
  it("also while its reply still streams", () => deleted({ restart: false, mid: true }));
});

describe("failures around storing", () => {
  it("a failed write leaves nothing claimed: the same Send can be made again", async () => {
    let fail = true;
    const store = await ChatStore.open({ root, validateJournal: (e) => (fail && (e as { kind?: string }).kind === "message.appended" ? err(new NovaUnavailableError("the journal is full")) : validateJournalEntry(e)) });
    const seats = new SeatRegistry({ seats: [SEAT], defaultSeatId: SEAT.id, connected: () => true });
    const chat = new ChatService({ store, seats, providers: () => new SteppedProvider(true) });
    const s = await newSession(chat);
    await expect(post(chat, s.id)).rejects.toBeTruthy();
    fail = false;
    await collect(await post(chat, s.id));
    expect(await texts(store, s)).toHaveLength(2);
  });
});

describe("the id on the wire", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
  }
  /** The session routes alone, for whichever principal the request names. */
  async function serve(provider: LlmProviderPort, o: { keepAliveMs?: number } = {}) {
    const { chat, store, seats } = await setup(provider);
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const device = req.headers["x-as"] === "device";
      void sessionsRoute(req, res, req.url!.split("/").slice(3), req.method!, device ? { id: "device-1", kind: "device", namespaces: SCOPE, via: "test" } as never : { id: "jeremy", kind: "owner", namespaces: SCOPE, via: "test" } as never, { chat, store, seats, maxBodyBytes: 1 << 20, log: () => {}, ...o }).catch(() => res.destroy());
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const s = await newSession(chat);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions/${s.id}/messages`;
    const send = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { url, send, store, s };
  }

  it("POST, reset after storing before any answer is read, POST again: one message, one turn, the reply", async () => {
    const p = new SteppedProvider();
    const { url, send, store, s } = await serve(p);
    const body = JSON.stringify({ text: TEXT, sendId: ID });
    const req = httpRequest(url, { method: "POST", headers: { "content-type": "application/json" } });
    req.on("error", () => {});
    req.end(body);
    await waitFor("the message to be stored", async () => (await texts(store, s)).length === 1, 5000, 5);
    req.destroy();
    const again = send({ text: TEXT, sendId: ID });
    await waitFor("the turn", () => p.turns === 1, 5000, 5);
    const res = await again;
    p.finish();
    const t = await res.text();
    expect(t).toContain("event: reply");
    expect(p).toMatchObject({ turns: 1, aborted: 0 });
    expect(await texts(store, s)).toEqual([TEXT, "Done (1)"]);
  });

  it("an id that is not one is refused, unechoed; nothing stored", async () => {
    const { send, store, s } = await serve(new SteppedProvider(true));
    for (const sendId of ["short", "my PIN is 1234 my PIN is 1234", 7, null, "x".repeat(65), "../../../../etc/passwd"]) {
      const r = await send({ text: TEXT, sendId });
      expect(r.status).toBe(400);
      const t = await r.text();
      expect(t).toContain("/sendId");
      if (typeof sendId === "string") expect(t).not.toContain(sendId);
    }
    expect(await texts(store, s)).toEqual([]);
  });

  it("the list gives the id back to whoever sent it, and to nobody else", async () => {
    const { url, send } = await serve(new SteppedProvider(true));
    await (await send({ text: TEXT, sendId: ID })).text();
    expect(await (await fetch(url)).json()).toMatchObject({ messages: [{ sendId: ID }, {}] });
    expect(await (await fetch(url, { headers: { "x-as": "device" } })).text()).not.toContain(ID);
  });

  it("the id is in the message's own file only: not in the journal, not in a file name; deleting the message removes it", async () => {
    const { url, send, store, s } = await serve(new SteppedProvider(true));
    await (await send({ text: TEXT, sendId: ID })).text();
    const holding = () => files(root).filter((f) => f.includes(ID) || readFileSync(f, "utf8").includes(ID));
    expect(holding()).toHaveLength(1);
    const id = /([^/]+)\.md$/.exec(holding()[0]!)![1];
    expect((await fetch(`${url}/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(holding()).toEqual([]);
    expect(files(root).filter((f) => readFileSync(f, "utf8").includes(TEXT))).toEqual([]);
    expect((await send({ text: TEXT, sendId: ID })).status).toBe(409);
    // A message file removed by hand is gone as well.
    await (await send({ text: "By hand", sendId: `${ID}-h` })).text();
    unlinkSync(files(root).find((f) => f.endsWith(".md") && readFileSync(f, "utf8").includes("sendId"))!);
    expect((await send({ text: "By hand", sendId: `${ID}-h` })).status).toBe(409);
    expect((await texts(store, s)).filter((t) => t === TEXT || t === "By hand")).toEqual([]);
  });

  it("#32: a reply the owner deleted: its message says deleted, not none; after a restart too; gone with the message itself", async () => {
    const { send, url, s } = await serve(new SteppedProvider(true));
    await (await send({ text: TEXT, sendId: ID })).text();
    const list = async (u = url) => ((await (await fetch(u)).json()) as { messages: { id: string; role: string; reply?: unknown }[] }).messages;
    const [mine, reply] = await list();
    const before = files(root).length;
    expect((await fetch(`${url}/${reply!.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await list()).map((m) => m.reply)).toEqual([{ state: "deleted" }]);
    // By id only: nothing of what either message said.
    expect(files(root).filter((f) => f.includes(".replies-deleted")).map((f) => [f.endsWith(mine!.id), readFileSync(f, "utf8")])).toEqual([[true, ""]]);
    expect(files(root)).toHaveLength(before);

    const again = await setup();
    const session = again.store.getSession(SCOPE, s.id);
    if (!session.ok) throw session.error;
    const l = await again.store.listMessages(session.value);
    if (!l.ok) throw l.error;
    expect([...again.chat.replyStates(l.value, new Set(), OWNER, await again.store.repliesDeleted(session.value)).values()]).toEqual([{ state: "deleted" }]);

    expect((await fetch(`${url}/${mine!.id}`, { method: "DELETE" })).status).toBe(200);
    expect(files(root).filter((f) => f.includes(".replies-deleted"))).toEqual([]);
  });

  it("N3: a quiet reply stream carries keep-alives, so a client can tell slow from dead", async () => {
    const p = new SteppedProvider();
    const { send } = await serve(p, { keepAliveMs: 10 });
    const res = await send({ text: TEXT, sendId: ID });
    const reader = res.body!.getReader();
    let seen = "";
    setTimeout(() => p.finish(), 300);
    for (let r = await reader.read(); !r.done; r = await reader.read()) seen += new TextDecoder().decode(r.value);
    expect(seen).toMatch(/(: keep-alive\n\n){2}/);
    expect(seen).toContain("event: reply");
    await reader.cancel();
  });
});

// ---- PR #8 review 5 ----

const OTHER_ID = "send-fedcba9876543210";
/** A seat that takes one turn at a time, as a driven one does. */
class OneAtATime extends SteppedProvider {
  busy = 0;
  override async stream(req: { signal?: AbortSignal }) {
    if (this.busy > 0) return { ok: false as const, error: new NovaUnavailableError("This seat is busy with another turn.") };
    this.busy++;
    const r = await super.stream(req);
    if (!r.ok) return r;
    const self = this;
    return ok(
      (async function* () {
        try {
          yield* r.value;
        } finally {
          self.busy--;
        }
      })(),
    );
  }
}

describe("a new Send in a session ends that session's own abandoned reply (N4)", () => {
  async function abandoned(p: SteppedProvider) {
    const { chat, store } = await setup(p, 60_000);
    const s = await newSession(chat);
    const gone = new AbortController();
    const first = collect(await post(chat, s.id, { signal: gone.signal }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    return { chat, store, s, gone, first };
  }
  it("the owner reloaded and sent again: answered, not 'busy'", async () => {
    const p = new OneAtATime();
    const { chat, store, s, gone, first } = await abandoned(p);
    gone.abort();
    await first;
    const second = collect(await post(chat, s.id, { text: "again", sendId: OTHER_ID }));
    await waitFor("the second turn", () => p.turns === 2, 5000, 5);
    p.finish();
    expect((await second).at(-1)).toMatchObject({ type: "reply" });
    expect(p.aborted).toBe(1);
    expect(await texts(store, s)).toEqual([TEXT, "again", "Done (2)"]);
    // A late repeat of the first hears what happened to it.
    expect((await collect(await post(chat, s.id))).at(-1)).toMatchObject({ type: "error", error: { message: expect.stringContaining("newer message") } });
  });
  it("a reply somebody still listens to is left alone", async () => {
    const p = new OneAtATime();
    const { chat, s, first } = await abandoned(p);
    expect((await collect(await post(chat, s.id, { text: "again", sendId: OTHER_ID }))).at(-1)).toMatchObject({ type: "error", error: { message: "This seat is busy with another turn." } });
    p.finish();
    expect((await first).at(-1)).toMatchObject({ type: "reply" });
  });
  it("so is one that has just started, one in another session, and another principal's", async () => {
    const p = new OneAtATime();
    const { chat, s, gone, first } = await abandoned(p);
    gone.abort();
    await first;
    const other = await newSession(chat);
    await collect(await post(chat, other.id, { text: "elsewhere", sendId: OTHER_ID }));
    await collect(await post(chat, s.id, { text: "a device", author: DEVICE, sendId: OTHER_ID }));
    expect(p.aborted).toBe(0);
    const both = await setup(new SteppedProvider(true));
    const t = await newSession(both.chat);
    const [a, b] = await Promise.all([post(both.chat, t.id).then(collect), post(both.chat, t.id, { text: "two", sendId: OTHER_ID }).then(collect)]);
    expect([a.at(-1)?.type, b.at(-1)?.type]).toEqual(["reply", "reply"]);
  });
  it("a message that is refused ends nothing", async () => {
    const p = new OneAtATime();
    const { chat, s, gone, first } = await abandoned(p);
    gone.abort();
    await first;
    expect((await chat.post(SCOPE, OWNER, s.id, "   ", undefined, OTHER_ID)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(p.aborted).toBe(0);
  });
});

describe("the list says what became of each message's reply (B1, B4)", () => {
  const states = async (chat: ChatService, store: ChatStore, id: string, reader: Actor = OWNER) => {
    const session = store.getSession(SCOPE, id);
    if (!session.ok) throw session.error;
    const running = chat.sendsRunning();
    const l = await store.listMessages(session.value);
    if (!l.ok) throw l.error;
    return [...chat.replyStates(l.value, running, reader).values()];
  };
  it("running, then nothing to say once it is stored", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const first = collect(await post(chat, s.id));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    expect(await states(chat, store, s.id)).toEqual([{ state: "running" }]);
    p.finish();
    await first;
    expect(await states(chat, store, s.id)).toEqual([]);
  });
  it("running for a message posted without an id, too", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    const first = collect(await post(chat, s.id, { sendId: undefined }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    expect(await states(chat, store, s.id)).toEqual([{ state: "running" }]);
    p.finish();
    await first;
    expect(await states(chat, store, s.id)).toEqual([]);
    p.failWith = new NovaUnavailableError("no");
    await collect(await post(chat, s.id, { sendId: undefined }));
    expect(await states(chat, store, s.id)).toEqual([{ state: "none" }]);
  });
  it("running with nobody listening says so to its sender: a new message would end it (#32)", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p, 60_000);
    const s = await newSession(chat);
    const gone = new AbortController();
    const first = collect(await post(chat, s.id, { signal: gone.signal }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    expect(await states(chat, store, s.id)).toEqual([{ state: "running" }]);
    gone.abort();
    await first;
    expect(await states(chat, store, s.id)).toEqual([{ state: "running", unheard: true }]);
    expect(await states(chat, store, s.id, DEVICE)).toEqual([{ state: "running" }]);
    p.finish();
    await waitFor("the turn to end", () => chat.sendsRunning().size === 0, 5000, 5);
  });
  it("stopped because nobody listened: none, and why", async () => {
    const p = new SteppedProvider();
    const { chat, store } = await setup(p, 20);
    const s = await newSession(chat);
    const gone = new AbortController();
    const first = collect(await post(chat, s.id, { signal: gone.signal }));
    await waitFor("the turn to start", () => p.turns === 1, 5000, 5);
    gone.abort();
    await first;
    await waitFor("the turn to stop", () => chat.sendsRunning().size === 0, 5000, 5);
    expect(await states(chat, store, s.id)).toMatchObject([{ state: "none", error: { message: expect.stringContaining("connection") } }]);
  });
  it("after a restart: none, without a reason; a reason only for who sent it, or the owner", async () => {
    const p = new SteppedProvider();
    p.failWith = new NovaUnavailableError("This seat is busy with another turn.");
    const { chat, store } = await setup(p);
    const s = await newSession(chat);
    await collect(await post(chat, s.id));
    expect(await states(chat, store, s.id)).toMatchObject([{ state: "none", error: { message: "This seat is busy with another turn." } }]);
    expect(await states(chat, store, s.id, DEVICE)).toEqual([{ state: "none" }]);
    const after = await setup();
    expect(await states(after.chat, after.store, s.id)).toEqual([{ state: "none" }]);
  });
});

describe("one Start, one session", () => {
  it("a repeat with the same startId gets the session it started; another id, another session", async () => {
    const { chat, store } = await setup();
    const input = { namespace: "personal", project: "general", startId: ID };
    const [a, b] = await Promise.all([chat.createSession(SCOPE, OWNER, input), chat.createSession(SCOPE, OWNER, input)]);
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(b.value.session.id).toBe(a.value.session.id);
    expect(store.listSessions(SCOPE)).toHaveLength(1);
    expect((await chat.createSession(SCOPE, OWNER, { ...input, project: "nova" })).ok).toBe(false);
    await chat.createSession(SCOPE, OWNER, { ...input, startId: OTHER_ID });
    await chat.createSession(SCOPE, DEVICE, input);
    expect(store.listSessions(SCOPE)).toHaveLength(3);
  });
});
