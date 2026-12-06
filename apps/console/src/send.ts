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
//   messages: a new owner message with this text is this send's (shown,
//   marked "Saved · nothing answered", never sent twice); not there: "Not
//   sent", text kept. The hub can't be asked: "Not confirmed — it may have
//   been saved", text kept, so the owner looks before sending it again.
// - Stored, then the reply failed (no seat connected, usage limit with no
//   seat to move to, seat location changed, the stream cut): sent. The text
//   is the stored message, shown in the conversation and marked "Saved ·
//   nothing answered", with the failure in the hub's words. Keeping it in
//   the field too would invite sending it twice.

import type { SendResult } from "@nova/design-system";
import type { HubClient, HubProblem } from "./api.ts";
import { CUT_OFF, NO_CONFIRMATION, problemOf } from "./api.ts";
import type { ChatStreamEvent } from "./wire.ts";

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
function notAmongSaved(p: HubProblem): string {
  if (p.kind === "error" && p.error === NO_CONFIRMATION.error) return "the hub answered but didn't confirm it saved your message, and it isn't among the saved messages. Your text is still here.";
  if (p.kind === "error") return notSentReason(p);
  return "the connection to the hub broke, and your message isn't among the saved messages. Your text is still here.";
}

/** It is not known whether the hub stored the message. */
const MAYBE_SAVED = "the connection to the hub broke before it said whether your message was saved, and the hub can't be asked now. It may have been saved: look at the conversation once the hub is back before sending it again. Your text is still here.";
const MAYBE_SAVED_SIGNED_OUT = "the hub stopped letting this device in before it said whether your message was saved. It may have been saved: sign in again and look at the conversation before sending it again. Your text is still here.";

export interface SendHandlers {
  /** Every stream event, in order (also after the send resolved). */
  onEvent: (e: ChatStreamEvent) => void;
  /** True while the stream is open. */
  onLive: (live: boolean) => void;
  /** A problem the app should know about (a 401 signs out). */
  onProblem: (p: HubProblem) => void;
  /** The stream ended, however it ended (refresh the session list: a seat may have moved). */
  afterSend: () => void;
  /**
   * The ids of the messages shown before this send. After a cut, a stored
   * owner message with this text that is not among them is this send's.
   * Without it, a cut is "not sent".
   */
  knownIds?: () => readonly string[];
}

/** Sends `text`; resolves as soon as the outcome for the Composer is known, and keeps reading the reply. */
export async function sendMessage(client: HubClient, sessionId: string, text: string, h: SendHandlers): Promise<SendResult> {
  // The messages shown before this send: a stored owner message with this text that is not among them is this send's.
  const known = h.knownIds ? new Set(h.knownIds()) : null;

  /** The request may have reached the hub, and the hub never said it stored the message: ask it. */
  async function settle(p: HubProblem): Promise<SendResult> {
    if (known) {
      try {
        const messages = await client.messages(sessionId);
        const mine = [...messages].reverse().find((m) => m.role === "owner" && m.text === text && !known.has(m.id));
        if (mine) {
          h.onEvent({ type: "owner-message", message: mine });
          h.onEvent({ type: "error", error: CUT_OFF });
          return "sent";
        }
        h.onProblem(p);
        return { notSent: notAmongSaved(p) };
      } catch (e) {
        const q = problemOf(e);
        h.onProblem(q.kind === "signed-out" ? q : p);
        return { unconfirmed: q.kind === "signed-out" ? MAYBE_SAVED_SIGNED_OUT : MAYBE_SAVED };
      }
    }
    h.onProblem(p);
    return { unconfirmed: MAYBE_SAVED };
  }

  let stream: AsyncIterable<ChatStreamEvent>;
  try {
    stream = await client.send(sessionId, text);
  } catch (e) {
    const p = problemOf(e);
    if (provenNotStored(p)) {
      h.onProblem(p);
      return notSent(p);
    }
    h.onLive(true);
    try {
      return await settle(p);
    } finally {
      h.onLive(false);
      h.afterSend();
    }
  }
  return new Promise<SendResult>((resolve) => {
    let accepted = false;
    let problem: HubProblem = NO_CONFIRMATION;
    h.onLive(true);
    void (async () => {
      try {
        for await (const e of stream) {
          h.onEvent(e);
          // An error before the hub said it stored the message: its words, but not proof (the hub stores first).
          if (e.type === "error" && !accepted) problem = { kind: "error", status: 200, error: e.error };
          if (e.type === "owner-message" && !accepted) {
            accepted = true;
            resolve("sent");
          }
        }
      } catch (e) {
        problem = problemOf(e);
      }
      try {
        if (!accepted) resolve(await settle(problem));
      } finally {
        h.onLive(false);
        h.afterSend();
      }
    })();
  });
}
