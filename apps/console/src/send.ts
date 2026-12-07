// Sending one message, as the Composer needs to hear about it. The rule:
// a message is "sent" only once the hub has stored it (the stream's
// `owner-message`), and "Not sent" only when it is proven the hub did not
// store it. The hub stores the message before it sends its headers, so most
// failures can't prove that on their own. Nothing is queued.
//
// - Proven not stored, "Not sent" in the hub's words with the text kept in
//   the field: a 4xx refusal the hub documents as coming before storage
//   (400 bad input, 401, 403 outside the namespaces, 404 unknown session,
//   409 seat location changed, 413, 415, 429), and a connection refused
//   before the request went out.
// - Anything else may have followed a stored message: the connection broke
//   after the request went out, a 5xx (the hub's own, or a proxy's 502/504),
//   a 200 that never confirmed (NO_CONFIRMATION), the stream broke or ended
//   before `owner-message`. The console asks the hub for the session's
//   messages: the one with this Send's id (newSendId) is this send's (shown,
//   never sent twice), with the reply stored after it if there is one; not
//   there: "Not sent", text kept. The hub can't be asked: "Not confirmed —
//   it may already be saved", text kept, and the send stays unsettled: the
//   app asks again when the hub is back (chat-sessions.ts).
// - The stream broke after `owner-message`: sent. Whether a reply was
//   stored is asked too: a stored reply is shown; none in the list: "no
//   reply stored yet"; the hub can't be asked: "couldn't tell whether a
//   reply came", unsettled until the hub is back. "No reply" is said only
//   when the hub's list shows none.
// - Stored, then the reply failed (no seat connected, usage limit with no
//   seat to move to, seat location changed, the stream cut): sent. The text
//   is the stored message, shown in the conversation and marked "Saved ·
//   nothing answered", with the failure in the hub's words. Keeping it in
//   the field too would invite sending it twice.

import type { SendResult } from "@nova/design-system";
import type { HubClient, HubProblem } from "./api.ts";
import { CUT_OFF, NO_CONFIRMATION, problemOf, REPLY_NONE_YET, REPLY_UNKNOWN } from "./api.ts";
import type { ChatMessage, ChatStreamEvent } from "./wire.ts";

/**
 * Why a message was not sent, as the Composer shows it ("Not sent — <reason>").
 * The console does not queue: a message the hub did not store is not sent,
 * and the Composer keeps the text in the field.
 */
export function notSentReason(p: HubProblem): string {
  if (p.kind === "offline") return "the hub is not answering. Your text is still here; send it again once the hub is back.";
  if (p.kind === "signed-out") return "the hub didn't let this device in. Sign in again; your text is kept.";
  const m = p.error.message.trim();
  return `${m}${/[.!?]$/.test(m) ? "" : "."} Your text is still here.`;
}

/** The cause on a Send kept back because its seat is busy: the line goes once the seat is free (clearNotSent). */
export const busyCause = (seatId: string) => `busy:${seatId}`;

/** The cause on a 401 refusal: signing in again takes the "Not sent" line away (clearNotSent). */
export const SIGNED_OUT = "signed-out";

const notSent = (p: HubProblem): SendResult => ({ notSent: notSentReason(p), ...(p.kind === "signed-out" ? { cause: SIGNED_OUT } : {}) });

/** 4xx statuses the hub answers before it stores anything (core/hub/chat-routes.ts, ChatService.post). */
const REFUSED_BEFORE_STORING = new Set([400, 401, 403, 404, 409, 413, 415, 429]);

/** Whether this failure proves the hub did not store the message. */
export function provenNotStored(p: HubProblem): boolean {
  if (p.kind === "signed-out") return true;
  if (p.kind === "offline") return p.notReached === true;
  // A 4xx in the hub's own error form; a body the console made up ("upstream-error") came from something else.
  return REFUSED_BEFORE_STORING.has(p.status) && p.error.code !== "upstream-error";
}

/** Asked, and the message is not among the saved ones: why it was not sent. */
export function notAmongSaved(p: HubProblem | null): string {
  if (p?.kind === "error" && p.error === NO_CONFIRMATION.error) return "the hub answered but didn't confirm it saved your message, and it isn't among the saved messages. Your text is still here.";
  if (p?.kind === "error") return notSentReason(p);
  return "the connection to the hub broke, and your message isn't among the saved messages. Your text is still here.";
}

/**
 * It is not known whether the hub stored the message. Short (the composer's
 * line, at most two lines on a phone); the details are a notice in the
 * conversation (screens.tsx, UNCONFIRMED_DETAILS).
 */
export const MAYBE_SAVED = "it may already be saved. Check the conversation before sending it again.";
export const MAYBE_SAVED_SIGNED_OUT = "it may already be saved. Sign in again, then check the conversation.";
/** Sent again while the first send is unsettled and the hub still can't be asked: nothing goes out until it is settled. */
export const STILL_UNCONFIRMED = "the hub still can't be asked. Nothing was sent again.";
/** Other words sent while an earlier send is unsettled and the hub can't be asked. */
export const EARLIER_UNSETTLED = "an earlier message isn't confirmed yet. Your text is kept.";
/** Other words sent, and the earlier send turned out to be stored: the owner sees it before adding to it. */
export const EARLIER_SAVED = "your earlier message was saved. Send again to add this.";
/** An unsettled send turned out to be stored. */
export const SAVED_AFTER_ALL = "Saved — the hub had stored it before the connection broke.";

/**
 * A fresh id for one Send (16 random bytes as hex). The hub stores and
 * answers a Send once, however often it is posted under its id, and gives the
 * id back with the message, so whether a Send was stored is known exactly.
 */
export function newSendId(): string {
  // Not crypto.randomUUID: a page served over plain http does not have it.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What became of a Send, as far as is known:
 * - stored: the hub has it;
 * - unsettled: the hub may have it and can't be asked;
 * - absent: the hub does not have it (a copy may still be on its way, so the
 *   same words sent again keep their id);
 * - refused: the hub will not take this id; the same words need a new one.
 */
export type SendFate = "stored" | "unsettled" | "absent" | "refused";

/**
 * The agent's reply to owner message `ownerId`: the one that says so, or (for
 * replies stored before the hub recorded that) the one after it and before
 * the owner's next message.
 */
export function replyTo(messages: readonly ChatMessage[], ownerId: string): ChatMessage | undefined {
  const named = messages.find((m) => m.role === "agent" && m.inReplyTo === ownerId);
  if (named) return named;
  const i = messages.findIndex((m) => m.id === ownerId);
  if (i < 0) return undefined;
  for (const m of messages.slice(i + 1)) {
    if (m.role === "owner") return undefined;
    if (m.role === "agent" && m.inReplyTo === undefined) return m;
  }
  return undefined;
}

/** The message stored for this Send. */
export function storedSend(messages: readonly ChatMessage[], sendId: string): ChatMessage | undefined {
  return messages.find((m) => m.role === "owner" && m.sendId === sendId);
}

/** What the hub's list says about this stored owner message's reply, as a stream event: the stored reply, or "no reply stored yet" (the hub may be answering). */
export function replyEvent(messages: readonly ChatMessage[], ownerId: string): ChatStreamEvent {
  const reply = replyTo(messages, ownerId);
  return reply ? { type: "reply", message: reply } : { type: "error", error: REPLY_NONE_YET };
}

export interface SendHandlers {
  /** Every stream event, in order (also after the send resolved). */
  onEvent: (e: ChatStreamEvent) => void;
  /** True while the stream is open. */
  onLive: (live: boolean) => void;
  /** A problem the app should know about (a 401 signs out). */
  onProblem: (p: HubProblem) => void;
  /** The stream ended, however it ended (refresh the session list: a seat may have moved). */
  afterSend: () => void;
  /** This Send's id. Default: a new one. */
  sendId?: string;
  /** What became of the Send, as soon as it is known. */
  onFate?: (fate: SendFate) => void;
}

/** Sends `text`; resolves as soon as the outcome for the Composer is known, and keeps reading the reply. */
export async function sendMessage(client: HubClient, sessionId: string, text: string, h: SendHandlers): Promise<SendResult> {
  const sendId = h.sendId ?? newSendId();
  const fate = (f: SendFate) => h.onFate?.(f);

  /** The request may have reached the hub, and the hub never said it stored the message: ask it. */
  async function settle(p: HubProblem): Promise<SendResult> {
    let messages: ChatMessage[];
    try {
      messages = await client.messages(sessionId);
    } catch (e) {
      const q = problemOf(e);
      fate("unsettled");
      h.onProblem(q.kind === "signed-out" ? q : p);
      return { unconfirmed: q.kind === "signed-out" ? MAYBE_SAVED_SIGNED_OUT : MAYBE_SAVED };
    }
    const mine = storedSend(messages, sendId);
    if (mine) {
      fate("stored");
      h.onEvent({ type: "owner-message", message: mine });
      h.onEvent(replyEvent(messages, mine.id));
      return "sent";
    }
    fate("absent");
    h.onProblem(p);
    return { notSent: notAmongSaved(p) };
  }

  /** The stream broke after the hub stored the owner's message: was a reply stored? */
  async function checkReply(ownerId: string): Promise<void> {
    let messages: ChatMessage[];
    try {
      messages = await client.messages(sessionId);
    } catch (e) {
      h.onProblem(problemOf(e));
      h.onEvent({ type: "error", error: REPLY_UNKNOWN });
      return;
    }
    h.onEvent(replyEvent(messages, ownerId));
  }

  let stream: AsyncIterable<ChatStreamEvent>;
  try {
    stream = await client.send(sessionId, text, sendId);
  } catch (e) {
    const p = problemOf(e);
    if (provenNotStored(p)) {
      fate(p.kind === "error" && (p.status === 409 || p.status === 400) ? "refused" : "absent");
      h.onProblem(p);
      return notSent(p);
    }
    try {
      return await settle(p);
    } finally {
      h.afterSend();
    }
  }
  return new Promise<SendResult>((resolve) => {
    let ownerId: string | null = null;
    let cut = false;
    let problem: HubProblem = NO_CONFIRMATION;
    h.onLive(true);
    void (async () => {
      try {
        for await (const e of stream) {
          // The stream broke after storing (api.ts guardStream): asked below, never shown as it is.
          if (e.type === "error" && e.error === CUT_OFF && ownerId !== null) {
            cut = true;
            break;
          }
          // An error before the hub said it stored the message: its words, but not proof (the hub stores first).
          if (e.type === "error" && ownerId === null) problem = { kind: "error", status: 200, error: e.error };
          else h.onEvent(e);
          if (e.type === "owner-message" && ownerId === null) {
            ownerId = e.message.id;
            fate("stored");
            resolve("sent");
          }
        }
      } catch (e) {
        problem = problemOf(e);
        cut = true;
      }
      // No reply comes in while the hub is only being asked what it stored.
      h.onLive(false);
      try {
        if (ownerId === null) resolve(await settle(problem));
        else if (cut) await checkReply(ownerId);
      } finally {
        h.afterSend();
      }
    })();
  });
}
