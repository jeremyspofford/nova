// @vitest-environment happy-dom
// PR #8 review 5: whatever the console believes about the hub (a reply is
// open, a delete failed, no seat is ready) ends when the hub says otherwise,
// on its own. The whole App on a fake hub, through the real HubClient. Every
// "later" here is the console's own refresh (the browser's online event).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, parseRoute } from "../App.tsx";
import { createHubClient } from "../api.ts";
import type { ChatMessage, Pick, Seat, Session, WireError } from "../wire.ts";
import { encoder, ownerMessage, seats, session, sse } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Wire {
  #c!: ReadableStreamDefaultController<Uint8Array>;
  readonly response: Response;
  constructor() {
    this.response = new Response(new ReadableStream<Uint8Array>({ start: (c) => void (this.#c = c) }), { status: 200 });
  }
  say(event: string, data: unknown) {
    this.#c.enqueue(encoder.encode(sse(event, data)));
  }
  end() {
    this.#c.close();
  }
  cut() {
    this.#c.error(new TypeError("network error"));
  }
}

interface Posted {
  text: string;
  sendId: string;
}
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
const reset = () => Promise.reject(new TypeError("network error"));
const hubError = (status: number, code: string, message: string) => json(status, { error: { code, message, retryable: false } });
const READY: Pick = { seatId: "claude-sub", reason: "Claude (subscription) on beelink: it is free to take this.", considered: [{ seatId: "claude-sub", verdict: "chosen", reason: "x" }] };
const OFFLINE: Pick = { seatId: null, reason: "Claude (subscription): it is not connected: its machine beelink is offline.", considered: [{ seatId: "claude-sub", verdict: "skipped", reason: "Skipped: its machine beelink is offline." }] };

let messages: ChatMessage[];
let sessions: Session[];
let pick: Pick;
let connected: boolean;
/** What the hub says of every seat now, over the fixture. */
let seatNow: Partial<Seat>;
let posts: Posted[];
let calls: string[];
let starts: string[];
/** The fault: an answer instead of the hub's, or undefined to let it through. */
let fault: (url: string, method: string) => Response | Promise<Response> | undefined;
/** Runs after the hub acted; may replace its answer (a connection reset on the way back). */
let after: (url: string, method: string) => Response | Promise<Response> | undefined;
let onPost: (p: Posted) => Response;
let health: () => Response;
let seq = 0;

function store(role: "owner" | "agent", text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  seq++;
  const m: ChatMessage = { id: `r5-${seq}`, sessionId: session.id, role, text, createdAt: new Date(Date.UTC(2026, 11, 6, 6, 0, seq)).toISOString(), ...extra };
  messages.push(m);
  return m;
}
/** The hub's word about a message's reply, as its list gives it. */
const says = (id: string, reply: ChatMessage["reply"]) => {
  messages = messages.map((m) => (m.id === id ? { ...m, ...(reply ? { reply } : {}) } : m));
};

function act0(url: string, method: string, init?: RequestInit): Response {
  if (url === "/health") return health();
  if (url === "/api/sessions" && method === "POST") {
    const b = JSON.parse(String(init!.body)) as { namespace: string; project: string };
    const s: Session = { ...session, id: `s-new-${++seq}`, createdAt: new Date().toISOString(), namespace: b.namespace, project: b.project };
    sessions = [s, ...sessions];
    return json(201, { session: s, pick: READY });
  }
  if (url === "/api/sessions") return json(200, { sessions, unreadable: 0 });
  const listed = seats.map((s) => ({ ...s, connected, ...seatNow }));
  if (url.startsWith("/api/seats?") && url.includes("seat=")) {
    const seat = /seat=([^&]+)/.exec(url)![1]!;
    return json(200, { seats: listed, defaultSeat: null, pick: connected ? { ...READY, seatId: seat, override: { seatId: seat, honoured: true, reason: "you chose it" } } : { ...OFFLINE, override: { seatId: seat, honoured: false, reason: "its machine is offline" } } });
  }
  if (url.startsWith("/api/seats")) return json(200, { seats: listed, defaultSeat: null, pick: url.includes("namespace=") ? pick : null });
  if (url.endsWith("/messages") && method === "POST") {
    const p = JSON.parse(String(init!.body)) as Posted;
    posts.push(p);
    return onPost(p);
  }
  if (url.endsWith("/messages")) return json(200, { messages: url.includes(`/${session.id}/`) ? messages : [] });
  if (method === "DELETE") {
    const id = url.split("/").at(-1)!;
    if (!messages.some((m) => m.id === id)) return hubError(404, "not-found", `no message with id "${id}" in this session`);
    messages = messages.filter((m) => m.id !== id);
    return json(200, { id, deleted: true });
  }
  return hubError(404, "not-found", "no");
}
async function hub(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  calls.push(`${method} ${url}`);
  if (url === "/api/sessions" && method === "POST") starts.push(String(init!.body));
  const f = fault(url, method);
  if (f) return f;
  const r = act0(url, method, init);
  return after(url, method) ?? r;
}

let host: HTMLDivElement;
let root: Root;
let token: string | null;
beforeEach(() => {
  sessionStorage.clear();
  messages = [{ ...ownerMessage, sessionId: session.id }];
  sessions = [session];
  pick = READY;
  connected = true;
  seatNow = {};
  posts = [];
  calls = [];
  starts = [];
  fault = () => undefined;
  after = () => undefined;
  onPost = () => json(500, {});
  health = () => json(200, { status: "healthy", version: "test" });
  token = "tok";
  location.hash = `#session/${session.id}`;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const ticks = async (n = 8) => {
  for (let i = 0; i < n; i++) await tick();
};
const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
async function open() {
  const tokens = { get: () => token, set: (t: string) => void (token = t), clear: () => void (token = null) };
  const client = createHubClient(hub, { token: () => token });
  act(() => root.render(createElement(App, { client, tokens })));
  await ticks();
}
const field = () => host.querySelector<HTMLTextAreaElement>("textarea[name=message]")!;
async function type(text: string) {
  act(() => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send(text: string) {
  await type(text);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await ticks();
}
async function go(hash: string) {
  act(() => {
    location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
  await ticks();
}
/** The console's own refresh. */
const refresh = async () => {
  act(() => void window.dispatchEvent(new Event("online")));
  await ticks();
};
const page = () => host.querySelector("main")?.textContent ?? host.textContent ?? "";
const shown = () => [...host.querySelectorAll(".nova-message .nova-message-body")].map((b) => b.textContent);
const notices = () => [...host.querySelectorAll(".nova-notice")].map((n) => n.textContent).join(" | ");
const orb = () => host.querySelector(".nova-header .nova-orb")?.getAttribute("data-state");
const button = (label: RegExp) => [...host.querySelectorAll("button")].find((b) => label.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))!;
const input = (name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
async function fill(name: string, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(name), value);
    input(name).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await ticks(2);
}

async function streaming(text: string) {
  const wire = new Wire();
  let msg!: ChatMessage;
  onPost = (p) => {
    msg = store("owner", p.text, { sendId: p.sendId });
    wire.say("owner-message", { message: msg });
    return wire.response;
  };
  await send(text);
  return { wire, msg };
}
async function answered(text: string, reply: string) {
  const { wire, msg } = await streaming(text);
  wire.say("reply", { message: store("agent", reply, { inReplyTo: msg.id }) });
  wire.end();
  await ticks();
}
async function cutMidReply() {
  const { wire, msg } = await streaming("a long one");
  wire.say("text", { text: "Once upon" });
  await ticks();
  says(msg.id, { state: "running" });
  wire.cut();
  await ticks();
  return msg;
}

describe("B1: a reply cut and never stored", () => {
  it("its partial text and its note stay with its own message; newer messages are not under its failure", async () => {
    await open();
    const msg = await cutMidReply();
    says(msg.id, { state: "none", error: { code: "unavailable", message: "The reply was stopped.", retryable: true } });
    await answered("next question", "next answer");
    await answered("third", "third answer");
    await refresh();
    expect(shown()).toEqual([ownerMessage.text, "a long one", "Once upon", "next question", "next answer", "third", "third answer"]);
    expect(page()).not.toContain("checks again");
    expect(notices()).toBe("");
    const about = [...host.querySelectorAll(".nova-message")].find((m) => m.textContent!.includes("a long one"))!;
    expect(about.textContent).toContain("Saved · nothing answered");
  });
  it("as the last message: while the hub still works on it, that is said; once it is over, why, and no 'checks again'", async () => {
    await open();
    const msg = await cutMidReply();
    await refresh();
    expect(page()).toContain("Saved · replying");
    expect(page()).not.toContain("Stopped part-way");
    expect(orb()).toBe("working");
    says(msg.id, { state: "none", error: { code: "unavailable", message: "The reply was stopped.", retryable: true } });
    await refresh();
    expect(notices()).toContain("The reply was stopped.");
    expect(page()).not.toContain("checks again");
    expect(page()).toContain("Stopped part-way");
    expect(orb()).toBe("idle");
  });
  it("the hub was restarted and doesn't know why: over all the same", async () => {
    await open();
    const msg = await cutMidReply();
    says(msg.id, { state: "none" });
    await refresh();
    expect(page()).toContain("Saved · nothing answered");
    expect(page()).not.toContain("checks again");
  });
});

describe("B2: what the hub says about a delete is what is shown", () => {
  async function del() {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Delete"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label$="for good"]')!.click());
    await ticks();
  }
  it("a 404 because it is already gone: gone, with no complaint", async () => {
    await open();
    messages = [];
    await del();
    expect(shown()).toEqual([]);
    expect(page()).not.toContain("Not deleted");
  });
  it("the answer is lost and the hub can't be asked: not confirmed; the hub is back: gone", async () => {
    await open();
    let down = true;
    after = (_u, m) => (m === "DELETE" ? reset() : undefined);
    fault = (u, m) => (down && m === "GET" && u.endsWith("/messages") ? reset() : undefined);
    await del();
    expect(page()).not.toContain("Not deleted");
    expect(notices()).toMatch(/isn't known whether/);
    down = false;
    await refresh();
    expect(shown()).toEqual([]);
    expect(notices()).toBe("");
  });
  it("the request never reached the hub: not deleted, and the notice goes when the message does", async () => {
    await open();
    fault = (_u, m) => (m === "DELETE" ? reset() : undefined);
    await del();
    expect(notices()).toContain("Not deleted");
    expect(shown()).toEqual([ownerMessage.text]);
    messages = [];
    await refresh();
    expect(shown()).toEqual([]);
    expect(notices()).toBe("");
  });
  it("refused: the hub's words, the message kept", async () => {
    await open();
    fault = (_u, m) => (m === "DELETE" ? hubError(403, "permission-denied", "a user may not delete") : undefined);
    await del();
    expect(notices()).toContain("Not deleted: a user may not delete");
  });
});

describe("B3: Start a session asks again", () => {
  const start = () => button(/^Start(ing)?( session)?$/) as HTMLButtonElement;
  it("the pick fails once: true again without the owner doing anything", async () => {
    await go("#new");
    let blip = true;
    fault = (u) => (blip && u.includes("namespace=") ? reset() : undefined);
    await open();
    await wait(260);
    expect(page()).toContain("not answering");
    blip = false;
    await refresh();
    await wait(260);
    expect(page()).not.toContain("not answering");
    expect(start().disabled).toBe(false);
  });
  it("no seat, then one connects: the fields and the chosen seat stay", async () => {
    await go("#new");
    pick = OFFLINE;
    connected = false;
    await open();
    await wait(260);
    await fill("project", "general");
    await act(async () => host.querySelector<HTMLInputElement>('input[type=radio][value="claude-sub"]')!.click());
    await wait(260);
    expect(start().disabled).toBe(true);
    pick = READY;
    connected = true;
    await refresh();
    await wait(260);
    expect(input("project").value).toBe("general");
    expect(host.querySelector<HTMLInputElement>('input[type=radio][value="claude-sub"]')!.checked).toBe(true);
    expect(page()).not.toContain("offline");
    expect(start().disabled).toBe(false);
  });
  it("asking again shows nothing in between", async () => {
    await go("#new");
    await open();
    await wait(260);
    let release!: () => void;
    fault = (u) => (u.includes("namespace=") ? new Promise((r) => (release = () => r(json(200, { seats, pick: READY })))) : undefined);
    await refresh();
    await wait(260);
    expect(page()).toContain(READY.reason);
    expect(start().disabled).toBe(false);
    release();
    await ticks();
  });
  it("the seat page too", async () => {
    let blip = true;
    fault = (u) => (blip && u.includes("namespace=") ? reset() : undefined);
    await go(`#session/${session.id}/seat`);
    await open();
    await wait(260);
    expect(page()).toContain("not answering");
    blip = false;
    await refresh();
    await wait(260);
    expect(page()).not.toContain("not answering");
    expect(page()).toContain(READY.reason);
  });
  it("the answer to Start is lost: not 'not answering' for ever; the session is found and offered", async () => {
    await go("#new");
    await open();
    await wait(260);
    await fill("project", "lost");
    after = (u, m) => (u === "/api/sessions" && m === "POST" ? reset() : undefined);
    await act(async () => start().click());
    await ticks();
    await refresh();
    expect(notices()).toContain("was started");
    expect(button(/^Open it$/)).toBeTruthy();
  });
  it("pressing Start again after a lost answer carries the same id, so the hub starts it once; other fields, another id", async () => {
    await go("#new");
    await open();
    await wait(260);
    await fill("project", "twice");
    fault = (u, m) => (u === "/api/sessions" ? (m === "POST" ? reset() : hubError(500, "internal", "no")) : undefined);
    const ids = () => starts.map((b) => (JSON.parse(b) as { startId: string }).startId);
    for (const project of ["twice", "twice", "other"]) {
      await fill("project", project);
      await act(async () => start().click());
      await ticks();
    }
    expect(ids()).toHaveLength(3);
    expect(ids()[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(ids()[1]).toBe(ids()[0]);
    expect(ids()[2]).not.toBe(ids()[0]);
  });
});

describe("B4/N1: the open session is asked again", () => {
  it("after a reload mid-reply: 'replying', then the stored reply", async () => {
    const m = store("owner", "before the reload", { sendId: "0123456789abcdef", reply: { state: "running" } });
    await open();
    expect(page()).toContain("Saved · replying");
    expect(orb()).toBe("working");
    const { reply: _r, ...rest } = m;
    messages = messages.map((x) => (x.id === m.id ? rest : x));
    store("agent", "the stored reply", { inReplyTo: m.id });
    await refresh();
    expect(shown().at(-1)).toBe("the stored reply");
    expect(page()).not.toContain("replying");
    expect(orb()).toBe("idle");
  });
  it("a reply the hub is still working on is asked for every few seconds", async () => {
    vi.useFakeTimers();
    const m = store("owner", "before the reload", { reply: { state: "running" } });
    const tokens = { get: () => "tok", set: () => {}, clear: () => {} };
    act(() => root.render(createElement(App, { client: createHubClient(hub, { token: () => "tok" }), tokens })));
    await act(async () => vi.advanceTimersByTimeAsync(100));
    store("agent", "the stored reply", { inReplyTo: m.id });
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(shown().at(-1)).toBe("the stored reply");
  });
  it("sent and answered in another tab; the draft being typed stays", async () => {
    await open();
    await type("half a thou");
    const m = store("owner", "from tab two");
    store("agent", "answered there", { inReplyTo: m.id });
    await refresh();
    expect(shown()).toEqual([ownerMessage.text, "from tab two", "answered there"]);
    expect(field().value).toBe("half a thou");
  });
  it("opening failed with an error that is over now: opened on its own", async () => {
    let bad = true;
    fault = (u, m) => (bad && m === "GET" && u.endsWith("/messages") ? hubError(503, "unavailable", "could not be read") : undefined);
    await open();
    expect(page()).toContain("couldn't be read");
    bad = false;
    await refresh();
    expect(shown()).toEqual([ownerMessage.text]);
  });
  it("an answer that comes after a newer one is not shown over it", async () => {
    await open();
    let release!: () => void;
    let n = 0;
    const old = JSON.stringify({ messages });
    fault = (u, m) => (m === "GET" && u.endsWith("/messages") && n++ === 0 ? new Promise((r) => (release = () => r(new Response(old)))) : undefined);
    await refresh();
    messages = [];
    await go("#sessions");
    await go(`#session/${session.id}`);
    expect(shown()).toEqual([]);
    release();
    await ticks();
    expect(shown()).toEqual([]);
  });
  it("a stale hub failure that comes late is not shown over a newer answer", async () => {
    let release!: () => void;
    let n = 0;
    await open();
    fault = (u) => (u === "/health" && n++ === 0 ? new Promise((_, rej) => (release = () => rej(new TypeError("network error")))) : undefined);
    await refresh();
    await refresh();
    release();
    await ticks();
    expect(host.textContent).toContain("Hub · online");
    expect(notices()).not.toContain("not answering");
  });
});

describe("N2: signing out on purpose", () => {
  const kept = () => Object.keys({ ...sessionStorage }).filter((k) => /^nova-(sends|draft)/.test(k));
  it("with unsent text: says so first, then nothing of it is kept", async () => {
    await open();
    await type("a secret draft");
    await go("#sessions");
    await act(async () => button(/^Sign out of the hub$/).click());
    await ticks();
    expect(token).toBe("tok");
    expect(notices()).toMatch(/unsent/i);
    await act(async () => button(/^Stay signed in$/).click());
    await ticks();
    expect(notices()).toBe("");
    expect(kept()).not.toEqual([]);
    await act(async () => button(/^Sign out of the hub$/).click());
    await act(async () => button(/^Sign out and delete/).click());
    await ticks();
    expect(token).toBeNull();
    expect(kept()).toEqual([]);
  });
  it("with nothing unsent: at once", async () => {
    await open();
    await type("");
    await go("#sessions");
    await act(async () => button(/^Sign out of the hub$/).click());
    await ticks();
    expect(token).toBeNull();
    expect(kept()).toEqual([]);
  });
  it("a 401 keeps it", async () => {
    await open();
    await type("a secret draft");
    fault = () => hubError(401, "permission-denied", "Sign-in required.");
    await refresh();
    expect(token).toBeNull();
    expect(kept()).not.toEqual([]);
  });
  it("a send still on its way when the owner signs out writes nothing back", async () => {
    await open();
    const { wire } = await streaming("on its way");
    await go("#sessions");
    await act(async () => button(/^Sign out of the hub$/).click());
    const sure = button(/^Sign out and delete/);
    if (sure) await act(async () => sure.click());
    wire.cut();
    await ticks();
    expect(kept()).toEqual([]);
    expect(host.textContent).not.toContain("on its way");
  });
});

describe("N3, N6, N7, N8 and the rest of the class", () => {
  it("N3: a hash that can't be decoded is the session list, not a blank page", () => {
    expect(parseRoute("#session/%")).toEqual({ name: "sessions" });
    expect(parseRoute("#session/%E0%A4%A")).toEqual({ name: "sessions" });
  });
  it("N6: asking about a failed send is not 'Replying'", async () => {
    await open();
    let release!: () => void;
    onPost = () => new Response("Bad gateway", { status: 502 });
    fault = (u, m) => (m === "GET" && u.endsWith("/messages") ? new Promise((r) => (release = () => r(json(200, { messages })))) : undefined);
    await send("hello");
    expect(host.innerHTML).not.toContain("Replying");
    release();
    await ticks();
  });
  it("N7: an unhealthy hub answers 503 and says so; it is not 'not answering'", async () => {
    health = () => json(503, { status: "unhealthy", version: "test" });
    await open();
    expect(host.textContent).toContain("Hub · unhealthy");
    expect(shown()).toEqual([ownerMessage.text]);
  });
  it("N7: one can sign in to an unhealthy hub; a gateway's 503 is still no hub", async () => {
    const c = createHubClient(async () => json(503, { status: "unhealthy", version: "t" }));
    await c.checkToken("x");
    const d = createHubClient(async () => new Response("<h1>bad</h1>", { status: 503 }));
    await expect(d.checkToken("x")).rejects.toMatchObject({ problem: { kind: "offline" } });
  });
  it("N8: the refresh after Start fails: the new session opens, never 'not found'", async () => {
    await go("#new");
    await open();
    await wait(260);
    await fill("project", "fresh");
    fault = (u, m) => (u === "/api/sessions" && m === "GET" ? reset() : undefined);
    await act(async () => button(/^Start session$/).click());
    await ticks();
    expect(page()).not.toContain("not found");
    expect(field()).not.toBeNull();
  });
  it("a session this list doesn't know yet (started in another tab) is asked for, not 'not found'", async () => {
    await open();
    sessions = [{ ...session, id: "s-elsewhere" }, ...sessions];
    await go("#session/s-elsewhere");
    expect(page()).not.toContain("not found");
    expect(field()).not.toBeNull();
    await go("#session/s-nowhere");
    expect(page()).toContain("not found");
  });
  it("the sign-in screen stops saying the hub is down once it answers", async () => {
    token = null;
    vi.useFakeTimers();
    let down = true;
    fault = () => (down ? reset() : hubError(401, "permission-denied", "Sign-in required."));
    const tokens = { get: () => token, set: (t: string) => void (token = t), clear: () => void (token = null) };
    act(() => root.render(createElement(App, { client: createHubClient(hub, { token: () => token }), tokens })));
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input("token"), "abc");
      input("token").dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLFormElement>('form[aria-label="Sign in to the hub"]')!.requestSubmit());
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(page()).toContain("not answering");
    down = false;
    await act(async () => vi.advanceTimersByTimeAsync(11_000));
    expect(page()).not.toContain("not answering");
    expect(input("token").value).toBe("abc");
  });
  it("a refusal of the old token that comes after signing in again does not sign out", async () => {
    let refuse!: () => void;
    let cur = "old";
    const c = createHubClient(() => new Promise((r) => (refuse = () => r(hubError(401, "permission-denied", "no")))), { token: () => cur });
    const got = c.sessions();
    cur = "new";
    refuse();
    await expect(got).rejects.toMatchObject({ problem: { kind: "offline" } });
  });
});

describe("review 6: why a message got no reply is in the past; the seat's state is the seat's", () => {
  const WAS: WireError = { code: "unavailable", message: "This seat was busy with another turn.", retryable: true };
  async function failed(error: WireError = WAS, text = "anyone there?") {
    const { wire, msg } = await streaming(text);
    wire.say("error", { error });
    wire.end();
    says(msg.id, { state: "none", error });
    await ticks();
    return msg;
  }
  const critical = () => [...host.querySelectorAll('.nova-notice[data-tone="critical"]')].map((n) => n.textContent);

  it("sent with the seat not connected, then it connects: not said to be unconnected any more; sending again is offered", async () => {
    connected = false;
    await open();
    expect(notices()).toContain("No model is connected to Claude (subscription) yet");
    await failed();
    expect(critical()).toEqual([]);
    expect(notices()).toContain("got no answer");
    expect(notices()).toContain("No model is connected to Claude (subscription) yet");
    expect(notices()).not.toContain("send it again");
    connected = true;
    await refresh();
    expect(notices()).not.toContain("No model is connected");
    expect(notices()).toContain("Claude (subscription) is ready now: send it again for an answer.");
    expect(page()).toContain("Saved · nothing answered");
    // And after a reload.
    act(() => root.unmount());
    root = createRoot(host);
    await open();
    expect(critical()).toEqual([]);
    expect(notices()).toContain("is ready now");
  });
  it("sent while the seat wrote another reply: not offered until that is over", async () => {
    await open();
    const first = await streaming("a slow one");
    await failed(WAS, "a second one");
    expect(notices()).toContain("got no answer");
    expect(notices()).not.toContain("ready now");
    first.wire.say("reply", { message: store("agent", "done", { inReplyTo: first.msg.id }) });
    first.wire.end();
    await ticks();
    expect(critical()).toEqual([]);
    expect(notices()).toContain("is ready now");
  });
  it("busy with another session's reply, offline, or the hub gone: not ready", async () => {
    seatNow = { busy: true };
    await open();
    await failed();
    expect(notices()).not.toContain("ready now");
    seatNow = { availability: { state: "offline", reason: "its CLI is not signed in" } };
    await refresh();
    expect(notices()).not.toContain("ready now");
    expect(notices()).toContain("Claude (subscription) is offline: its CLI is not signed in.");
    seatNow = {};
    await refresh();
    expect(notices()).toContain("ready now");
    expect(notices()).not.toContain("is offline");
    fault = reset;
    await refresh();
    expect(notices()).not.toContain("ready now");
  });
  it("refused for good (the project): the seat being ready is no reason to send it again", async () => {
    await open();
    await failed({ code: "permission-denied", message: "The seat's machine did not allow this project.", retryable: false });
    expect(notices()).not.toContain("ready now");
    expect(critical()).toEqual([]);
  });
  it("the seat's location, a local-only session, a usage limit: said while they hold, and gone when they don't", async () => {
    seatNow = { location: "local" };
    await open();
    expect(notices()).toContain("now runs on your own machines");
    expect(button(/^Start a new session$/)).toBeDefined();
    expect(host.querySelector(".nova-composer-hint")!.textContent).not.toContain("Ready");
    seatNow = {};
    sessions = [{ ...session, localOnly: true }];
    await refresh();
    expect(notices()).not.toContain("now runs");
    expect(notices()).toContain("This session is local-only");
    sessions = [session];
    seatNow = { availability: { state: "usage-limited", until: "2027-01-01T00:00:00.000Z" } };
    await refresh();
    expect(notices()).not.toContain("local-only");
    expect(notices()).toContain("is at its usage limit until");
    seatNow = {};
    await refresh();
    expect(notices()).toBe("");
  });
  it("Sessions: the notices are in the scroll region, with a list, without one, and when it can't be loaded", async () => {
    location.hash = "#sessions";
    await open();
    fault = reset;
    await refresh();
    const outside = () => [...host.querySelectorAll("main .nova-notice")].filter((n) => !n.closest(".nova-page, .nova-state"));
    expect(notices()).toContain("not answering");
    expect(outside()).toEqual([]);
    sessionStorage.setItem("nova-draft:x", "unsent");
    await act(async () => button(/^Sign out of the hub$/).click());
    expect(notices()).toContain("unsent text");
    expect(outside()).toEqual([]);
    fault = (u) => (u === "/api/sessions" ? hubError(500, "unavailable", "no") : undefined);
    await refresh();
    expect(notices()).toContain("unsent text");
    expect(outside()).toEqual([]);
    sessions = [];
    fault = () => undefined;
    await refresh();
    expect(page()).toContain("No sessions yet");
    expect(notices()).toContain("unsent text");
    expect(outside()).toEqual([]);
  });
  it("signing out while an earlier Send is being asked about: the new text is not sent, and not kept", async () => {
    await open();
    fault = (u) => (u.endsWith("/messages") ? reset() : undefined);
    await send("the first");
    let release!: () => void;
    fault = (u, m) => (m === "GET" && u.endsWith("/messages") ? new Promise((r) => (release = () => r(json(200, { messages })))) : undefined);
    await send("the second");
    const before = posts.length;
    await go("#sessions");
    await act(async () => button(/^Sign out of the hub$/).click());
    await act(async () => button(/^Sign out and delete/).click());
    release();
    await ticks();
    expect(posts.length).toBe(before);
    expect(Object.keys({ ...sessionStorage }).filter((k) => /^nova-(sends|draft)/.test(k))).toEqual([]);
  });
});
