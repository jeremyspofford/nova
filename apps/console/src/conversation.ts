// What an open session shows, as a pure function of the reply stream's
// events, so the honest-state rules are testable without a browser:
// - the owner's message is shown once the hub has stored it, and it stays
//   whatever happens to the reply;
// - a failure (no seat connected, usage limit, the connection cut) is kept
//   as the hub worded it, tied to the owner's message it was about;
// - text that streamed before a failure is shown, marked as not saved (the
//   hub does not store a reply that fails part-way);
// - a move to another seat (the seat hit its usage limit) is kept and said,
//   with the hub's reason, or without naming seats this device may not see.

import type { ChatMessage, ChatStreamEvent, SeatMove, WireError } from "./wire.ts";

export interface Conversation {
  messages: ChatMessage[];
  /** A reply streaming in now, not stored yet. Null when nothing is streaming. */
  streaming: string | null;
  /** Text from a reply that stopped part-way. Shown, never stored. */
  partial: { text: string; at: string } | null;
  /** Why the last message got no reply, in the hub's words. */
  failure: { error: WireError; ownerMessageId: string | null } | null;
  /** The hub is working on a reply. */
  working: boolean;
  /** Seat moves during the last message's reply, in order. */
  moves: SeatMove[];
}

export const emptyConversation = (messages: ChatMessage[] = []): Conversation => ({ messages, streaming: null, partial: null, failure: null, working: false, moves: [] });

const lastOwnerId = (messages: readonly ChatMessage[]): string | null => {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "owner") return messages[i]!.id;
  return null;
};

const withMessage = (messages: readonly ChatMessage[], m: ChatMessage): ChatMessage[] => (messages.some((x) => x.id === m.id) ? [...messages] : [...messages, m]);

export function applyChatEvent(c: Conversation, e: ChatStreamEvent, now: () => string = () => new Date().toISOString()): Conversation {
  switch (e.type) {
    case "owner-message":
      return { messages: withMessage(c.messages, e.message), streaming: null, partial: null, failure: null, working: true, moves: [] };
    case "seat-changed":
      // Text from a seat that stopped before moving is not this reply: the next seat answers afresh.
      return { ...c, streaming: null, moves: [...c.moves, e.move] };
    case "seat":
    case "context":
      return c;
    case "text":
      return { ...c, streaming: (c.streaming ?? "") + e.text };
    case "reply":
      return { ...c, messages: withMessage(c.messages, e.message), streaming: null, working: false };
    case "error":
      return {
        ...c,
        streaming: null,
        partial: c.streaming ? { text: c.streaming, at: now() } : c.partial,
        failure: { error: e.error, ownerMessageId: lastOwnerId(c.messages) },
        working: false,
      };
  }
}

/** After a message is deleted on the hub. A failure about that message goes with it. */
export function removeMessage(c: Conversation, id: string): Conversation {
  return {
    ...c,
    messages: c.messages.filter((m) => m.id !== id),
    failure: c.failure?.ownerMessageId === id ? null : c.failure,
  };
}
