// PR #8 review 1: the pre-send notice through a send (B1), the seat override
// on Start a session (B3), the seat query with an override, and delete
// buttons named after their message (6).
import { createElement } from "react";
import type { ComponentProps, FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createHubClient } from "../api.ts";
import type { Fetch } from "../api.ts";
import { applyChatEvent, emptyConversation } from "../conversation.ts";
import { ChatView, moveWords, NewSessionView, SeatView } from "../screens.tsx";
import { clock } from "../view.ts";
import type { Pick } from "../wire.ts";
import { ownerMessage, seats, session } from "./fixtures.ts";

const now = new Date("2026-12-06T05:30:00.000Z");
const noop = () => {};
const render = <P extends object>(c: FunctionComponent<P>, props: P) => renderToStaticMarkup(createElement(c, props));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");

const chatBase: ComponentProps<typeof ChatView> = {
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

describe("B1: the pre-send notice does not swap twice in one send", () => {
  it("stays up while the message is stored and the hub works on it", () => {
    const working = applyChatEvent(emptyConversation(), { type: "owner-message", message: ownerMessage });
    expect(working.working).toBe(true);
    expect(text(render(ChatView, { ...chatBase, conversation: working }))).toContain("No model is connected to Claude (subscription) yet.");
  });
});

describe("6: delete buttons are named after their message", () => {
  it("each Delete says whose message and when", () => {
    const html = render(ChatView, chatBase);
    expect(html).toContain('aria-label="Delete your message from 05:21"'.replace("05:21", new Date(ownerMessage.createdAt).toTimeString().slice(0, 5)));
  });
});

const NOVA_PICKS: Pick = {
  seatId: null,
  reason: "No model seat is connected yet, so nothing can answer. Claude (subscription): it is not connected yet. Codex (subscription): it is not connected yet. Qwen (local): it is not connected yet.",
  considered: [
    { seatId: "claude-sub", verdict: "skipped", reason: "Skipped: it is not connected yet." },
    { seatId: "codex-sub", verdict: "skipped", reason: "Skipped: it is not connected yet." },
    { seatId: "local-qwen", verdict: "skipped", reason: "Skipped: it is not connected yet." },
  ],
};
const connectedSeats = seats.map((s) => ({ ...s, connected: true }));
const AUTO_OK: Pick = { seatId: "claude-sub", reason: "Claude (subscription) on beelink: it is your Default Seat and it is free to take this.", considered: [{ seatId: "claude-sub", verdict: "chosen", reason: "x" }, { seatId: "codex-sub", verdict: "skipped", reason: "Skipped: it hit its usage limit and is free again at 2027-01-01 00:00 UTC." }, { seatId: "local-qwen", verdict: "eligible", reason: "Could take this; another seat comes first." }] };

describe("B3: Start a session offers a seat override", () => {
  const base: ComponentProps<typeof NewSessionView> = { namespace: "personal", project: "general", onNamespace: noop, onProject: noop, pick: AUTO_OK, seats: connectedSeats, problem: null, submitting: false, onSubmit: noop, onBack: noop, seatChoice: "", onSeatChoice: noop, seatPick: null };
  const submitDisabled = (html: string) => /<button[^>]*type="submit"[^>]*disabled=""/.test(html);
  it("Let Nova pick is the default, with the picker's choice and reason", () => {
    const html = render(NewSessionView, base);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value=""/);
    const t = text(html);
    expect(t).toContain("Let Nova pick");
    expect(t).toContain("Claude (subscription) on beelink: it is your Default Seat and it is free to take this.");
    expect(submitDisabled(html)).toBe(false);
  });
  it("lists every seat the caller can see, with its status and why one can't take it", () => {
    const html = render(NewSessionView, base);
    const t = text(html);
    for (const s of seats) expect(t).toContain(`${s.label} on ${s.machine}`);
    expect(t).toContain("At its usage limit until");
    expect(t).toContain(`It hit its usage limit and is free again at ${clock("2027-01-01T00:00:00Z")}.`);
    expect((html.match(/data-unavailable=""/g) ?? []).length).toBe(1);
  });
  it("no seat connected: every seat says so, and is unavailable (Let Nova pick too: it has nothing to pick)", () => {
    const html = render(NewSessionView, { ...base, seats, pick: NOVA_PICKS });
    expect((html.match(/data-unavailable=""/g) ?? []).length).toBe(4);
    expect(text(html)).toContain("It is not connected yet.");
    expect(submitDisabled(html)).toBe(true);
  });
  it("a picked seat the hub honours: its reason, and it can start", () => {
    const seatPick: Pick = { seatId: "local-qwen", reason: "Qwen (local) on dell: you chose it.", considered: [], override: { seatId: "local-qwen", honoured: true, reason: "You chose Qwen (local)." } };
    const html = render(NewSessionView, { ...base, seatChoice: "local-qwen", seatPick });
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="local-qwen"/);
    expect(text(html)).toContain("Qwen (local) on dell: you chose it.");
    expect(submitDisabled(html)).toBe(false);
  });
  it("a picked seat the hub refuses: unavailable with the hub's reason, and it can't be started", () => {
    const seatPick: Pick = { seatId: "claude-sub", reason: "You asked for Codex (subscription), but it hit its usage limit and is free again at 2027-01-01 00:00 UTC. Using Claude (subscription) instead.", considered: [], override: { seatId: "codex-sub", honoured: false, reason: "You asked for Codex (subscription), but it hit its usage limit and is free again at 2027-01-01 00:00 UTC." } };
    const html = render(NewSessionView, { ...base, seatChoice: "codex-sub", seatPick });
    expect(text(html)).toContain("You asked for Codex (subscription), but it hit its usage limit");
    expect(text(html)).toContain("Can't start on this seat");
    expect(submitDisabled(html)).toBe(true);
  });
  it("a picked seat while the hub is asked: can't be started yet", () => {
    const html = render(NewSessionView, { ...base, seatChoice: "local-qwen", seatPick: null });
    expect(text(html)).toContain("Asking the hub");
    expect(submitDisabled(html)).toBe(true);
  });
  it("the seat page's way to choose a seat now exists", () => {
    expect(text(render(SeatView, { session, seat: seats[0], seats, pickNow: null, pickProblem: null, onBack: noop, onRetry: noop, now }))).toContain("start a new session and choose its seat");
  });
});

describe("B3: the override goes to the hub", () => {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  it("seats() asks with seat= when a seat is picked; createSession sends it", async () => {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const f: Fetch = async (url, init) => {
      urls.push(url);
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return json({ seats: [], pick: null, defaultSeat: null, session, ...{} });
    };
    const c = createHubClient(f);
    await c.seats({ namespace: "personal", seat: "local-qwen" });
    await c.createSession({ namespace: "personal", project: "general", seat: "local-qwen" });
    expect(urls[0]).toBe("/api/seats?task=chat&namespace=personal&seat=local-qwen");
    expect(bodies[0]).toEqual({ namespace: "personal", project: "general", seat: "local-qwen" });
  });
});

describe("a seat move with no reason is still said", () => {
  it("never an empty notice", () => {
    expect(moveWords({ seatHidden: false, from: "claude-sub", to: "local-qwen", reason: "" })).toBe("This session moved to another seat: its seat hit its usage limit.");
  });
});

describe("Let Nova pick names the seat once", () => {
  it("the picker's reason already names the seat: not prefixed again", () => {
    const html = renderToStaticMarkup(createElement(NewSessionView, { namespace: "personal", project: "general", onNamespace: noop, onProject: noop, pick: AUTO_OK, seats: connectedSeats, problem: null, submitting: false, onSubmit: noop, onBack: noop, seatChoice: "", onSeatChoice: noop, seatPick: null }));
    expect(text(html)).not.toContain("Claude (subscription) on beelink. Claude (subscription) on beelink");
  });
});
