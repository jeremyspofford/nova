// @vitest-environment happy-dom
// The owner's text survives every failure. Drives the real ChatView (and its
// real Composer) with the real send path (send.ts) against a fake hub, and
// checks the field and the conversation after each way a send can go wrong:
// - refused before storing (503 unreadable, 409 location changed, 403,
//   429 rate-limited, 401, hub down, the stream cut before storing): the
//   text stays in the field, "Not sent" says why;
// - stored, then no reply (503-style no seat, seat-changed then a usage
//   limit with no seat to take it, the location conflict, the stream cut):
//   the text is the stored message, in the conversation, marked "Saved ·
//   nothing answered", and the failure is shown in the hub's words.
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HubRequestError } from "../api.ts";
import type { HubClient, HubProblem } from "../api.ts";
import { applyChatEvent, emptyConversation } from "../conversation.ts";
import { ChatView } from "../screens.tsx";
import { sendMessage } from "../send.ts";
import type { ChatMessage, ChatStreamEvent } from "../wire.ts";
import { LOCATION_CHANGED, MOVED, NO_SEAT, ownerMessage, seats, session } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

type Reply = { refuse: HubProblem } | { events: ChatStreamEvent[]; cutBeforeEnd?: boolean };
/** What GET messages answers after a cut: the list, or a refusal (the hub went down). */
type AfterCut = ChatMessage[] | HubProblem;

function fakeClient(reply: Reply, afterCut: AfterCut = []): HubClient {
  const notUsed = () => Promise.reject(new Error("not used"));
  return {
    health: notUsed,
    checkToken: notUsed,
    seats: notUsed,
    sessions: notUsed,
    session: notUsed,
    createSession: notUsed,
    async messages() {
      if (!Array.isArray(afterCut)) throw new HubRequestError(afterCut);
      return afterCut;
    },
    deleteMessage: notUsed,
    async send() {
      if ("refuse" in reply) throw new HubRequestError(reply.refuse);
      return (async function* () {
        for (const e of reply.events) yield e;
        if (reply.cutBeforeEnd) throw new HubRequestError({ kind: "offline" });
      })();
    },
  };
}

let seq = 0;
function Harness({ client }: { client: HubClient }) {
  const [conv, setConv] = useState(emptyConversation([earlier]));
  return createElement(ChatView, {
    session: { ...session, id: `s-draft-${seq}` },
    seat: seats[0],
    seats,
    conversation: conv,
    loading: false,
    loadProblem: null,
    hubOffline: false,
    actionProblem: null,
    onSend: (text: string) => sendMessage(client, "s-1", text, { onEvent: (e) => setConv((c) => applyChatEvent(c, e)), onLive: () => {}, onProblem: () => {}, afterSend: () => {}, knownIds: () => conv.messages.map((m) => m.id) }),
    onDelete: async () => {},
    onBack: () => {},
    onNew: () => {},
    onSeat: () => {},
    onRetry: () => {},
    now: new Date("2026-12-06T05:30:00.000Z"),
  });
}

const TEXT = "What changed on the hub today?";
/** Already in the conversation before the send: the same words, sent earlier. Not the message a cut send stored. */
const earlier: ChatMessage = { ...ownerMessage, id: "m-earlier", text: TEXT, createdAt: "2026-12-06T05:10:00.000Z" };
async function sendThrough(reply: Reply, afterCut: AfterCut = []) {
  seq++;
  act(() => root.render(createElement(Harness, { client: fakeClient(reply, afterCut) })));
  const field = host.querySelector("textarea")!;
  act(() => {
    field.value = TEXT;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return { field: host.querySelector("textarea")!.value, feedback: host.querySelector(".nova-composer-feedback")?.textContent ?? null, page: host.textContent ?? "" };
}

const hubError = (status: number, code: string, message: string): Reply => ({ refuse: { kind: "error", status, error: { code, message, retryable: false } } });
const stored = { type: "owner-message" as const, message: { ...ownerMessage, text: TEXT } };
const fail = (code: string, message: string) => ({ type: "error" as const, error: { code, message, retryable: false } });

describe("refused before the hub stored it: the text stays in the field", () => {
  const cases: [string, Reply, string][] = [
    ["503 a message file unreadable", hubError(503, "unavailable", "a message in this session could not be read (EACCES); the list is not shown with a gap in it"), "could not be read"],
    ["409 seat location changed", hubError(409, "conflict", LOCATION_CHANGED), "Start a new session to go on"],
    ["403 outside the namespaces", hubError(403, "permission-denied", 'namespace "client/acme" is outside what you may reach'), "outside what you may reach"],
    ["429 rate-limited", hubError(429, "rate-limited", "Too many messages; try again in a minute."), "try again in a minute"],
    ["401 signed out", { refuse: { kind: "signed-out", message: "Sign-in required." } }, "Sign in again"],
    ["the hub is down", { refuse: { kind: "offline" } }, "the hub is not answering"],
    ["an error before the message was stored", { events: [fail("unavailable", NO_SEAT)] }, "No model seat is connected yet"],
    ["the stream cut before the message was stored", { events: [], cutBeforeEnd: true }, "the hub is not answering"],
  ];
  for (const [name, reply, words] of cases) {
    it(name, async () => {
      const r = await sendThrough(reply);
      expect(r.field).toBe(TEXT);
      expect(r.feedback).toContain("Not sent");
      expect(r.feedback).toContain(words);
    });
  }
});

describe("stored, then no reply: the text is the saved message, and the failure is said", () => {
  const cases: [string, ChatStreamEvent[], string][] = [
    ["no seat connected", [stored, fail("unavailable", NO_SEAT)], NO_SEAT],
    [
      "the seat moved, then the new seat was usage-limited too",
      [stored, { type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } }, fail("rate-limited", "Qwen (local) hit its usage limit. Your message is saved. No other seat can take this session right now.")],
      "No other seat can take this session right now",
    ],
    ["the seat's location changed (conflict)", [stored, fail("conflict", LOCATION_CHANGED)], LOCATION_CHANGED],
    ["the stream cut after storing", [stored, fail("unavailable", "The connection to the hub closed before the reply finished. Your message is saved; no reply was stored.")], "Your message is saved"],
  ];
  for (const [name, events, words] of cases) {
    it(name, async () => {
      const r = await sendThrough({ events });
      expect(r.feedback).toBeNull();
      expect(r.page).toContain(TEXT);
      expect(r.page).toContain("Saved · nothing answered");
      expect(r.page).toContain(words);
    });
  }
  it("a seat move is said with the hub's reason", async () => {
    const r = await sendThrough({ events: [stored, { type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } }, fail("unavailable", NO_SEAT)] });
    expect(r.page).toContain(MOVED);
  });
});

describe("the stream cut before owner-message: the hub is asked whether it stored the message (review 1, 4)", () => {
  const cut: Reply = { events: [], cutBeforeEnd: true };
  const storedNow: ChatMessage = { ...ownerMessage, id: "m-new", text: TEXT, createdAt: "2026-12-06T05:29:00.000Z" };
  it("stored: shown as the saved message, nothing answered; no resend asked for", async () => {
    const r = await sendThrough(cut, [earlier, storedNow]);
    expect(r.feedback).toBeNull();
    expect(r.field).toBe("");
    expect(r.page).toContain("Saved · nothing answered");
    expect(r.page).toContain("Your message is saved");
    expect(host.querySelectorAll(".nova-message").length).toBe(2);
  });
  it("not stored (only the earlier one with the same words): not sent, the text kept", async () => {
    const r = await sendThrough(cut, [earlier]);
    expect(r.field).toBe(TEXT);
    expect(r.feedback).toContain("Not sent");
    expect(r.page).not.toContain("Saved · nothing answered");
  });
  it("the hub can't be asked: says it may have been saved, the text kept, and no blind resend", async () => {
    const r = await sendThrough(cut, { kind: "offline" });
    expect(r.field).toBe(TEXT);
    expect(r.feedback).toContain("may have been saved");
    expect(r.feedback).not.toContain("send it again once");
  });
});

describe("a 401 refusal is marked, so signing in again can take the line away (review 1, 5)", () => {
  it("the result names the cause", async () => {
    const r = await sendMessage(fakeClient({ refuse: { kind: "signed-out", message: "Sign-in required." } }), "s-1", TEXT, { onEvent: () => {}, onLive: () => {}, onProblem: () => {}, afterSend: () => {} });
    expect(r).toMatchObject({ cause: "signed-out" });
  });
});
