import { describe, expect, it } from "vitest";
import { applyChatEvent, conversationOf, emptyConversation, emptySession, removeFrom, turnEvent } from "../conversation.ts";
import type { Conversation } from "../conversation.ts";
import type { ChatStreamEvent } from "../wire.ts";
import { MOVED, NO_SEAT, ownerMessage } from "./fixtures.ts";

const run = (events: ChatStreamEvent[], from: Conversation = emptyConversation()) => events.reduce((c, e) => applyChatEvent(c, e, () => "2026-12-06T05:22:00.000Z"), from);
const noSeatError = { code: "unavailable", message: NO_SEAT, retryable: false };
const noSeat: ChatStreamEvent = { type: "error", error: noSeatError };

describe("the conversation as the reply stream goes", () => {
  it("no seat connected: the owner's message stays, and the failure is the hub's own words, tied to it", () => {
    const c = run([{ type: "owner-message", message: ownerMessage }, noSeat]);
    expect(c.messages).toEqual([ownerMessage]);
    expect(c.failure).toEqual({ error: noSeatError, ownerMessageId: "m-1" });
    expect(c.working).toBe(false);
  });
  it("is working from the owner's message until the reply", () => {
    const reply = { ...ownerMessage, id: "m-2", role: "agent" as const, text: "Hello there" };
    const mid = run([{ type: "owner-message", message: ownerMessage }, { type: "text", text: "Hello" }, { type: "text", text: " there" }]);
    expect(mid).toMatchObject({ working: true, streaming: "Hello there" });
    const done = run([{ type: "reply", message: reply }], mid);
    expect(done).toMatchObject({ working: false, streaming: null, messages: [ownerMessage, reply] });
  });
  it("a reply that fails part-way is shown as partial (not stored), and the owner's message stays", () => {
    const c = run([{ type: "owner-message", message: ownerMessage }, { type: "text", text: "Half a" }, noSeat]);
    expect(c.messages).toEqual([ownerMessage]);
    expect(c.partial).toEqual({ text: "Half a", at: "2026-12-06T05:22:00.000Z" });
    expect(c.streaming).toBeNull();
  });
  it("a stopped reply is no failure: the part written stays on screen, nothing is said to have gone wrong", () => {
    const stoppedError = { code: "unavailable", message: "The reply was stopped.", retryable: true };
    const c = run([{ type: "owner-message", message: ownerMessage }, { type: "text", text: "Half a" }, { type: "error", error: stoppedError, stopped: true }]);
    expect(c).toMatchObject({ failure: null, working: false, streaming: null, partial: { text: "Half a", at: "2026-12-06T05:22:00.000Z" }, messages: [ownerMessage] });
    // An earlier failure goes too: what happened last is that it was stopped.
    const after = run([{ type: "owner-message", message: ownerMessage }, noSeat, { type: "error", error: stoppedError, stopped: true }]);
    expect(after.failure).toBeNull();
  });
  it("the next message clears the last failure", () => {
    const failed = run([{ type: "owner-message", message: ownerMessage }, noSeat]);
    const next = run([{ type: "owner-message", message: { ...ownerMessage, id: "m-3" } }], failed);
    expect(next.failure).toBeNull();
    expect(next.messages.map((m) => m.id)).toEqual(["m-1", "m-3"]);
  });
  it("a repeated owner-message does not duplicate the message", () => {
    expect(run([{ type: "owner-message", message: ownerMessage }, { type: "owner-message", message: ownerMessage }]).messages).toHaveLength(1);
  });
  it("deleting the message the failure was about removes the failure too", () => {
    const failed = [{ type: "owner-message" as const, message: ownerMessage }, noSeat].reduce((x, e) => turnEvent(x, "t-1", e), emptySession);
    expect(conversationOf(failed).failure).not.toBeNull();
    const c = conversationOf(removeFrom(failed, "m-1"));
    expect(c.messages).toEqual([]);
    expect(c.failure).toBeNull();
  });
  it("a seat move is kept for the reply, in order, and the next message starts afresh", () => {
    const moved = { seatHidden: false as const, from: "claude-sub", to: "local-qwen", reason: MOVED };
    const c = run([{ type: "owner-message", message: ownerMessage }, { type: "seat-changed", move: moved }, { type: "seat-changed", move: { seatHidden: true } }, noSeat]);
    expect(c.moves).toEqual([moved, { seatHidden: true }]);
    expect(c.messages).toEqual([ownerMessage]);
    expect(run([{ type: "owner-message", message: { ...ownerMessage, id: "m-3" } }], c).moves).toEqual([]);
  });
});
