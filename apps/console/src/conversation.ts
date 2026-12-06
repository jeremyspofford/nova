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

// A session's state (SessionState) is kept apart from what is on screen: it
// is the messages the hub is known to hold plus the turns whose outcome the
// hub's list does not say (a reply streaming in, why one failed). The list is
// always merged into it, never put in its place, so looking away and back, a
// slow answer or a second message can't lose either.

import { REPLY_NONE_YET } from "./api.ts";
import { replyTo } from "./send.ts";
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

/** One message's reply: `conv` holds only that owner message and what became of its reply. */
interface Turn {
  key: string;
  ownerId: string;
  conv: Conversation;
}

export interface SessionState {
  /** Oldest first. */
  readonly messages: readonly ChatMessage[];
  /** Oldest first. The last one, and older ones not over yet. */
  readonly turns: readonly Turn[];
  /** Messages deleted here: a list fetched before that must not bring them back. */
  readonly removed: ReadonlySet<string>;
}

export const emptySession: SessionState = { messages: [], turns: [], removed: new Set() };

/** Whether a reply was stored is still open: the connection was cut. */
const replyOpen = (c: Conversation) => c.failure?.error.details?.["reply"] !== undefined;

/** Whether the hub should be asked again for this session's messages. */
export const repliesOpen = (s: SessionState): boolean => s.turns.some((t) => replyOpen(t.conv));

/** An event of the turn `key` (its Send's id). */
export function turnEvent(s: SessionState, key: string, e: ChatStreamEvent): SessionState {
  const messages = (e.type === "owner-message" || e.type === "reply") && !s.removed.has(e.message.id) ? withMessage(s.messages, e.message) : s.messages;
  if (e.type === "owner-message") {
    const others = s.turns.filter((t) => t.key !== key && (t.conv.working || replyOpen(t.conv)));
    return { ...s, messages, turns: [...others, { key, ownerId: e.message.id, conv: applyChatEvent(emptyConversation(), e) }] };
  }
  return {
    ...s,
    messages,
    turns: s.turns.map((t) => {
      if (t.key !== key) return t;
      const conv = applyChatEvent(t.conv, e);
      return { ...t, conv: e.type === "reply" ? { ...conv, failure: null, partial: null } : conv };
    }),
  };
}

/**
 * The hub's list of messages, merged in. `known`: the ids held when the list
 * was asked for. One held since then is newer than the list and stays; one
 * held before and not listed was deleted elsewhere and goes.
 */
export function mergeList(s: SessionState, list: readonly ChatMessage[], known: ReadonlySet<string>): SessionState {
  const listed = new Set(list.map((m) => m.id));
  const messages = [...list.filter((m) => !s.removed.has(m.id)), ...s.messages.filter((m) => !listed.has(m.id) && !known.has(m.id))].sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
  );
  const turns = s.turns
    .filter((t) => t.conv.working || messages.some((m) => m.id === t.ownerId))
    .map((t) => {
      if (replyTo(messages, t.ownerId)) return { ...t, conv: { ...t.conv, streaming: null, partial: null, failure: null, working: false } };
      // Asked now: no reply is stored yet (no longer "couldn't tell").
      if (replyOpen(t.conv)) return { ...t, conv: { ...t.conv, failure: { error: REPLY_NONE_YET, ownerMessageId: t.ownerId } } };
      return t;
    });
  return { ...s, messages, turns };
}

/** After a message is deleted on the hub. A failure about that message goes with it. */
export function removeFrom(s: SessionState, id: string): SessionState {
  return { messages: s.messages.filter((m) => m.id !== id), turns: s.turns.filter((t) => t.conv.working || t.ownerId !== id), removed: new Set([...s.removed, id]) };
}

/** What the session shows: the newest turn's state, and an older turn's where the newest has none. */
export function conversationOf(s: SessionState): Conversation {
  const newest = [...s.turns].reverse().map((t) => t.conv);
  const first = <T>(of: (c: Conversation) => T | null): T | null => newest.map(of).find((v) => v !== null) ?? null;
  return {
    messages: [...s.messages],
    streaming: first((c) => c.streaming),
    partial: first((c) => c.partial),
    failure: first((c) => c.failure),
    working: newest.some((c) => c.working),
    moves: newest[0]?.moves ?? [],
  };
}
