// The designed states, rendered as the console renders them.
import { createElement } from "react";
import type { ComponentProps, FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyChatEvent, emptyConversation } from "../conversation.ts";
import { ChatView, NewSessionView, notSentReason, SeatView, SessionsView, SignInView } from "../screens.tsx";
import { sessionGroups } from "../view.ts";
import { hiddenSession, LOCATION_CHANGED, MOVED, NO_SEAT, ownerMessage, seats, session } from "./fixtures.ts";

const now = new Date("2026-12-06T05:30:00.000Z");
const noop = () => {};
const render = <P extends object>(c: FunctionComponent<P>, props: P) => renderToStaticMarkup(createElement(c, props));
// Text as a reader sees it (React escapes apostrophes and splits text nodes).
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

describe("Sessions states", () => {
  const base: ComponentProps<typeof SessionsView> = { groups: [], loading: false, problem: null, hasData: true, onOpen: noop, onNew: noop, onRetry: noop };
  it("loading", () => {
    expect(text(render(SessionsView, { ...base, loading: true, hasData: false }))).toContain("Loading sessions");
  });
  it("empty: no sessions yet, with a way to start one", () => {
    const t = text(render(SessionsView, base));
    expect(t).toContain("No sessions yet");
    expect(t).toContain("Start a session");
  });
  it("hub offline with nothing loaded: a designed error, not a blank page", () => {
    const t = text(render(SessionsView, { ...base, problem: { kind: "offline" }, hasData: false }));
    expect(t).toContain("The hub is not answering");
    expect(t).toContain("Try again");
  });
  it("hub offline with a list: the last known list, said so, statuses unknown", () => {
    const groups = sessionGroups([session], seats, { offline: true, now });
    const html = render(SessionsView, { ...base, groups, problem: { kind: "offline" } });
    expect(text(html)).toContain("This is the last list this device saw");
    expect(html).toContain('aria-label="Unknown: the hub is not answering"');
    expect(html).toContain("Claude (subscription)");
  });
  it("signed out (401): says what happened and how to get in", () => {
    const t = text(render(SessionsView, { ...base, problem: { kind: "signed-out", message: "Sign-in required." }, hasData: false }));
    expect(t).toContain("The hub didn't let this device in");
    expect(t).toContain("Sign in again");
  });
  it("offers sign-out when signed in", () => {
    expect(render(SessionsView, { ...base, onSignOut: noop })).toContain('aria-label="Sign out of the hub"');
    expect(render(SessionsView, base)).not.toContain("Sign out");
  });
  it("ready: grouped by machine with quiet status", () => {
    const html = render(SessionsView, { ...base, groups: sessionGroups([session], seats, { now }) });
    expect(text(html)).toContain("1 session on 1 machine");
    expect(html).toContain('aria-label="Seat not connected"');
    expect(text(html)).toContain("No seat connected");
  });
});

describe("Chat states", () => {
  const base: ComponentProps<typeof ChatView> = {
    session,
    seat: seats[0],
    conversation: emptyConversation(),
    loading: false,
    loadProblem: null,
    hubOffline: false,
    actionProblem: null,
    onSend: () => "sent",
    onDelete: async () => {},
    onBack: noop,
    onNew: noop,
    onSeat: noop,
    onRetry: noop,
    now,
  };
  it("no seat connected: the hub's words as a notice, the owner's message still there, marked saved", () => {
    const conversation = [
      { type: "owner-message" as const, message: ownerMessage },
      { type: "error" as const, error: { code: "unavailable", message: NO_SEAT, retryable: false } },
    ].reduce((c, e) => applyChatEvent(c, e), emptyConversation());
    const html = render(ChatView, { ...base, conversation });
    const t = text(html);
    expect(t).toContain(NO_SEAT);
    expect(t).toContain("What changed on the hub today?");
    expect(t).toContain("Saved · nothing answered");
    expect(t).toContain("Why this seat");
    // What happened is not an alarm about now.
    expect(html).not.toMatch(/class="nova-notice" data-tone="critical"/);
    // every message timestamped
    expect(html).toMatch(/<time dateTime="2026-12-06T05:21:00.000Z">/);
  });
  it("the seat is quiet metadata: in the header line and the composer hint", () => {
    const t = text(render(ChatView, { ...base, conversation: emptyConversation([ownerMessage]) }));
    expect(t).toContain("beelink → Claude (subscription) → general · personal");
    expect(t).toContain("Claude (subscription) on beelink · personal · Seat not connected");
  });
  it("loading", () => {
    expect(text(render(ChatView, { ...base, loading: true }))).toContain("Opening this session");
  });
  it("empty: no messages yet, the composer still there", () => {
    const html = render(ChatView, base);
    expect(text(html)).toContain("No messages yet");
    expect(html).toContain("nova-composer");
  });
  it("hub offline: the messages stay, with a notice", () => {
    const t = text(render(ChatView, { ...base, hubOffline: true, conversation: emptyConversation([ownerMessage]) }));
    expect(t).toContain("The hub is not answering. Showing the messages this device already has");
    expect(t).toContain("What changed on the hub today?");
  });
  it("a send that never reached the hub: not sent (never queued), said with the text kept", () => {
    expect(notSentReason({ kind: "offline" })).toBe("the hub is not answering. Your text is still here; send it again once the hub is back.");
    expect(notSentReason({ kind: "signed-out", message: "x" })).toContain("Sign in again; your text is kept.");
    expect(notSentReason({ kind: "error", status: 400, error: { code: "invalid-input", message: "text is required", retryable: false } })).toBe("text is required. Your text is still here.");
  });
  it("a delete that did not happen is a notice", () => {
    expect(text(render(ChatView, { ...base, conversation: emptyConversation([ownerMessage]), actionProblem: { action: "delete", messageId: "m-1", problem: { kind: "offline" } } }))).toContain("Not deleted: the connection to the hub broke first.");
  });
  it("opening fails while signed out", () => {
    expect(text(render(ChatView, { ...base, loadProblem: { kind: "signed-out", message: "Sign-in required." } }))).toContain("The hub didn't let this device in");
  });
  it("no avatars: messages carry no images", () => {
    const html = render(ChatView, { ...base, conversation: emptyConversation([ownerMessage, { ...ownerMessage, id: "m-2", role: "agent", text: "Reply" }]) });
    const column = html.slice(html.indexOf("nova-message-list"));
    expect(column).not.toMatch(/<img/);
  });
});

describe("Sessions: chat API states", () => {
  const base: ComponentProps<typeof SessionsView> = { groups: sessionGroups([session], seats, { now }), loading: false, problem: null, hasData: true, onOpen: noop, onNew: noop, onRetry: noop };
  it("some sessions couldn't be read: counted, never a silent gap; the owner sees which", () => {
    const t = text(render(SessionsView, { ...base, unreadable: { count: 2, ids: ["s-7", "s-8"] } }));
    expect(t).toContain("2 sessions couldn't be read, so they aren't listed: s-7, s-8. The hub's log says why.");
    expect(t).toContain("Check again");
    expect(t).toContain("1 session on 1 machine");
  });
  it("one unreadable session for a reader who gets no ids, even with nothing else to list", () => {
    const t = text(render(SessionsView, { ...base, groups: [], unreadable: { count: 1, ids: [] } }));
    expect(t).toContain("1 session couldn't be read, so it isn't listed. The hub's log says why.");
    expect(t).toContain("No sessions yet");
  });
  it("no unreadable sessions: no notice", () => {
    expect(text(render(SessionsView, { ...base, unreadable: { count: 0, ids: [] } }))).not.toContain("couldn't be read");
  });
  it("empty with no seat connected: says a session can't start yet, and why is one tap away", () => {
    const t = text(render(SessionsView, { ...base, groups: [], noSeatConnected: true }));
    expect(t).toContain("No model is connected to the hub yet, so a session can't start right now.");
    expect(t).toContain("Start a session");
  });
  it("a hidden-seat session is listed without naming the seat or machine", () => {
    const html = render(SessionsView, { ...base, groups: sessionGroups([session, hiddenSession], seats, { now }) });
    expect(text(html)).toContain("A seat you can't see");
    expect(text(html)).toContain("Machines you can't see");
    expect(html).toContain('aria-label="Seat hidden from this device"');
  });
});

describe("Chat: chat API states", () => {
  const base: ComponentProps<typeof ChatView> = {
    session,
    seat: seats[0],
    seats,
    conversation: emptyConversation([ownerMessage]),
    loading: false,
    loadProblem: null,
    hubOffline: false,
    actionProblem: null,
    onSend: () => "sent",
    onDelete: async () => {},
    onBack: noop,
    onNew: noop,
    onSeat: noop,
    onRetry: noop,
    now,
  };
  const after = (...events: Parameters<typeof applyChatEvent>[1][]) => events.reduce((c, e) => applyChatEvent(c, e), emptyConversation());
  it("no seat connected, before sending: says nothing will answer, with why one tap away", () => {
    const t = text(render(ChatView, base));
    expect(t).toContain("No model is connected to Claude (subscription) yet. A message you send is saved, but nothing answers until one is.");
    expect(t).toContain("Why this seat");
  });
  it("a connected seat: no such notice", () => {
    expect(text(render(ChatView, { ...base, seat: { ...seats[0]!, connected: true } }))).not.toContain("No model is connected");
  });
  it("the seat moved: the hub's reason, then the new seat answers", () => {
    const reply = { ...ownerMessage, id: "m-2", role: "agent" as const, text: "Answered by Qwen." };
    const conversation = after({ type: "owner-message", message: ownerMessage }, { type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } }, { type: "reply", message: reply });
    const t = text(render(ChatView, { ...base, seat: { ...seats[2]!, connected: true }, session: { ...session, seatId: "local-qwen", machine: "dell", seatReason: MOVED }, conversation }));
    expect(t).toContain(MOVED);
    expect(t).toContain("Answered by Qwen.");
    expect(t).not.toContain("Saved · nothing answered");
  });
  it("the seat moved between seats this device can't see: said, naming neither", () => {
    const conversation = after({ type: "owner-message", message: ownerMessage }, { type: "seat-changed", move: { seatHidden: true } }, { type: "error", error: { code: "unavailable", message: NO_SEAT, retryable: false } });
    const t = text(render(ChatView, { ...base, conversation }));
    expect(t).toContain("This session moved to another seat: its seat hit its usage limit. The seats are not ones this device can see, so they aren't named.");
  });
  it("a hidden seat: no seat, machine or model named; the hub's neutral reason stands", () => {
    const html = render(ChatView, { ...base, session: hiddenSession, seat: undefined, conversation: emptyConversation([ownerMessage, { ...ownerMessage, id: "m-2", role: "agent", text: "From a hidden seat", provenance: { author: { kind: "agent", id: "hidden-seat" } } }]) });
    const t = text(html);
    expect(t).toContain("A seat you can't see → health · personal");
    expect(t).toContain("A seat you can't see · personal · Seat hidden from this device");
    expect(t).toContain("From a hidden seat");
    expect(t).not.toContain("beelink");
    expect(t).not.toContain("undefined");
    expect(html).toContain('placeholder="Message this session"');
  });
  it("the seat's location changed (conflict): the hub's words, and the way on is a new session", () => {
    const conversation = after({ type: "owner-message", message: ownerMessage }, { type: "error", error: { code: "conflict", message: LOCATION_CHANGED, retryable: false } });
    const t = text(render(ChatView, { ...base, session: { ...session, seatLocation: "local" }, conversation }));
    expect(t).toContain(LOCATION_CHANGED);
    expect(t).toContain("Start a new session");
    expect(t).toContain("Saved · nothing answered");
  });
  it("a message file the hub couldn't read: a designed error, not a list with a gap", () => {
    const t = text(render(ChatView, { ...base, loadProblem: { kind: "error", status: 503, error: { code: "unavailable", message: "a message in this session could not be read (EACCES); the list is not shown with a gap in it", retryable: true } } }));
    expect(t).toContain("This session's messages couldn't be read");
    expect(t).toContain("A message in this session could not be read (EACCES)");
    expect(t).toContain("Try again");
  });
});

describe("Seat page", () => {
  it("a hidden seat: says it can't be named, and where data goes", () => {
    const t = text(render(SeatView, { session: hiddenSession, seat: undefined, seats, pickNow: null, pickProblem: null, onBack: noop, onRetry: noop, now }));
    expect(t).toContain("This session is on a seat you cannot see.");
    expect(t).toContain("A seat you can't see: it isn't usable in the namespaces this device can reach");
    expect(t).toContain("Stays on your machines");
    expect(t).toContain("it never goes to a cloud seat");
  });
  it("a seat whose location changed since the session recorded it says so", () => {
    const t = text(render(SeatView, { session: { ...session, seatLocation: "local" }, seat: seats[0], seats, pickNow: null, pickProblem: null, onBack: noop, onRetry: noop, now }));
    expect(t).toContain("This seat ran on your own machines when the session recorded it and now runs in the cloud.");
  });
  it("a session can move seat on its own, at a usage limit", () => {
    const t = text(render(SeatView, { session, seat: seats[0], seats, pickNow: null, pickProblem: null, onBack: noop, onRetry: noop, now }));
    expect(t).toContain("when its seat hits its usage limit, the session moves to another seat");
  });
  it("shows why the seat was picked, the seat, and what Nova would pick now", () => {
    const pickNow = { seatId: "claude-sub", reason: "Claude (subscription) is the default seat and is available.", considered: [{ seatId: "codex-sub", verdict: "skipped" as const, reason: "At its usage limit." }] };
    const t = text(render(SeatView, { session, seat: seats[0], seats, pickNow, pickProblem: null, onBack: noop, onRetry: noop, now }));
    expect(t).toContain("Why this seat");
    expect(t).toContain(session.seatReason);
    expect(t).toContain("Leaves your machines (cloud)");
    expect(t).toContain("Codex (subscription) At its usage limit.");
  });
});

describe("New session", () => {
  const base: ComponentProps<typeof NewSessionView> = { namespace: "personal", project: "", onNamespace: noop, onProject: noop, pick: null, seats, seatChoice: "", onSeatChoice: noop, seatPick: null, problem: null, submitting: false, onSubmit: noop, onBack: noop };
  it("shows the picker's seat and reason before starting", () => {
    const t = text(render(NewSessionView, { ...base, pick: { seatId: "claude-sub", reason: "It is the default seat.", considered: [] } }));
    expect(t).toContain("Claude (subscription) on beelink");
    expect(t).toContain("It is the default seat.");
  });
  it("cannot start without a seat", () => {
    const html = render(NewSessionView, { ...base, pick: { seatId: null, reason: "No seat can take chat work.", considered: [] } });
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    expect(text(html)).toContain("No seat can take it");
  });
  it("no seat connected: said before starting, with the hub's reason under Seat", () => {
    const t = text(render(NewSessionView, { ...base, project: "general", noSeatConnected: true, pick: { seatId: null, reason: "No seat can take chat work in personal: Claude (subscription) is not connected yet.", considered: [] } }));
    expect(t).toContain("No model is connected to the hub yet, so a session can't start.");
    expect(t).toContain("Claude (subscription) is not connected yet.");
  });
  it("503 on start: the hub's honest reason, the fields kept", () => {
    const html = render(NewSessionView, { ...base, project: "general", noSeatConnected: true, problem: { kind: "error", status: 503, error: { code: "unavailable", message: "No model seat is connected yet, so nothing can answer.", retryable: true } } });
    const t = text(html);
    expect(t).toContain("Couldn't start the session. The hub said: No model seat is connected yet, so nothing can answer. Your namespace and project are kept.");
    expect(t).not.toContain("so a session can't start. What you type");
    expect(html).toMatch(/name="project"[^>]*value="general"|value="general"[^>]*name="project"/);
  });
  it("field errors are shown on the field", () => {
    expect(text(render(NewSessionView, { ...base, projectError: "Use lower-case letters, digits and dashes, e.g. general." }))).toContain("Use lower-case letters, digits and dashes");
  });
});

describe("sentence", () => {
  it("makes the hub's words a sentence", async () => {
    const { sentence } = await import("../screens.tsx");
    expect(sentence("this hub has no sign-in configured yet (#27)")).toBe("This hub has no sign-in configured yet (#27).");
    expect(sentence("Sign-in required.")).toBe("Sign-in required.");
  });
});

describe("Sign in", () => {
  const base: ComponentProps<typeof SignInView> = { token: "", onToken: noop, offline: false, checking: false, onSubmit: noop };
  it("asks for the token the hub printed, hidden as typed, and says where it is kept", () => {
    const html = render(SignInView, base);
    const t = text(html);
    expect(t).toContain("Sign in to the hub");
    expect(t).toContain("npm run hub -- --dev-auth");
    expect(t).toContain("In this tab only. Closing the tab forgets it.");
    expect(html).toMatch(/<input[^>]*type="password"[^>]*name="token"/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });
  it("a refused token is an error on the field; a stale one says why the owner is back", () => {
    const t = text(render(SignInView, { ...base, token: "x", error: "The hub did not accept this token.", reason: "The hub no longer accepts the token this tab had." }));
    expect(t).toContain("The hub did not accept this token.");
    expect(t).toContain("The hub no longer accepts the token this tab had.");
  });
  it("hub offline: said, not mistaken for a bad token", () => {
    const t = text(render(SignInView, { ...base, token: "x", offline: true }));
    expect(t).toContain("The hub is not answering. Check that it is running, then sign in.");
  });
});
