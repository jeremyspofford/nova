import { describe, expect, it } from "vitest";
import { createHubClient, HubRequestError, NO_CONFIRMATION } from "../api.ts";
import type { Fetch } from "../api.ts";
import type { ChatStreamEvent } from "../wire.ts";
import { body, hiddenSession, LOCATION_CHANGED, MOVED, NO_SEAT, ownerMessage, session, sse } from "./fixtures.ts";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fake(respond: (url: string, init?: RequestInit) => Response | Promise<Response>): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
  };
}

const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof HubRequestError) return e.problem;
    throw e;
  }
  throw new Error("expected a HubRequestError");
};
const collect = async (it: AsyncIterable<ChatStreamEvent>) => {
  const out: ChatStreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

describe("HubClient requests", () => {
  it("sends the sign-in token as a Bearer header on every request, read fresh each time", async () => {
    const f = fake(() => json(200, { sessions: [] }));
    let token: string | null = "tok-1";
    const client = createHubClient(f.fetch, { token: () => token });
    await client.sessions();
    token = "tok-2";
    await client.sessions();
    token = null;
    await client.sessions();
    const auth = f.calls.map((c) => (c.init?.headers as Record<string, string>)["authorization"]);
    expect(auth).toEqual(["Bearer tok-1", "Bearer tok-2", undefined]);
  });
  it("checkToken asks /health with the candidate token: 401 is signed-out, no answer is offline", async () => {
    const ok = fake(() => json(200, { status: "healthy" }));
    await createHubClient(ok.fetch, { token: () => "old" }).checkToken("new");
    expect(ok.calls[0]).toMatchObject({ url: "/health" });
    expect((ok.calls[0]!.init?.headers as Record<string, string>)["authorization"]).toBe("Bearer new");
    const refused = fake(() => json(401, { error: { code: "permission-denied", message: "Sign-in required.", retryable: false } }));
    expect(await problem(createHubClient(refused.fetch).checkToken("bad"))).toEqual({ kind: "signed-out", message: "Sign-in required." });
    const down = fake(() => Promise.reject(new TypeError("fetch failed")));
    expect(await problem(createHubClient(down.fetch).checkToken("x"))).toEqual({ kind: "offline" });
  });
  it("a message is posted as JSON with the token", async () => {
    const f = fake(() => new Response(body([sse("owner-message", { message: ownerMessage }), sse("reply", { message: ownerMessage })]), { status: 200 }));
    await createHubClient(f.fetch, { token: () => "tok" }).send("s-1", "hi");
    const h = f.calls[0]!.init?.headers as Record<string, string>;
    expect(h).toMatchObject({ "content-type": "application/json", authorization: "Bearer tok", accept: "text/event-stream" });
  });
  it("lists sessions from /api/sessions, with how many the hub could not read", async () => {
    const f = fake(() => json(200, { sessions: [session], unreadable: 0 }));
    expect(await createHubClient(f.fetch).sessions()).toEqual({ sessions: [session], unreadable: 0 });
    expect(f.calls[0]!.url).toBe("/api/sessions");
  });
  it("keeps the unreadable count, and the ids when the hub gives them (the owner)", async () => {
    const f = fake(() => json(200, { sessions: [], unreadable: 2, unreadableIds: ["s-7", "s-8"] }));
    expect(await createHubClient(f.fetch).sessions()).toEqual({ sessions: [], unreadable: 2, unreadableIds: ["s-7", "s-8"] });
    const g = fake(() => json(200, { sessions: [], unreadable: 1 }));
    expect(await createHubClient(g.fetch).sessions()).toEqual({ sessions: [], unreadable: 1 });
  });
  it("a session with a hidden seat is read as the hub sends it: no seat fields", async () => {
    const f = fake(() => json(200, { sessions: [hiddenSession], unreadable: 0 }));
    const [s] = (await createHubClient(f.fetch).sessions()).sessions;
    expect(s).toEqual(hiddenSession);
    expect(s!.seatId).toBeUndefined();
  });
  it("asks the picker with the namespace", async () => {
    const f = fake(() => json(200, { defaultSeat: "claude-sub", seats: [], pick: null }));
    await createHubClient(f.fetch).seats({ namespace: "client/acme" });
    expect(f.calls[0]!.url).toBe("/api/seats?task=chat&namespace=client%2Facme");
  });
  it("creates a session with a JSON body", async () => {
    const f = fake(() => json(201, { session, pick: { seatId: "claude-sub", reason: "r", considered: [] } }));
    await createHubClient(f.fetch).createSession({ namespace: "personal", project: "general" });
    expect(f.calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0]!.init?.body))).toEqual({ namespace: "personal", project: "general" });
    expect((f.calls[0]!.init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });
  it("deletes a message with DELETE on its path", async () => {
    const f = fake(() => json(200, { id: "m-1" }));
    await createHubClient(f.fetch).deleteMessage("s-1", "m-1");
    expect(f.calls[0]).toMatchObject({ url: "/api/sessions/s-1/messages/m-1", init: { method: "DELETE" } });
  });
});

describe("HubClient problems", () => {
  it("a fetch that throws means the hub is offline", async () => {
    const f = fake(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(await problem(createHubClient(f.fetch).sessions())).toEqual({ kind: "offline" });
  });
  it("a gateway error without the hub's error form means offline (the dev proxy answered for it)", async () => {
    for (const status of [500, 502, 503, 504]) {
      const f = fake(() => new Response("Internal Server Error", { status }));
      expect(await problem(createHubClient(f.fetch).sessions())).toEqual({ kind: "offline" });
    }
  });
  it("401 means signed out, with the hub's words", async () => {
    const f = fake(() => json(401, { error: { code: "permission-denied", message: "Sign-in required.", retryable: false } }));
    expect(await problem(createHubClient(f.fetch).sessions())).toEqual({ kind: "signed-out", message: "Sign-in required." });
  });
  it("the hub's own error, even a 503, stays the hub's error", async () => {
    const err = { code: "unavailable", message: "Memory is not ready.", retryable: true };
    const f = fake(() => json(503, { error: err }));
    expect(await problem(createHubClient(f.fetch).sessions())).toEqual({ kind: "error", status: 503, error: err });
  });
});

describe("HubClient.send: the reply stream", () => {
  const stream = (chunks: string[], o: { failAtEnd?: boolean } = {}) => new Response(body(chunks, o), { status: 200, headers: { "content-type": "text/event-stream" } });

  it("posts the text and yields the hub's events: the owner's message is kept, then the no-seat error", async () => {
    const f = fake(() => stream([sse("owner-message", { message: ownerMessage }), sse("error", { error: { code: "unavailable", message: NO_SEAT, retryable: false } })]));
    const events = await collect(await createHubClient(f.fetch).send("s-1", "What changed on the hub today?"));
    expect(f.calls[0]).toMatchObject({ url: "/api/sessions/s-1/messages", init: { method: "POST", body: JSON.stringify({ text: "What changed on the hub today?" }) } });
    expect(events).toEqual([
      { type: "owner-message", message: ownerMessage },
      { type: "error", error: { code: "unavailable", message: NO_SEAT, retryable: false } },
    ]);
  });
  it("a seat move, then the reply: seat-changed carries from, to and the reason", async () => {
    const reply = { ...ownerMessage, id: "m-2", role: "agent" as const, text: "Here." };
    const f = fake(() =>
      stream([
        sse("owner-message", { message: ownerMessage }),
        sse("seat-changed", { from: "claude-sub", to: "local-qwen", reason: MOVED }),
        sse("seat", { seatId: "local-qwen", label: "Qwen (local)", machine: "dell", model: "qwen3-14b" }),
        sse("reply", { message: reply }),
      ]),
    );
    const events = await collect(await createHubClient(f.fetch).send("s-1", "hi"));
    expect(events[1]).toEqual({ type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } });
    expect(events[2]).toMatchObject({ type: "seat", seatHidden: false, label: "Qwen (local)" });
    expect(events.at(-1)).toEqual({ type: "reply", message: reply });
  });
  it("a move between seats this device can't see names neither", async () => {
    const f = fake(() => stream([sse("owner-message", { message: ownerMessage }), sse("seat-changed", { seatHidden: true }), sse("seat", { seatHidden: true }), sse("error", { error: { code: "unavailable", message: NO_SEAT, retryable: false } })]));
    const events = await collect(await createHubClient(f.fetch).send("s-h", "hi"));
    expect(events.slice(1, 3)).toEqual([
      { type: "seat-changed", move: { seatHidden: true } },
      { type: "seat", seatHidden: true },
    ]);
  });
  it("the seat location changed: the stream's error is a conflict, after the message was stored", async () => {
    const f = fake(() => stream([sse("owner-message", { message: ownerMessage }), sse("error", { error: { code: "conflict", message: LOCATION_CHANGED, retryable: false } })]));
    const events = await collect(await createHubClient(f.fetch).send("s-1", "hi"));
    expect(events.at(-1)).toEqual({ type: "error", error: { code: "conflict", message: LOCATION_CHANGED, retryable: false } });
  });
  it("409, 403 and a 503 with a code before anything is stored reject with the hub's error", async () => {
    for (const [status, code] of [[409, "conflict"], [403, "permission-denied"], [503, "unavailable"]] as const) {
      const f = fake(() => json(status, { error: { code, message: "m", retryable: false } }));
      expect(await problem(createHubClient(f.fetch).send("s-1", "hi"))).toEqual({ kind: "error", status, error: { code, message: "m", retryable: false } });
    }
  });
  it("a refused send (before anything is stored) rejects with the hub's error", async () => {
    const f = fake(() => json(404, { error: { code: "not-found", message: "no session s-9", retryable: false } }));
    expect(await problem(createHubClient(f.fetch).send("s-9", "hi"))).toMatchObject({ kind: "error", status: 404 });
  });
  it("a connection cut after the message was stored ends with an error saying the message is saved", async () => {
    const f = fake(() => stream([sse("owner-message", { message: ownerMessage }), sse("text", { text: "Partly" })], { failAtEnd: true }));
    const events = await collect(await createHubClient(f.fetch).send("s-1", "hi"));
    expect(events.map((e) => e.type)).toEqual(["owner-message", "text", "error"]);
    expect(events[2]).toMatchObject({ type: "error", error: { code: "unavailable", message: expect.stringContaining("Your message is saved") } });
  });
  it("a stream that ends without reply or error also ends with that error", async () => {
    const f = fake(() => stream([sse("owner-message", { message: ownerMessage })]));
    const events = await collect(await createHubClient(f.fetch).send("s-1", "hi"));
    expect(events.map((e) => e.type)).toEqual(["owner-message", "error"]);
  });
  it("a connection cut before the message was stored is offline: nothing was saved", async () => {
    const f = fake(() => stream([], { failAtEnd: true }));
    const events = await createHubClient(f.fetch).send("s-1", "hi");
    expect(await problem(collect(events))).toEqual({ kind: "offline" });
  });
  it("an empty 200 (no event at all) is not 'offline': the hub answered without confirming it saved the message (review 2, B1)", async () => {
    const f = fake(() => stream([]));
    const events = await createHubClient(f.fetch).send("s-1", "hi");
    expect(await problem(collect(events))).toEqual(NO_CONFIRMATION);
  });
  it("a 200 without a body is the same: answered, not confirmed", async () => {
    const f = fake(() => new Response(null, { status: 200 }));
    expect(await problem(createHubClient(f.fetch).send("s-1", "hi"))).toMatchObject({ kind: "error", status: 200 });
  });
  it("a connection refused before the request went out is marked not reached; any other network failure is not (review 2, B1)", async () => {
    const refused = fake(() => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })));
    expect(await problem(createHubClient(refused.fetch).send("s-1", "hi"))).toEqual({ kind: "offline", notReached: true });
    const reset = fake(() => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) })));
    expect(await problem(createHubClient(reset.fetch).send("s-1", "hi"))).toEqual({ kind: "offline" });
    const browser = fake(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await problem(createHubClient(browser.fetch).send("s-1", "hi"))).toEqual({ kind: "offline" });
  });
});
