// @vitest-environment happy-dom
// Issue #32, follow-ups from PR #8's reviews. The whole App on a fake hub,
// through the real HubClient.
import { clearDrafts } from "@nova/design-system";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHubClient } from "../api.ts";
import { App } from "../App.tsx";
import { failureWords, moveWords, seatOptions } from "../screens.tsx";
import { clock, localTimes } from "../view.ts";
import type { ChatMessage, Seat } from "../wire.ts";
import { encoder, ownerMessage, seats as listed, session as first, sse } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seat: Seat = { ...listed[0]!, connected: true };
const other = { ...first, id: "s-2", project: "nova" };
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
const PICK = { seatId: seat.id, reason: "Claude (subscription) on beelink: it is your Default Seat.", considered: [] };
const BUSY = "Busy answering a message";

let busy: boolean;
let down: boolean;
let messages: ChatMessage[];
let posts: string[];
/** Instead of the hub's answer. */
let instead: (url: string, method: string) => Promise<Response> | undefined;
let streams: ReadableStreamDefaultController<Uint8Array>[];
let host: HTMLDivElement;
let root: Root;

async function hub(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  if (down) throw new TypeError("network error");
  const i = instead(url, method);
  if (i) return i;
  if (url === "/health") return json(200, { status: "healthy", version: "test" });
  if (url === "/api/sessions") return json(200, { sessions: [first, other], unreadable: 0 });
  if (url.startsWith("/api/seats")) return json(200, { seats: [{ ...seat, busy }], defaultSeat: seat.id, pick: url.includes("?") ? PICK : null });
  if (url.endsWith("/messages") && method === "POST") {
    const { text, sendId } = JSON.parse(String(init!.body)) as { text: string; sendId: string };
    posts.push(text);
    const m: ChatMessage = { ...ownerMessage, id: `m-p${posts.length}`, text, sendId, createdAt: new Date().toISOString() };
    messages.push(m);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          streams.push(c);
          c.enqueue(encoder.encode(sse("owner-message", { message: m }) + sse("text", { text: "Half" })));
        },
      }),
    );
  }
  if (url.endsWith("/messages")) return json(200, { messages: url.includes(`/${first.id}/`) ? messages : [] });
  if (url === `/api/sessions/${first.id}`) return json(200, first);
  if (url === `/api/sessions/${other.id}`) return json(200, other);
  if (method === "DELETE") {
    messages = messages.filter((m) => !url.endsWith(m.id));
    return json(200, {});
  }
  return json(404, { error: { code: "not-found", message: "no", retryable: false } });
}

beforeEach(() => {
  sessionStorage.clear();
  clearDrafts();
  busy = false;
  down = false;
  messages = [];
  posts = [];
  streams = [];
  instead = () => undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const ticks = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
async function go(hash: string) {
  act(() => {
    location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
  await ticks();
}
async function open(hash: string) {
  location.hash = hash;
  const client = createHubClient(hub, { token: () => "tok" });
  act(() => root.render(createElement(App, { client, tokens: { get: () => "tok", set() {}, clear() {} } })));
  await ticks();
}
const refresh = async () => {
  act(() => void window.dispatchEvent(new Event("online")));
  await ticks();
};
const CHAT = `#session/${first.id}`;
const hint = () => host.querySelector(".nova-composer-hint")!.textContent!;
const feedback = () => host.querySelector(".nova-composer-feedback")?.textContent ?? "";
const field = () => host.querySelector<HTMLTextAreaElement>("textarea[name=message]")!;
const page = () => host.querySelector("main")!.textContent!;
async function send(text: string) {
  act(() => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await ticks();
}

describe("1: a seat that is busy is never called ready", () => {
  it("the composer, the session list, the seat page and Start a session all say it is busy", async () => {
    busy = true;
    await open(CHAT);
    expect(hint()).toContain(BUSY);
    await go("#sessions");
    expect(page()).not.toContain("Ready");
    for (const hash of [`${CHAT}/seat`, "#new"]) {
      await go(hash);
      await act(async () => new Promise((r) => setTimeout(r, 250)));
      await ticks();
      expect(page()).toContain(BUSY);
      expect(page()).not.toContain("Ready");
    }
    expect(seatOptions({ pick: null, seats: [{ ...seat, busy }], seatChoice: "", seatPick: null })[1]!.status).toEqual({ status: "live", words: BUSY });
  });

  it("under its own reply streaming in the session says Replying; its seat is busy everywhere else at once", async () => {
    await open(CHAT);
    expect(hint()).toContain("Ready");
    await send("a question");
    expect(hint()).toMatch(/ · Replying$/);
    await go(`#session/${other.id}`);
    expect(hint()).toContain(BUSY);
  });

  it("Send keeps the text, says why, and nothing goes out; once the seat is free the line goes and Send sends", async () => {
    await open(CHAT);
    busy = true; // since the last refresh: the screen still says Ready
    await send("don't lose this");
    expect(posts).toEqual([]);
    expect(field().value).toBe("don't lose this");
    expect(feedback()).toBe("Not sent — Claude (subscription) is busy answering a message. Send it when that's done.");
    expect(hint()).toContain(BUSY);
    busy = false;
    await refresh();
    expect(feedback()).toBe("");
    expect(hint()).toContain("Ready");
    await send("don't lose this");
    expect(posts).toEqual(["don't lose this"]);
    expect(field().value).toBe("");
  });

  it("what the screen last knew never blocks a Send: the hub is asked", async () => {
    busy = true;
    await open(CHAT);
    busy = false;
    await send("free by now");
    expect(posts).toEqual(["free by now"]);
  });

  it("the hub can't say: sent, the hub has the last word", async () => {
    busy = true;
    await open(CHAT);
    instead = (url) => (url === "/api/seats" ? Promise.resolve(json(500, { error: { code: "internal", message: "x", retryable: false } })) : undefined);
    await send("anyway");
    expect(posts).toEqual(["anyway"]);
  });

  it("it never answers: sent after a moment", async () => {
    await open(CHAT);
    instead = (url, method) => (method === "GET" && url === `/api/sessions/${first.id}` ? new Promise(() => {}) : undefined);
    await send("patience");
    expect(posts).toEqual([]);
    await act(async () => new Promise((r) => setTimeout(r, 3100)));
    await ticks();
    expect(posts).toEqual(["patience"]);
  }, 10_000);

  it("busy with this session's own reply that nobody hears any more: sent (the hub ends that one)", async () => {
    busy = true;
    messages = [{ ...ownerMessage, reply: { state: "running", unheard: true } }];
    await open(CHAT);
    await send("again, after a reload");
    expect(posts).toEqual(["again, after a reload"]);
  });

  it("but not while another tab hears it", async () => {
    busy = true;
    messages = [{ ...ownerMessage, reply: { state: "running" } }];
    await open(CHAT);
    await send("me too");
    expect(posts).toEqual([]);
  });

  it("busy and at its usage limit: sent, the hub moves the session", async () => {
    instead = (url) => (url === "/api/seats" ? Promise.resolve(json(200, { seats: [{ ...seat, busy: true, availability: { state: "usage-limited", until: "2099-01-01T00:00:00Z" } }], defaultSeat: null, pick: null })) : undefined);
    await open(CHAT);
    await send("to another seat");
    expect(posts).toEqual(["to another seat"]);
  });
});

describe("3: while the hub is down, the seat's condition is not known", () => {
  it("in the composer, on the seat page and on Start a session", async () => {
    await open(CHAT);
    down = true;
    await refresh();
    expect(hint()).toContain("Unknown: the hub is not answering");
    for (const hash of [`${CHAT}/seat`, "#new"]) {
      await go(hash);
      expect(page()).not.toContain("Ready");
      expect(page()).toContain("Unknown: the hub is not answering");
    }
  });
});

describe("3: Start a session, opened before the hub went down", () => {
  it("no longer says why the hub would pick a seat", async () => {
    await open("#new");
    await act(async () => new Promise((r) => setTimeout(r, 250)));
    await ticks();
    expect(page()).toContain(PICK.reason);
    down = true;
    await refresh();
    expect(page()).toContain("Unknown: the hub is not answering");
    expect(page()).not.toContain(PICK.reason);
  });
});

describe("4: a reply the owner deleted", () => {
  const reply: ChatMessage = { ...ownerMessage, id: "m-r", role: "agent", text: "An answer", inReplyTo: ownerMessage.id, createdAt: "2026-12-06T05:22:00.000Z" };
  it("its message says the reply was deleted: at once, and as the hub's list says it", async () => {
    messages = [ownerMessage, reply];
    await open(CHAT);
    const label = /^Delete/;
    const button = (within: Element, re: RegExp) => [...within.querySelectorAll("button")].find((b) => re.test(b.textContent ?? "") || re.test(b.getAttribute("aria-label") ?? ""))!;
    const nova = () => [...host.querySelectorAll(".nova-message")].find((m) => m.textContent!.includes("An answer"))!;
    await act(async () => button(nova(), label).click());
    await act(async () => button(nova(), label).click());
    await ticks();
    expect(nova()).toBeUndefined();
    expect(page()).toContain("Reply deleted");
    messages = [{ ...ownerMessage, reply: { state: "deleted" } }];
    await refresh();
    expect(page()).toContain("Reply deleted");
    expect(page()).not.toContain("no reply");
  });
});

describe("6: the hub's times are shown in this device's time, like every other", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const at = clock("2026-12-07T17:05:00Z", now);
  it("in every place the hub's words are shown", () => {
    expect(localTimes("free again at 2026-12-07 17:05 UTC.", now)).toBe(`free again at ${at}.`);
    expect(localTimes("free again at 2026-12-07T17:05:00.000Z.", now)).toBe(`free again at ${at}.`);
    expect(localTimes("on 2026-12-07, as you said", now)).toBe("on 2026-12-07, as you said");
    expect(failureWords({ code: "rate-limited", message: "It was at its limit, until 2026-12-07 17:05 UTC. Your message is saved.", retryable: true }, now.toISOString(), now)).toContain(`until ${at}.`);
    expect(moveWords({ seatHidden: false, from: "a", to: "b", reason: "Moved: free again at 2026-12-07 17:05 UTC." }, now)).toContain(`at ${at}.`);
    const considered = [{ seatId: seat.id, verdict: "skipped" as const, reason: "Skipped: it hit its usage limit and is free again at 2026-12-07 17:05 UTC." }];
    const o = seatOptions({ pick: { seatId: null, reason: "No seat: free again at 2026-12-07 17:05 UTC.", considered }, seats: [seat], seatChoice: "", seatPick: null }, now);
    expect(o.map((x) => x.detail)).toEqual([`No seat: free again at ${at}.`, `It hit its usage limit and is free again at ${at}.`]);
  });
  it("on the seat page and on Start a session", async () => {
    const reason = "Codex: free again at 2099-01-02 00:00 UTC.";
    instead = (url) => (url.startsWith("/api/seats?") ? Promise.resolve(json(200, { seats: [seat], defaultSeat: null, pick: { ...PICK, reason, considered: [{ seatId: "codex-sub", verdict: "skipped", reason }] } })) : undefined);
    const shown = clock("2099-01-02T00:00:00Z");
    for (const hash of [`${CHAT}/seat`, "#new"]) {
      if (hash === "#new") await go(hash);
      else await open(hash);
      await act(async () => new Promise((r) => setTimeout(r, 250)));
      await ticks();
      expect(page()).toContain(shown);
      expect(page()).not.toContain("UTC");
    }
  });
});

describe("7: focus stays on Start while it is asked for, and after the answer is lost", () => {
  it("the button is never disabled under the focus, and pressing it again meanwhile does nothing", async () => {
    let starts = 0;
    let lose!: (e: Error) => void;
    instead = (url, method) => (url === "/api/sessions" && method === "POST" ? (starts++, new Promise((_, no) => (lose = no))) : undefined);
    await open("#new");
    await act(async () => new Promise((r) => setTimeout(r, 250)));
    const project = host.querySelector<HTMLInputElement>("input[name=project]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(project, "nova");
      project.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await ticks();
    const start = [...host.querySelectorAll("button")].find((b) => b.textContent === "Start session")!;
    expect(start.disabled).toBe(false);
    act(() => start.focus());
    await act(async () => start.click());
    expect(start.textContent).toBe("Starting");
    expect([start.disabled, start.getAttribute("aria-disabled")]).toEqual([false, "true"]);
    await act(async () => start.click());
    expect(starts).toBe(1);
    down = true;
    await act(async () => lose(new TypeError("network error")));
    await ticks();
    expect(start.disabled).toBe(false);
    expect(document.activeElement).toBe(start);
  });
});
