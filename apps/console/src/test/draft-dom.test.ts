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
import { HubRequestError, NO_CONFIRMATION } from "../api.ts";
import type { HubClient, HubProblem } from "../api.ts";
import { applyChatEvent, emptyConversation } from "../conversation.ts";
import { ChatView } from "../screens.tsx";
import { sendMessage } from "../send.ts";
import type { ChatMessage, ChatStreamEvent } from "../wire.ts";
import { LOCATION_CHANGED, MOVED, NO_SEAT, noRuns, ownerMessage, seats, session } from "./fixtures.ts";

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

/** cutBeforeEnd: the stream breaks (offline), or ends with this problem (an empty 200: NO_CONFIRMATION). */
type Reply = { refuse: HubProblem } | { events: ChatStreamEvent[]; cutBeforeEnd?: true | HubProblem };
/** What GET messages answers after a cut: the list, or a refusal (the hub went down). */
type AfterCut = ChatMessage[] | HubProblem;

/** How many times the fake hub was asked for the messages (the saved-message check). */
let asked = 0;
function fakeClient(reply: Reply, afterCut: AfterCut = []): HubClient {
  let sent: string | undefined;
  const notUsed = () => Promise.reject(new Error("not used"));
  return {
    ...noRuns,
    health: notUsed,
    checkToken: notUsed,
    seats: notUsed,
    sessions: notUsed,
    session: notUsed,
    createSession: notUsed,
    async messages() {
      asked++;
      if (!Array.isArray(afterCut)) throw new HubRequestError(afterCut);
      // The message stored for this send carries its id back, as the hub's list does.
      return afterCut.map((m) => (m.id === "m-new" ? { ...m, sendId: sent! } : m));
    },
    deleteMessage: notUsed,
    stopReply: notUsed,
    async send(_id, _text, sendId) {
      sent = sendId;
      if ("refuse" in reply) throw new HubRequestError(reply.refuse);
      return (async function* () {
        for (const e of reply.events) yield e;
        if (reply.cutBeforeEnd) throw new HubRequestError(reply.cutBeforeEnd === true ? { kind: "offline" } : reply.cutBeforeEnd);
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
/** Already in the conversation before the send: the same words, sent earlier. Not the message a cut send stored. */
const earlier: ChatMessage = { ...ownerMessage, id: "m-earlier", text: TEXT, createdAt: "2026-12-06T05:10:00.000Z" };
async function sendThrough(reply: Reply, afterCut: AfterCut = []) {
  seq++;
  asked = 0;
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
    ["409 seat location changed", hubError(409, "conflict", LOCATION_CHANGED), "so nothing was sent"],
    ["403 outside the namespaces", hubError(403, "permission-denied", 'namespace "client/acme" is outside what you may reach'), "outside what you may reach"],
    ["429 rate-limited", hubError(429, "rate-limited", "Too many messages; try again in a minute."), "try again in a minute"],
    ["401 signed out", { refuse: { kind: "signed-out", message: "Sign-in required." } }, "Sign in again"],
    ["the hub is down (asked, nothing stored)", { refuse: { kind: "offline" } }, "isn't among the saved messages"],
    ["an error before the message was stored", { events: [fail("unavailable", NO_SEAT)] }, "the hub had no connection to"],
    ["the stream cut before the message was stored", { events: [], cutBeforeEnd: true }, "isn't among the saved messages"],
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
      [stored, { type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } }, fail("rate-limited", "Qwen (local) hit its usage limit. Your message is saved. No other seat could take this session then.")],
      "No other seat could take this session then",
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
  it("stored: shown as the saved message, no reply stored yet; no resend asked for", async () => {
    const r = await sendThrough(cut, [earlier, storedNow]);
    expect(r.feedback).toBeNull();
    expect(r.field).toBe("");
    expect(r.page).toContain("Saved · no reply yet");
    expect(r.page).toContain("Your message is saved");
    expect(host.querySelectorAll(".nova-message").length).toBe(2);
  });
  it("not stored (only the earlier one with the same words): not sent, the text kept", async () => {
    const r = await sendThrough(cut, [earlier]);
    expect(r.field).toBe(TEXT);
    expect(r.feedback).toContain("Not sent");
    expect(r.page).not.toContain("Saved · nothing answered");
  });
  it("the hub can't be asked: says it may already be saved, the text kept, and no blind resend", async () => {
    const r = await sendThrough(cut, { kind: "offline" });
    expect(r.field).toBe(TEXT);
    expect(r.feedback).toContain("may already be saved");
    expect(r.feedback).not.toContain("send it again once");
  });
});

describe("a 401 refusal is marked, so signing in again can take the line away (review 1, 5)", () => {
  it("the result names the cause", async () => {
    const r = await sendMessage(fakeClient({ refuse: { kind: "signed-out", message: "Sign-in required." } }), "s-1", TEXT, { onEvent: () => {}, onLive: () => {}, onProblem: () => {}, afterSend: () => {} });
    expect(r).toMatchObject({ cause: "signed-out" });
  });
});

describe("a failure after the request may have reached the hub: asked before saying Not sent (review 2, B1)", () => {
  const storedNow: ChatMessage = { ...ownerMessage, id: "m-new", text: TEXT, createdAt: "2026-12-06T05:29:00.000Z" };
  const maybeReached: [string, Reply][] = [
    ["a connection reset after the request went out", { refuse: { kind: "offline" } }],
    ["a 502 from a proxy (no hub words)", { refuse: { kind: "offline" } }],
    ["a 504 from a proxy with its own body", hubError(504, "upstream-error", "The hub answered 504 without saying why.")],
    ["a 500 from the hub", hubError(500, "internal", "Something failed inside the hub.")],
    ["a 503 from the hub", hubError(503, "unavailable", "a message in this session could not be read (EACCES)")],
    ["a 200 with no reply stream", hubError(200, "upstream-error", "The hub accepted the message but sent no reply stream.")],
    ["an empty 200 stream", { events: [], cutBeforeEnd: NO_CONFIRMATION }],
  ];
  for (const [name, reply] of maybeReached) {
    describe(name, () => {
      it("stored: shown as the saved message; the field is empty; never 'Not sent'", async () => {
        const r = await sendThrough(reply, [earlier, storedNow]);
        expect(asked).toBe(1);
        expect(r.feedback).toBeNull();
        expect(r.field).toBe("");
        expect(r.page).toContain("Saved · no reply yet");
      });
      it("not stored: Not sent, the text kept", async () => {
        const r = await sendThrough(reply, [earlier]);
        expect(asked).toBe(1);
        expect(r.field).toBe(TEXT);
        expect(r.feedback).toContain("Not sent");
      });
      it("the hub can't be asked: 'may already be saved, check before sending again', never 'Not sent', the text kept", async () => {
        const r = await sendThrough(reply, { kind: "offline" });
        expect(r.field).toBe(TEXT);
        expect(r.feedback).not.toContain("Not sent");
        expect(r.feedback).toContain("may already be saved");
        expect(r.feedback).toMatch(/before sending it again/);
      });
    });
  }
  it("an empty 200 is not called 'the hub is not answering' (it answered)", async () => {
    const r = await sendThrough({ events: [], cutBeforeEnd: NO_CONFIRMATION }, [earlier]);
    expect(r.feedback).not.toContain("not answering");
    expect(r.feedback).toContain("didn't confirm");
  });

  const refusals: [string, Reply][] = [
    ["400 bad input", hubError(400, "invalid-input", "text must be a string")],
    ["401 signed out", { refuse: { kind: "signed-out", message: "Sign-in required." } }],
    ["403 outside the namespaces", hubError(403, "permission-denied", "outside what you may reach")],
    ["409 location changed", hubError(409, "conflict", LOCATION_CHANGED)],
    ["415 wrong content type", hubError(415, "invalid-input", "the body must be JSON")],
    ["the connection refused before the request was sent", { refuse: { kind: "offline", notReached: true } }],
  ];
  for (const [name, reply] of refusals) {
    it(`${name}: proven not stored, Not sent without asking`, async () => {
      const r = await sendThrough(reply, [earlier, storedNow]);
      expect(asked).toBe(0);
      expect(r.field).toBe(TEXT);
      expect(r.feedback).toContain("Not sent");
    });
  }
});
