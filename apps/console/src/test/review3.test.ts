// @vitest-environment happy-dom
// PR #8 review 3. The whole App on a fake hub reached through the real
// HubClient (api.ts), so every request goes through the same code as in the
// browser: a dropped connection, a proxy's 502, an empty 200, a stream cut.
//
// B1: a send the hub stored, then the connection reset and the follow-up
//     question failed. When the hub is back (any successful request, or the
//     browser's online event), the open session is asked again and the send
//     settles: saved (with its reply, if one was stored) or "Not sent", text
//     kept. Until then, sending the same words again warns first.
// B2: "no reply was stored" is never said unless the hub's list proves it;
//     a stored reply is shown; when it can't be known, it says so.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { createHubClient } from "../api.ts";
import type { TokenStore } from "../auth.ts";
import type { ChatMessage } from "../wire.ts";
import { body, MOVED, ownerMessage, seats, session, sse } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEXT = "Did the backup finish?";
const REPLY = "Yes: the backup finished at 04:10 and was checked.";

interface Hub {
  /** The connection is down: every request fails before an answer. */
  down: boolean;
  messages: ChatMessage[];
  posts: number;
  gets: number;
  /** What a POST does: it may store, then answers (or the connection drops). */
  onPost: (text: string) => Response | Promise<Response>;
}

let hub: Hub;
let seq = 0;
const stamp = () => `2026-12-06T06:${String(10 + seq).padStart(2, "0")}:00.000Z`;
function store(role: "owner" | "agent", text: string): ChatMessage {
  seq++;
  const m: ChatMessage = { id: `m-${role}-${seq}`, sessionId: session.id, role, text, createdAt: stamp() };
  hub.messages.push(m);
  return m;
}
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const reset = () => Promise.reject(new TypeError("network error"));

async function fetchFake(url: string, init?: RequestInit): Promise<Response> {
  if (hub.down) return reset();
  const method = init?.method ?? "GET";
  if (url === "/health") return json(200, { status: "healthy", version: "test" });
  if (url === "/api/sessions") return json(200, { sessions: [session], unreadable: 0 });
  if (url.startsWith("/api/seats")) return json(200, { seats, defaultSeat: "claude-sub", pick: null });
  if (url === `/api/sessions/${session.id}/messages` && method === "GET") {
    hub.gets++;
    return json(200, { messages: hub.messages });
  }
  if (url === `/api/sessions/${session.id}/messages` && method === "POST") {
    hub.posts++;
    return hub.onPost((JSON.parse(String(init?.body)) as { text: string }).text);
  }
  if (method === "DELETE") return new Response(null, { status: 204 });
  return json(404, { error: { code: "not-found", message: `no route ${method} ${url}`, retryable: false } });
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  location.hash = `#session/${session.id}`;
  hub = { down: false, messages: [{ ...ownerMessage, sessionId: session.id }], posts: 0, gets: 0, onPost: () => json(500, {}) };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++) await tick();
};

async function open() {
  let token: string | null = "tok";
  const tokens: TokenStore = { get: () => token, set: (t) => void (token = t), clear: () => void (token = null) };
  const client = createHubClient((u, i) => fetchFake(u, i), { token: () => token });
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
async function pressSend() {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await ticks();
}
const feedback = () => host.querySelector(".nova-composer-feedback")?.textContent ?? null;
const page = () => host.textContent ?? "";
const shownTexts = () => [...host.querySelectorAll(".nova-message .nova-message-body")].map((b) => b.textContent);
const backOnline = async (how: "online" | "refresh") => {
  hub.down = false;
  if (how === "online") act(() => void window.dispatchEvent(new Event("online")));
  else act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await ticks();
};

describe("B1: a stored send, the connection reset, the follow-up failed, then the hub came back", () => {
  /** The reviewer's exact steps: stored, then the connection resets; the hub can't be asked. */
  const storeThenReset = (reply?: string) => (text: string) => {
    store("owner", text);
    if (reply) store("agent", reply);
    hub.down = true;
    return reset();
  };

  for (const how of ["online", "refresh"] as const) {
    it(`settles as saved when the hub is back (${how === "online" ? "the browser's online event" : "the next successful refresh"}); no resend needed`, async () => {
      hub.onPost = storeThenReset();
      await open();
      await type(TEXT);
      await pressSend();
      expect(feedback()).toContain("Not confirmed");
      expect(field().value).toBe(TEXT);
      await backOnline(how);
      // The open session was asked again: the message is shown once, as saved; the field is empty.
      expect(shownTexts().filter((t) => t === TEXT)).toHaveLength(1);
      expect(field().value).toBe("");
      expect(feedback()).toMatch(/^Saved/);
      expect(feedback()).not.toContain("Not confirmed");
      expect(hub.posts).toBe(1);
      expect(hub.messages.filter((m) => m.text === TEXT)).toHaveLength(1);
    });
  }

  it("a reply stored before the reset is shown with it", async () => {
    hub.onPost = storeThenReset(REPLY);
    await open();
    await type(TEXT);
    await pressSend();
    await backOnline("online");
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT, REPLY]);
    expect(page()).not.toContain("nothing answered");
    expect(page()).not.toMatch(/no reply/i);
  });

  it("not stored: when the hub is back, Not sent, the text kept", async () => {
    hub.onPost = () => {
      hub.down = true;
      return reset();
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(feedback()).toContain("Not confirmed");
    await backOnline("online");
    expect(feedback()).toContain("Not sent");
    expect(field().value).toBe(TEXT);
    expect(shownTexts()).toEqual([ownerMessage.text]);
  });

  it("the same words sent again before it settles: warned first, then sent only when asked again", async () => {
    hub.onPost = storeThenReset();
    await open();
    await type(TEXT);
    await pressSend();
    // Still down: Send again warns, and sends nothing.
    await pressSend();
    expect(hub.posts).toBe(1);
    expect(feedback()).toMatch(/this may already be saved — check first/i);
    expect(field().value).toBe(TEXT);
    // Asked again: it is the owner's call, so it goes.
    hub.down = false;
    hub.onPost = (text) => {
      const m = store("owner", text);
      return new Response(body([sse("owner-message", { message: m }), sse("error", { error: { code: "unavailable", message: "Nothing answered.", retryable: false } })]), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    await pressSend();
    expect(hub.posts).toBe(2);
  });

  it("the same words sent again once the hub answers: asked first, found saved, not sent twice", async () => {
    hub.onPost = storeThenReset();
    await open();
    await type(TEXT);
    await pressSend();
    hub.down = false; // back, but no refresh has run yet
    await pressSend();
    expect(hub.posts).toBe(1);
    expect(shownTexts().filter((t) => t === TEXT)).toHaveLength(1);
    expect(field().value).toBe("");
    expect(feedback()).toMatch(/^Saved/);
  });

  it("the details are in the conversation; the composer's line stays short (two lines at most)", async () => {
    hub.onPost = storeThenReset();
    await open();
    await type(TEXT);
    await pressSend();
    expect(feedback()!.length).toBeLessThanOrEqual(90);
    expect(host.querySelector(".nova-message-list .nova-notice, .nova-state .nova-notice")?.textContent).toMatch(/checks again when the hub is back/);
  });
});

describe("B2: a reply the hub stored is shown; 'no reply' only when the hub's list proves it", () => {
  const sseResponse = (chunks: string[], opts: { failAtEnd?: boolean } = {}) => new Response(body(chunks, opts), { status: 200, headers: { "content-type": "text/event-stream" } });

  it("a 502 after the full stream: the stored reply is shown, never 'no reply was stored'", async () => {
    hub.onPost = (text) => {
      store("owner", text);
      store("agent", REPLY);
      return new Response("Bad gateway", { status: 502 });
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT, REPLY]);
    expect(page()).not.toMatch(/no reply/i);
    expect(page()).not.toContain("nothing answered");
    expect(feedback()).toBeNull();
  });

  it("an empty 200 after storing, the reply stored: shown", async () => {
    hub.onPost = (text) => {
      store("owner", text);
      store("agent", REPLY);
      return new Response(body([]), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT, REPLY]);
    expect(page()).not.toMatch(/no reply/i);
  });

  it("an empty 200 after storing, no reply in the list: 'no reply stored yet' (the list proves it), never 'nothing answered'", async () => {
    hub.onPost = (text) => {
      store("owner", text);
      return new Response(body([]), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT]);
    expect(page()).not.toContain("no reply was stored");
    expect(page()).toContain("no reply stored yet");
  });

  it("a cut after owner-message, the reply stored: the reply is shown, with the move notice from the stream; no part-way text", async () => {
    hub.onPost = (text) => {
      const m = store("owner", text);
      store("agent", REPLY);
      return sseResponse([sse("owner-message", { message: m }), sse("seat-changed", { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED }), sse("text", { text: "Yes: the back" })], { failAtEnd: true });
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT, REPLY]);
    expect(page()).toContain(MOVED);
    expect(page()).not.toMatch(/no reply/i);
    expect(page()).not.toContain("Stopped part-way");
    expect(field().value).toBe("");
  });

  it("a cut after owner-message, no reply in the list: 'no reply stored yet'; the part-way text is kept, marked", async () => {
    hub.onPost = (text) => {
      const m = store("owner", text);
      return sseResponse([sse("owner-message", { message: m }), sse("text", { text: "Yes: the back" })], { failAtEnd: true });
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(page()).toContain("no reply stored yet");
    expect(page()).not.toContain("no reply was stored");
    expect(page()).toContain("Stopped part-way");
  });

  it("a cut after owner-message, the hub can't be asked: says it couldn't tell whether a reply came; settles once the hub is back", async () => {
    hub.onPost = (text) => {
      const m = store("owner", text);
      store("agent", REPLY);
      const res = sseResponse([sse("owner-message", { message: m })], { failAtEnd: true });
      hub.down = true;
      return res;
    };
    await open();
    await type(TEXT);
    await pressSend();
    expect(page()).toContain("couldn't tell whether a reply came");
    expect(page()).not.toMatch(/no reply (was )?stored/);
    await backOnline("online");
    expect(shownTexts()).toEqual([ownerMessage.text, TEXT, REPLY]);
    expect(page()).not.toContain("couldn't tell");
  });
});

describe("N5: deleting the only message keeps focus in the chat", () => {
  it("the empty state's title takes focus", async () => {
    await open();
    const article = host.querySelector("article.nova-message")!;
    await act(async () => article.querySelector<HTMLButtonElement>('button[aria-label^="Delete your message"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label$="for good"]')!.click());
    await ticks();
    expect(host.querySelector(".nova-message")).toBeNull();
    expect(document.activeElement?.classList.contains("nova-state-title")).toBe(true);
    expect(document.activeElement?.textContent).toBe("No messages yet");
  });
});

describe("N7/N9: the streaming reply is busy; an unknown machine is said in words", () => {
  it("aria-busy on the reply streaming in", async () => {
    let release!: () => void;
    hub.onPost = (text) => {
      const m = store("owner", text);
      const gate = new Promise<void>((r) => (release = r));
      let step = 0;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(c) {
            if (step === 0) c.enqueue(enc.encode(sse("owner-message", { message: m }) + sse("text", { text: "Thinking it" })));
            else {
              await gate;
              c.close();
            }
            step++;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    await open();
    await type(TEXT);
    await pressSend();
    const streaming = [...host.querySelectorAll("article.nova-message")].at(-1)!;
    expect(streaming.textContent).toContain("Thinking it");
    expect(streaming.getAttribute("aria-busy")).toBe("true");
    release();
    await ticks();
  });
  it("a session with no machine says 'machine not known', never '?'", async () => {
    const { ChatView } = await import("../screens.tsx");
    const { emptyConversation } = await import("../conversation.ts");
    const noMachine = { ...session, machine: undefined } as unknown as typeof session;
    act(() =>
      root.render(
        createElement(ChatView, {
          session: noMachine,
          seat: seats[0],
          seats,
          conversation: emptyConversation([ownerMessage]),
          loading: false,
          loadProblem: null,
          hubOffline: false,
          actionProblem: null,
          onSend: () => "sent" as const,
          onDelete: async () => {},
          onBack: () => {},
          onNew: () => {},
          onSeat: () => {},
          onRetry: () => {},
        }),
      ),
    );
    expect(host.querySelector(".nova-header")?.textContent).toContain("machine not known");
    expect(host.querySelector(".nova-header")?.textContent).not.toContain("?");
  });
});
