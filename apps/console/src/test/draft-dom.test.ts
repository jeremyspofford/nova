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
import type { ChatStreamEvent } from "../wire.ts";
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

function fakeClient(reply: Reply): HubClient {
  const notUsed = () => Promise.reject(new Error("not used"));
  return {
    health: notUsed,
    checkToken: notUsed,
    seats: notUsed,
    sessions: notUsed,
    session: notUsed,
    createSession: notUsed,
    messages: notUsed,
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
  const [conv, setConv] = useState(emptyConversation());
  return createElement(ChatView, {
    session: { ...session, id: `s-draft-${seq}` },
    seat: seats[0],
    seats,
    conversation: conv,
    loading: false,
    loadProblem: null,
    hubOffline: false,
    actionProblem: null,
    onSend: (text: string) => sendMessage(client, "s-1", text, { onEvent: (e) => setConv((c) => applyChatEvent(c, e)), onLive: () => {}, onProblem: () => {}, afterSend: () => {} }),
    onDelete: async () => {},
    onBack: () => {},
    onNew: () => {},
    onSeat: () => {},
    onRetry: () => {},
    now: new Date("2026-12-06T05:30:00.000Z"),
  });
}

const TEXT = "What changed on the hub today?";
async function sendThrough(reply: Reply) {
  seq++;
  act(() => root.render(createElement(Harness, { client: fakeClient(reply) })));
  const field = host.querySelector("textarea")!;
  act(() => {
    field.value = TEXT;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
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
