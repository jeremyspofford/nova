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

import { REPLY_NEVER, REPLY_NONE_YET } from "./api.ts";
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
  /** The owner message whose reply is being written (the newest, of several): what Stop stops. */
  replying?: string | null;
  /** The owner message `streaming` answers. */
  streamingOf?: string | null;
  /** The reply was stopped: no failure. */
  stopped?: boolean;
  /** Seat moves during the last message's reply, in order. */
  moves: SeatMove[];
  /** What is known about an owner message's reply beside the stored messages, by the message's id: shown with that message, wherever it is. */
  asides?: ReadonlyMap<string, Aside>;
  /** The owner messages sent from here; the others came from another tab or device. */
  sentHere?: ReadonlySet<string>;
}

export interface Aside {
  /** running: the hub is writing the reply, and this console doesn't hear it. none: no reply, and nothing is known of why. stopped: someone stopped it. deleted: there was one. */
  state: "running" | "failed" | "none" | "stopped" | "deleted";
  /** failed: why. */
  error?: WireError;
  /** The part of it that streamed in here. */
  partial: { text: string; at: string } | null;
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
      if (e.stopped) return stopped(c, now);
      return {
        ...c,
        streaming: null,
        partial: c.streaming ? { text: c.streaming, at: now() } : c.partial,
        failure: { error: e.error, ownerMessageId: lastOwnerId(c.messages) },
        working: false,
      };
  }
}

const stopped = (c: Conversation, now: () => string = () => new Date().toISOString()): Conversation => ({
  ...c,
  streaming: null,
  partial: c.streaming ? { text: c.streaming, at: now() } : c.partial,
  failure: null,
  working: false,
  stopped: true,
});

/** One message's reply: `conv` holds only that owner message and what became of its reply. */
interface Turn {
  key: string;
  ownerId: string;
  conv: Conversation;
}

export interface SessionState {
  /** Oldest first. */
  readonly messages: readonly ChatMessage[];
  /** Oldest first: the messages sent from here whose reply is not stored. */
  readonly turns: readonly Turn[];
  /** Messages deleted here: a list fetched before that must not bring them back. */
  readonly removed: ReadonlySet<string>;
}

export const emptySession: SessionState = { messages: [], turns: [], removed: new Set() };

/** Whether a reply was stored is still open: the connection was cut. */
const replyOpen = (c: Conversation) => c.failure?.error.details?.["reply"] !== undefined;

/** Whether the hub should be asked again soon: a reply may be stored any moment, and no stream here will say so. */
export function repliesOpen(s: SessionState): boolean {
  const answered = answeredIn(s.messages);
  const turns = new Map(s.turns.map((t) => [t.ownerId, t.conv]));
  return s.messages.some((m) => {
    if (m.role !== "owner" || answered.has(m.id)) return false;
    const t = turns.get(m.id);
    if (t?.working) return false;
    return m.reply ? m.reply.state === "running" : t !== undefined && replyOpen(t);
  });
}

/** The owner messages with a stored reply (replyTo, for all at once). */
function answeredIn(messages: readonly ChatMessage[]): Set<string> {
  const out = new Set<string>();
  let last: string | null = null;
  for (const m of messages) {
    if (m.role === "owner") last = m.id;
    else if (m.inReplyTo !== undefined) out.add(m.inReplyTo);
    else if (last !== null) out.add(last);
  }
  return out;
}

/** An event of the turn `key` (its Send's id). */
export function turnEvent(s: SessionState, key: string, e: ChatStreamEvent): SessionState {
  const messages = (e.type === "owner-message" || e.type === "reply") && !s.removed.has(e.message.id) ? withMessage(s.messages, e.message) : s.messages;
  if (e.type === "owner-message") {
    const others = s.turns.filter((t) => t.key !== key);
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
      // The hub says it was stopped; a stream here that has not said so may never do.
      if (t.conv.working && messages.find((m) => m.id === t.ownerId)?.reply?.state === "stopped") return { ...t, conv: stopped(t.conv) };
      // Asked now: no reply is stored yet (no longer "couldn't tell").
      if (replyOpen(t.conv)) return { ...t, conv: { ...t.conv, failure: { error: REPLY_NONE_YET, ownerMessageId: t.ownerId } } };
      return t;
    });
  return { ...s, messages, turns };
}

/** After a message is deleted on the hub. A failure about that message goes with it; the message a deleted reply answered says so. */
export function removeFrom(s: SessionState, id: string): SessionState {
  const answered = s.messages.find((m) => m.id === id)?.inReplyTo;
  const messages = s.messages.filter((m) => m.id !== id).map((m) => (m.id === answered ? { ...m, reply: { state: "deleted" as const } } : m));
  return { messages, turns: s.turns.filter((t) => t.conv.working || t.ownerId !== id), removed: new Set([...s.removed, id]) };
}

/**
 * What the session shows. A reply streaming in here is known best here; about
 * every other message without a stored reply the hub's word is taken (`reply`
 * in its list), and only until it has given it, what this console last saw.
 * A failure stays with its own message; only the newest message's is also the
 * conversation's.
 */
export function conversationOf(s: SessionState): Conversation {
  const turns = new Map(s.turns.map((t) => [t.ownerId, t.conv]));
  const answered = answeredIn(s.messages);
  const newest = lastOwnerId(s.messages);
  const asides = new Map<string, Aside>();
  let working = s.turns.some((t) => t.conv.working);
  let replying: string | null = null;
  let failure: Conversation["failure"] = null;
  for (const m of s.messages) {
    if (m.role !== "owner" || answered.has(m.id)) continue;
    const t = turns.get(m.id);
    if (t?.working) {
      replying = m.id;
      continue;
    }
    const partial = t?.partial ?? null;
    if (t?.stopped || m.reply?.state === "stopped") {
      asides.set(m.id, { state: "stopped", partial });
      continue;
    }
    if (m.reply?.state === "running") {
      working = true;
      replying = m.id;
      asides.set(m.id, { state: "running", partial });
      continue;
    }
    if (m.reply?.state === "deleted") {
      asides.set(m.id, { state: "deleted", partial: null });
      continue;
    }
    const seen = t?.failure?.error;
    const error = !m.reply ? seen : (m.reply.error ?? (t && replyOpen(t) ? REPLY_NEVER : seen));
    if (error) {
      asides.set(m.id, { state: "failed", error, partial });
      if (m.id === newest) failure = { error, ownerMessageId: m.id };
    } else if (m.reply) asides.set(m.id, { state: "none", partial });
  }
  const streams = s.turns.filter((t) => t.conv.streaming !== null);
  return {
    messages: [...s.messages],
    streaming: streams.at(-1)?.conv.streaming ?? null,
    streamingOf: streams.at(-1)?.ownerId ?? null,
    replying,
    partial: null,
    failure,
    working,
    moves: newest !== null ? (turns.get(newest)?.moves ?? []) : [],
    asides,
    sentHere: new Set(turns.keys()),
  };
}
