// @vitest-environment happy-dom
// PR #8 review 4: what the console believes about a send or a reply when the
// connection, the hub or the view changes. The whole App on a fake hub that
// keeps each Send once by its id (as core/chat does), through the real
// HubClient.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.tsx";
import { createHubClient } from "../api.ts";
import type { HubClientOptions } from "../api.ts";
import type { ChatMessage, Session } from "../wire.ts";
import { encoder, ownerMessage, seats, session, sse } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const other: Session = { ...session, id: "s-other", project: "other" };
const BUSY = { code: "unavailable", message: "This seat is busy with another turn.", retryable: true };

/** A reply stream the test writes to. */
class Wire {
  #c!: ReadableStreamDefaultController<Uint8Array>;
  readonly response: Response;
  constructor() {
    this.response = new Response(new ReadableStream<Uint8Array>({ start: (c) => void (this.#c = c) }), { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  say(event: string, data: unknown) {
    this.#c.enqueue(encoder.encode(sse(event, data)));
  }
  raw(text: string) {
    this.#c.enqueue(encoder.encode(text));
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
let messages: ChatMessage[];
let down: boolean;
let signedOut: boolean;
let posts: Posted[];
let onPost: (p: Posted) => Response | Promise<Response>;
let onList: (() => Promise<void>) | null;
let seq = 0;

function store(role: "owner" | "agent", text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  seq++;
  const m: ChatMessage = { id: `m-${seq}`, sessionId: session.id, role, text, createdAt: new Date(Date.UTC(2026, 11, 6, 6, 0, seq)).toISOString(), ...extra };
  messages.push(m);
  return m;
}
const own = (p: Posted) => messages.find((m) => m.sendId === p.sendId) ?? store("owner", p.text, { sendId: p.sendId });
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const reset = () => Promise.reject(new TypeError("network error"));

async function hub(url: string, init?: RequestInit): Promise<Response> {
  if (down) return reset();
  if (signedOut) return json(401, { error: { code: "permission-denied", message: "Sign-in required.", retryable: false } });
  if (url === "/health") return json(200, { status: "healthy", version: "test" });
  if (url === "/api/sessions") return json(200, { sessions: [session, other], unreadable: 0 });
  if (url.startsWith("/api/seats")) return json(200, { seats, defaultSeat: "claude-sub", pick: null });
  if (url === `/api/sessions/${other.id}/messages`) return json(200, { messages: [] });
  if (url === `/api/sessions/${session.id}/messages` && init?.method === "POST") {
    const p = JSON.parse(String(init.body)) as Posted;
    posts.push(p);
    return onPost(p);
  }
  if (url === `/api/sessions/${session.id}/messages`) {
    const snapshot = JSON.stringify({ messages });
    await onList?.();
    return new Response(snapshot, { status: 200 });
  }
  if (init?.method === "DELETE") {
    messages = messages.filter((m) => !url.endsWith(`/${m.id}`));
    return json(200, {});
  }
  return json(404, { error: { code: "not-found", message: "no", retryable: false } });
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  messages = [{ ...ownerMessage, sessionId: session.id }];
  down = false;
  signedOut = false;
  posts = [];
  onList = null;
  onPost = () => json(500, {});
  location.hash = `#session/${session.id}`;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
/** A reply's text is drawn at most every 80 ms. */
const drawn = () => act(async () => new Promise((r) => setTimeout(r, 120)));
const ticks = async (n = 8) => {
  for (let i = 0; i < n; i++) await tick();
};
async function open(options: HubClientOptions = {}) {
  let token: string | null = "tok";
  const tokens = { get: () => token, set: (t: string) => void (token = t), clear: () => void (token = null) };
  const client = createHubClient(hub, { token: () => token, ...options });
  act(() => root.render(createElement(App, { client, tokens })));
  await ticks();
  if (field()) await type("");
}
/** The tab reloaded: the same storage, a new App. */
async function reload() {
  act(() => root.unmount());
  root = createRoot(host);
  await open0();
}
async function open0() {
  const tokens = { get: () => "tok", set: () => {}, clear: () => {} };
  act(() => root.render(createElement(App, { client: createHubClient(hub, { token: () => "tok" }), tokens })));
  await ticks();
}
const field = () => host.querySelector<HTMLTextAreaElement>("textarea[name=message]")!;
async function type(text: string) {
  act(() => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pressSend() {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await ticks();
}
async function send(text: string) {
  await type(text);
  await pressSend();
}
async function go(hash: string) {
  act(() => {
    location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
  await ticks();
}
const seatAndBack = async () => {
  await go(`#session/${session.id}/seat`);
  await go(`#session/${session.id}`);
};
const refresh = async () => {
  act(() => void window.dispatchEvent(new Event("online")));
  await ticks();
};
const feedback = () => host.querySelector(".nova-composer-feedback")?.textContent ?? null;
const page = () => host.textContent ?? "";
const shown = () => [...host.querySelectorAll(".nova-message .nova-message-body")].map((b) => b.textContent);
const busy = () => host.querySelector(".nova-message[aria-busy=true] .nova-message-body")?.textContent ?? null;
const orb = () => host.querySelector(".nova-header .nova-orb")?.getAttribute("data-state");

/** A send whose message is stored and whose reply the test writes. */
async function streaming(text = "Tell me a long story") {
  const wire = new Wire();
  let msg!: ChatMessage;
  onPost = (p) => {
    msg = own(p);
    wire.say("owner-message", { message: msg });
    return wire.response;
  };
  await send(text);
  return { wire, msg };
}

describe("B1: leaving the chat keeps what is known about the reply", () => {
  for (const [where, hash] of [["the seat page", `#session/${session.id}/seat`], ["another session", `#session/${other.id}`], ["the list", "#sessions"]] as const) {
    it(`mid-reply, ${where} and back: nothing missing, still working`, async () => {
      await open();
      const { wire, msg } = await streaming();
      wire.say("text", { text: "Once upon " });
      await ticks();
      await go(hash);
      wire.say("text", { text: "a time " });
      await ticks();
      await go(`#session/${session.id}`);
      expect(busy()).toBe("Once upon a time ");
      expect(orb()).toBe("working");
      wire.say("text", { text: "there was" });
      await drawn();
      expect(busy()).toBe("Once upon a time there was");
      const reply = store("agent", "Once upon a time there was an end.", { inReplyTo: msg.id });
      wire.say("reply", { message: reply });
      wire.end();
      await ticks();
      expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", reply.text]);
      expect(orb()).toBe("idle");
    });
  }

  it("the reply finished while away: shown once", async () => {
    await open();
    const { wire, msg } = await streaming();
    await go("#sessions");
    const reply = store("agent", "The end.", { inReplyTo: msg.id });
    wire.say("reply", { message: reply });
    wire.end();
    await ticks();
    await go(`#session/${session.id}`);
    expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", "The end."]);
    expect(orb()).toBe("idle");
  });

  it("after a failure: the note and the notice are still there", async () => {
    await open();
    const { wire } = await streaming();
    wire.say("error", { error: BUSY });
    wire.end();
    await ticks();
    for (let i = 0; i < 2; i++) {
      expect(page()).toContain("Saved · nothing answered");
      expect(page()).toContain(BUSY.message);
      if (i === 0) await seatAndBack();
    }
  });

  it("the hub died mid-reply, then a new sign-in: the note and the partial text are still there", async () => {
    await open();
    const { wire, msg } = await streaming();
    wire.say("text", { text: "Once upon" });
    await ticks();
    down = true;
    wire.cut();
    await ticks();
    expect(page()).toContain("reply not known yet");
    down = false;
    signedOut = true;
    await refresh();
    const token = host.querySelector<HTMLInputElement>('input[name="token"]')!;
    expect(token).not.toBeNull();
    signedOut = false;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "new-token");
      token.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLFormElement>('form[aria-label="Sign in to the hub"]')!.requestSubmit());
    await ticks();
    expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", "Once upon"]);
    // Asked now: the list shows no reply yet.
    expect(page()).toContain("Saved · no reply yet");
    store("agent", "Once upon a time.", { inReplyTo: msg.id });
    await refresh();
    expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", "Once upon a time."]);
    expect(page()).not.toContain("no reply yet");
  });

  it("signing out on purpose leaves nothing on screen of it", async () => {
    await open();
    const { wire } = await streaming();
    wire.say("error", { error: BUSY });
    wire.end();
    await go("#sessions");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Sign out of the hub"]')!.click());
    await ticks();
    expect(page()).not.toContain("Tell me a long story");
  });

  it("N4: what arrives while the list is being fetched is not overwritten by it", async () => {
    await open();
    const { wire, msg } = await streaming();
    await go("#sessions");
    let release!: () => void;
    onList = () => new Promise<void>((r) => (release = r));
    await go(`#session/${session.id}`);
    const reply = store("agent", "The end.", { inReplyTo: msg.id });
    wire.say("reply", { message: reply });
    wire.end();
    await ticks();
    release();
    await ticks();
    expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", "The end."]);
  });

  it("N4: a message deleted while the list is being fetched does not come back; one deleted elsewhere goes", async () => {
    await open();
    const extra = store("agent", "From elsewhere");
    await seatAndBack();
    expect(shown()).toContain("From elsewhere");
    let release!: () => void;
    onList = () => new Promise<void>((r) => (release = r));
    await seatAndBack();
    const article = [...host.querySelectorAll("article.nova-message")].find((a) => a.textContent!.includes(ownerMessage.text))!;
    await act(async () => article.querySelector<HTMLButtonElement>('button[aria-label^="Delete"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label$="for good"]')!.click());
    await ticks();
    release();
    await ticks();
    expect(shown()).toEqual(["From elsewhere"]);
    onList = null;
    messages = messages.filter((m) => m.id !== extra.id);
    await seatAndBack();
    expect(shown()).toEqual([]);
  });

  it("a second message while the first reply streams, refused: the first reply goes on, whole", async () => {
    await open();
    const first = await streaming();
    first.wire.say("text", { text: "Once upon " });
    await ticks();
    const second = await streaming("And this?");
    second.wire.say("error", { error: BUSY });
    second.wire.end();
    await ticks();
    first.wire.say("text", { text: "a time" });
    await drawn();
    expect(busy()).toBe("Once upon a time");
    expect(page()).toContain(BUSY.message);
    expect(page()).not.toContain("Stopped part-way");
    expect(orb()).toBe("working");
  });
});

describe("B2: a Send while an earlier one is unsettled settles that one first", () => {
  const FIRST = "Delete the old branch";
  const storeThenReset = (p: Posted) => {
    own(p);
    down = true;
    return reset();
  };
  const answer = (p: Posted) => {
    const m = own(p);
    const w = new Wire();
    w.say("owner-message", { message: m });
    w.say("reply", { message: store("agent", `Re: ${p.text}`, { inReplyTo: m.id }) });
    w.end();
    return w.response;
  };

  it("edited, and the first was saved: the owner sees it, the edited text is kept and not sent; Send again sends it", async () => {
    await open();
    onPost = storeThenReset;
    await send(FIRST);
    expect(feedback()).toContain("Not confirmed");
    down = false;
    onPost = answer;
    await send(`${FIRST}, please`);
    expect(posts).toHaveLength(1);
    expect(shown()).toEqual([ownerMessage.text, FIRST]);
    expect(field().value).toBe(`${FIRST}, please`);
    expect(feedback()).toMatch(/earlier message.*saved/i);
    await pressSend();
    expect(shown()).toEqual([ownerMessage.text, FIRST, `${FIRST}, please`, `Re: ${FIRST}, please`]);
    expect(field().value).toBe("");
  });

  it("only white space differs: it is the same message, saved; not sent twice", async () => {
    await open();
    onPost = storeThenReset;
    await send(FIRST);
    down = false;
    await send(`${FIRST} `);
    expect(posts).toHaveLength(1);
    expect(shown()).toEqual([ownerMessage.text, FIRST]);
    expect(field().value).toBe("");
    expect(feedback()).toMatch(/^Saved/);
  });

  it("edited, and the hub still can't be asked: nothing is sent, the edited text is kept; it settles when the hub is back", async () => {
    await open();
    onPost = storeThenReset;
    await send(FIRST);
    await send(`${FIRST}, please`);
    expect(posts).toHaveLength(1);
    expect(field().value).toBe(`${FIRST}, please`);
    expect(feedback()).toContain("Not sent");
    down = false;
    await refresh();
    expect(shown()).toEqual([ownerMessage.text, FIRST]);
    expect(field().value).toBe(`${FIRST}, please`);
  });

  it("edited, and the first was not saved: the edited one is sent", async () => {
    await open();
    onPost = () => {
      down = true;
      return reset();
    };
    await send(FIRST);
    down = false;
    onPost = answer;
    await send(`${FIRST}, please`);
    expect(posts.map((p) => p.text)).toEqual([FIRST, `${FIRST}, please`]);
    expect(posts[0]!.sendId).not.toBe(posts[1]!.sendId);
    expect(shown()).toEqual([ownerMessage.text, `${FIRST}, please`, `Re: ${FIRST}, please`]);
  });

  it("the tab is reloaded while it is unsettled: still settled, out of the field, once", async () => {
    await open();
    onPost = storeThenReset;
    await send(FIRST);
    down = false;
    await reload();
    expect(shown()).toEqual([ownerMessage.text, FIRST]);
    expect(field().value).toBe("");
  });
});

describe("B3: every Send has its own id, and a retry of the same one keeps it", () => {
  it("an id the hub accepts, new for each Send", async () => {
    await open();
    onPost = (p) => {
      const w = new Wire();
      w.say("owner-message", { message: own(p) });
      w.say("error", { error: BUSY });
      w.end();
      return w.response;
    };
    await send("ok");
    await send("ok");
    expect(posts).toHaveLength(2);
    for (const p of posts) expect(p.sendId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(posts[0]!.sendId).not.toBe(posts[1]!.sendId);
  });

  it("Not sent after asking, then the same words again: the same id, so a first copy that lands late is not a second message", async () => {
    await open();
    onPost = () => new Response("Bad gateway", { status: 502 });
    await send("ok");
    expect(feedback()).toContain("Not sent");
    await pressSend();
    expect(posts).toHaveLength(2);
    expect(posts[0]!.sendId).toBe(posts[1]!.sendId);
  });

  it("a first copy that lands after it looked absent is found and leaves the field", async () => {
    await open();
    onPost = () => new Response("Bad gateway", { status: 502 });
    await send("ok");
    expect(feedback()).toContain("Not sent");
    own(posts[0]!);
    await refresh();
    expect(shown()).toEqual([ownerMessage.text, "ok"]);
    expect(field().value).toBe("");
  });

  it("the hub says that Send's message is gone (409): the next Send is a new one", async () => {
    await open();
    onPost = () => json(409, { error: { code: "conflict", message: "it was deleted", retryable: false } });
    await send("ok");
    await pressSend();
    expect(posts[0]!.sendId).not.toBe(posts[1]!.sendId);
  });

  it("N2: another tab sent the same words: not taken as this tab's", async () => {
    await open();
    onPost = () => {
      store("owner", "ok", { sendId: "the-other-tabs-send" });
      return new Response("Bad gateway", { status: 502 });
    };
    await send("ok");
    expect(feedback()).toContain("Not sent");
    expect(field().value).toBe("ok");
  });
});

describe("N1: the Saved line shows with the field focused", () => {
  it("removing the sent text does not take the line away", async () => {
    await open();
    onPost = (p) => {
      own(p);
      down = true;
      return reset();
    };
    await send("Did it finish?");
    field().focus();
    // As a browser does it: the edit fires an input event before execCommand returns.
    const doc = document as unknown as { execCommand?: (c: string) => boolean };
    doc.execCommand = () => {
      const f = field();
      f.value = f.value.slice(0, f.selectionStart) + f.value.slice(f.selectionEnd);
      f.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    };
    try {
      down = false;
      await refresh();
      expect(field().value).toBe("");
      expect(feedback()).toMatch(/^Saved/);
      await type("N");
      expect(feedback()).toBeNull();
    } finally {
      delete doc.execCommand;
    }
  });
});

describe("N3: a connection that hangs is bounded; a quiet, healthy reply is not cut", () => {
  const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
  it("a POST that never answers: asked, and said", async () => {
    await open({ answerMs: 100, sendMs: 40 });
    onPost = () => new Promise(() => {});
    await send("hello");
    await wait(150);
    await ticks();
    expect(feedback()).toContain("Not sent");
    expect(field().value).toBe("hello");
  });

  it("a reply stream that goes silent: ended, and the stored reply found", async () => {
    await open({ quietMs: 60 });
    const { wire, msg } = await streaming();
    wire.say("text", { text: "Once" });
    store("agent", "Once upon a time.", { inReplyTo: msg.id });
    await wait(200);
    await ticks();
    expect(shown()).toEqual([ownerMessage.text, "Tell me a long story", "Once upon a time."]);
    expect(orb()).toBe("idle");
  });

  it("only keep-alives for far longer than that: still working", async () => {
    await open({ quietMs: 80 });
    const { wire } = await streaming();
    for (let i = 0; i < 12; i++) {
      wire.raw(": keep-alive\n\n");
      await wait(25);
    }
    expect(orb()).toBe("working");
    wire.say("text", { text: "At last" });
    await ticks();
    expect(busy()).toBe("At last");
  });

  it("a list that never answers is 'not answering', not waited on for ever", async () => {
    const hang = vi.fn(() => new Promise<Response>(() => {}));
    const c = createHubClient(hang, { answerMs: 30 });
    await expect(c.messages("s-1")).rejects.toMatchObject({ problem: { kind: "offline" } });
    await expect(c.deleteMessage("s-1", "m-1")).rejects.toMatchObject({ problem: { kind: "offline" } });
  });

  it("the page was asleep: one late timer is not a dead connection", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (r: Response) => void;
      const c = createHubClient(() => new Promise((r) => (answer = r)), { answerMs: 20_000 });
      const got = c.messages("s-1");
      // Asleep: the clock jumps an hour, and at most one tick runs on waking, before the waiting answer does.
      vi.setSystemTime(Date.now() + 3_600_000);
      vi.advanceTimersByTime(5000);
      answer(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      expect(await got).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("N5: notices on Start a session are inside its one scroll region", () => {
  it("the hub's refusal and the standing notices", async () => {
    await go("#new");
    await open();
    expect(page()).toContain("No model is connected to the hub yet");
    for (const n of host.querySelectorAll(".nova-main .nova-notice, main .nova-notice")) expect(n.closest(".nova-page")).not.toBeNull();
    expect(host.querySelectorAll(".nova-page .nova-notice").length).toBeGreaterThan(0);
  });
});
