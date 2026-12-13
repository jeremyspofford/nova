// @vitest-environment happy-dom
// Stopping a reply, and replies as formatted text: the whole App on a fake
// hub, through the real HubClient.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../App.tsx";
import { createHubClient } from "../api.ts";
import type { ChatMessage } from "../wire.ts";
import { encoder, seats, session, sse } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const STOPPED = { code: "unavailable", message: "The reply was stopped.", retryable: true };

let messages: ChatMessage[];
let down: boolean;
let stops: string[];
let onStop: (mid: string) => Response | Promise<Response>;
let onSeats: () => Promise<void>;
let onPost: (() => Promise<void>) | null;
let posts: number;
let say: (event: string, data: unknown) => void;
let host: HTMLDivElement;
let root: Root;

const add = (id: string, role: "owner" | "agent", text: string, extra: Partial<ChatMessage> = {}) => {
  const m: ChatMessage = { id, sessionId: session.id, role, text, createdAt: new Date(Date.UTC(2026, 11, 6, 6, 0, messages.length)).toISOString(), ...extra };
  messages.push(m);
  return m;
};
const set = (id: string, reply: ChatMessage["reply"]) => {
  messages = messages.map((m) => (m.id === id ? { ...m, ...(reply ? { reply } : {}) } : m));
};

async function hub(url: string, init?: RequestInit): Promise<Response> {
  if (down) throw new TypeError("network error");
  if (url === "/health") return json(200, { status: "healthy", version: "test" });
  if (url === "/api/sessions") return json(200, { sessions: [session], unreadable: 0 });
  if (url === `/api/sessions/${session.id}`) return json(200, session);
  if (url.startsWith("/api/seats")) {
    await onSeats();
    return json(200, { seats: seats.map((s) => ({ ...s, connected: true })), defaultSeat: "claude-sub", pick: null });
  }
  const stop = /\/messages\/([^/]+)\/stop$/.exec(url);
  if (stop && init?.method === "POST") {
    stops.push(stop[1]!);
    return onStop(stop[1]!);
  }
  if (init?.method === "POST") {
    posts++;
    const { text, sendId } = JSON.parse(String(init.body)) as { text: string; sendId: string };
    await onPost?.();
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (x) => void (c = x) });
    say = (event, data) => c.enqueue(encoder.encode(sse(event, data)));
    say("owner-message", { message: add(`o-${posts}`, "owner", text, { sendId }) });
    return new Response(body, { status: 200 });
  }
  return json(200, { messages });
}

const wait = (ms: number) => act(async () => new Promise((r) => setTimeout(r, ms)));
const settle = async () => {
  for (let i = 0; i < 8; i++) await wait(0);
};
const drawn = () => wait(120);
const page = () => host.textContent!;
const field = () => host.querySelector<HTMLTextAreaElement>("textarea[name=message]")!;
const stopButton = () => host.querySelector<HTMLButtonElement>('.nova-composer button[aria-label^="Stop"]');
const sendButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
const type = (text: string) =>
  act(() => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (b: HTMLElement) => act(async () => b.click());
async function open() {
  const tokens = { get: () => "tok", set: () => {}, clear: () => {} };
  act(() => root.render(createElement(App, { client: createHubClient(hub, { token: () => "tok" }), tokens })));
  await settle();
}
async function ask(text = "Tell me a story") {
  type(text);
  await press(sendButton());
  await settle();
}

beforeEach(() => {
  sessionStorage.clear();
  messages = [];
  down = false;
  stops = [];
  posts = 0;
  onStop = (mid) => {
    set(mid, { state: "stopped" });
    say("error", { error: STOPPED, stopped: true });
    return json(200, { state: "stopped" });
  };
  onSeats = async () => {};
  onPost = null;
  location.hash = `#session/${session.id}`;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("stopping a reply", () => {
  it("part-way: the part stays, marked as stopped and not saved; nothing looks like a failure; the draft is untouched", async () => {
    await open();
    expect(stopButton()).toBeNull();
    await ask();
    say("text", { text: "Once **upon** a" });
    await drawn();
    type("my next message");
    await press(stopButton()!);
    await settle();
    expect(stops).toEqual(["o-1"]);
    expect(stopButton()).toBeNull();
    const [, part] = [...host.querySelectorAll(".nova-message")];
    expect(part!.querySelector(".nova-message-body")!.innerHTML).toContain("<strong>");
    expect(part!.querySelector(".nova-message-note")!.textContent).toBe("Stopped · not saved, gone on reload");
    expect(page()).toContain("Saved · reply stopped");
    expect(page()).not.toContain("got no answer");
    expect(field().value).toBe("my next message");
    await press(sendButton());
    await settle();
    expect(posts).toBe(2);
    expect(stopButton()!.getAttribute("aria-label")).toBe("Stop the reply");
  });

  it("part-way, its unfinished end is not drawn as finished: no empty item at its end", async () => {
    await open();
    await ask();
    say("text", { text: "See https://docs.example.com/a and:\n\n- one\n- " });
    await drawn();
    await press(stopButton()!);
    await settle();
    const [, part] = [...host.querySelectorAll(".nova-message")];
    expect(part!.querySelector(".nova-message-note")!.textContent).toBe("Stopped · not saved, gone on reload");
    const body = part!.querySelector(".nova-message-body")!;
    expect([...body.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["one"]);
    expect(body.querySelectorAll("a")).toHaveLength(1);
  });

  it("before the first word", async () => {
    await open();
    await ask();
    await press(stopButton()!);
    await settle();
    expect([stopButton(), host.querySelectorAll(".nova-message").length]).toEqual([null, 1]);
    expect(page()).toContain("Saved · reply stopped");
  });

  it("pressed twice is one stop, and it says it is stopping until the hub answers", async () => {
    await open();
    await ask();
    let go!: () => void;
    const now = onStop;
    onStop = async (m) => (await new Promise<void>((r) => (go = r)), now(m));
    await press(stopButton()!);
    await press(stopButton()!);
    expect(stopButton()!.getAttribute("aria-label")).toBe("Stopping the reply");
    expect(page()).toContain("Stopping");
    go();
    await settle();
    expect(stops).toEqual(["o-1"]);
    expect(stopButton()).toBeNull();
  });

  it("as the reply finishes: the whole reply is kept", async () => {
    await open();
    await ask();
    onStop = () => {
      say("reply", { message: add("a-1", "agent", "The end.", { inReplyTo: "o-1" }) });
      return json(200, { state: "finished" });
    };
    say("text", { text: "The" });
    await drawn();
    const row = host.querySelectorAll(".nova-message")[1];
    await press(stopButton()!);
    await settle();
    expect(page()).toContain("The end.");
    expect(page()).not.toContain("topped");
    // The same element from its first word to the stored reply: a selection in it stays.
    expect(host.querySelectorAll(".nova-message")[1]).toBe(row);
  });

  it("a double press on Send stops nothing, and one on Stop sends nothing", async () => {
    await open();
    type("Hello");
    const send = sendButton();
    await act(async () => (send.click(), send.click()));
    await settle();
    expect(sendButton()).toBe(send);
    await press(send);
    expect([stops, posts]).toEqual([[], 1]);
    type("draft");
    const stop = stopButton()!;
    await act(async () => (stop.click(), stop.click()));
    await settle();
    await press(stop);
    expect([stops, posts, field().value]).toEqual([["o-1"], 1, "draft"]);
  });

  it("the hub away: not known, not 'stopped'; once it is back, Stop again or how it ended", async () => {
    await open();
    await ask();
    down = true;
    await press(stopButton()!);
    await settle();
    expect(page()).toContain("it isn't known whether the reply stopped");
    expect(page()).not.toContain("Saved · reply stopped");
    set("o-1", { state: "running" });
    down = false;
    act(() => void dispatchEvent(new Event("online")));
    await settle();
    expect(page()).not.toContain("isn't known");
    expect(page()).toContain("Not stopped: the connection to the hub broke first.");
    await press(stopButton()!);
    await settle();
    expect(page()).toContain("Saved · reply stopped");
    expect(page()).not.toContain("Not stopped");
  });

  it("refused: in the hub's words", async () => {
    await open();
    await ask();
    set("o-1", { state: "running" });
    onStop = () => json(403, { error: { code: "permission-denied", message: "This session is not yours.", retryable: false } });
    await press(stopButton()!);
    await settle();
    expect(page()).toContain("Not stopped: This session is not yours.");
    expect(stopButton()).not.toBeNull();
  });

  it("after a reload, or from a second tab: the reply the hub is writing", async () => {
    add("o-9", "owner", "Hi", { reply: { state: "running" } });
    onStop = (mid) => (set(mid, { state: "stopped" }), json(200, { state: "stopped" }));
    await open();
    expect(page()).toContain("Saved · replying");
    await press(stopButton()!);
    await settle();
    expect(stops).toEqual(["o-9"]);
    expect(page()).toContain("Saved · reply stopped");
    expect(stopButton()).toBeNull();
  });

  it("stopped from another tab: this one shows it, though its own stream says nothing more", async () => {
    await open();
    await ask();
    say("text", { text: "Once" });
    await drawn();
    set("o-1", { state: "stopped" });
    act(() => void dispatchEvent(new Event("online")));
    await settle();
    expect(page()).toContain("Stopped · not saved, gone on reload");
    expect(stopButton()).toBeNull();
  });

  it("a Send that takes long can be stopped before it goes out: nothing is sent, the text stays", async () => {
    await open();
    onSeats = () => new Promise(() => {});
    await ask("slow");
    expect(stopButton()).toBeNull();
    await wait(1050);
    await press(stopButton()!);
    await settle();
    expect(page()).toContain("Not sent — you stopped it before it went out.");
    expect([posts, field().value, stopButton()]).toEqual([0, "slow", null]);
  });

  it("a Send already on its way: its reply is stopped as soon as the hub has the message", async () => {
    await open();
    let go!: () => void;
    onPost = () => new Promise<void>((r) => (go = r));
    await ask("slow");
    await wait(1050);
    await press(stopButton()!);
    expect([stops, stopButton()!.getAttribute("aria-label")]).toEqual([[], "Stopping the reply"]);
    go();
    await settle();
    expect(stops).toEqual(["o-1"]);
    expect(page()).toContain("Saved · reply stopped");
    expect(field().value).toBe("");
  });
});

describe("a reply's text", () => {
  it("Nova's is formatted; the owner's stays as typed", async () => {
    add("o-1", "owner", "**not bold** <b>x</b>");
    add("a-1", "agent", "**bold** <b>x</b>\n\n- one", { inReplyTo: "o-1" });
    await open();
    const [mine, hers] = [...host.querySelectorAll(".nova-message-body")];
    expect(mine!.innerHTML).toBe("<p>**not bold** &lt;b&gt;x&lt;/b&gt;</p>");
    expect(hers!.querySelector("strong")!.textContent).toBe("bold");
    expect(hers!.querySelector("li")!.textContent).toBe("one");
    expect(hers!.querySelector("b")).toBeNull();
  });
});
