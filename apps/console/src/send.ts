// Sending one message, as the Composer needs to hear about it. The rule:
// a message is "sent" only once the hub has stored it (the stream's
// `owner-message`). Anything else is "not sent", with the reason, and the
// Composer keeps the text in the field. Nothing is queued.
//
// - The hub refused before storing (403 outside the namespaces, 409 seat
//   location changed, 503 a message file unreadable, 400 bad input, 401):
//   not sent, in the hub's words; the text stays in the field.
// - The hub is not answering: not sent; the text stays in the field.
// - The stream broke after the hub answered but before `owner-message`
//   arrived: the hub may have stored it. The console asks the hub for the
//   session's messages; a new owner message with this text means it was
//   stored (shown, marked "Saved · nothing answered", never sent twice). Not
//   there: not sent. The hub can't be asked: not sent as far as this device
//   knows, and the line says it may have been saved, so the owner looks
//   before sending it again.
// - Stored, then the reply failed (no seat connected, usage limit with no
//   seat to move to, seat location changed, the stream cut): sent. The text
//   is the stored message, shown in the conversation and marked "Saved ·
//   nothing answered", with the failure in the hub's words. Keeping it in
//   the field too would invite sending it twice.

import type { SendResult } from "@nova/design-system";
import type { HubClient, HubProblem } from "./api.ts";
import { CUT_OFF, problemOf } from "./api.ts";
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

/** The stream broke before the hub said whether it stored the message, and the hub can't be asked now. */
const UNKNOWN: HubProblem = {
  kind: "error",
  status: 0,
  error: {
    code: "unavailable",
    message: "the connection to the hub closed before it said whether your message was saved, and the hub can't be asked now. It may have been saved: look at the conversation once the hub is back before sending it again",
    retryable: true,
  },
};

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
  let stream: AsyncIterable<ChatStreamEvent>;
  try {
    stream = await client.send(sessionId, text);
  } catch (e) {
    const p = problemOf(e);
    h.onProblem(p);
    return notSent(p);
  }
  return new Promise<SendResult>((resolve) => {
    let accepted = false;
    let problem: HubProblem = { kind: "offline" };
    h.onLive(true);
    void (async () => {
      let cut = false;
      try {
        for await (const e of stream) {
          h.onEvent(e);
          // The hub refused before storing the message: its own words.
          if (e.type === "error" && !accepted) problem = { kind: "error", status: 200, error: e.error };
          if (e.type === "owner-message" && !accepted) {
            accepted = true;
            resolve("sent");
          }
        }
      } catch (e) {
        problem = problemOf(e);
        cut = true;
      }
      try {
        if (!accepted && cut && h.knownIds) {
          // The hub answered, then the stream broke: it may have stored the message. Ask it.
          const known = new Set(h.knownIds());
          try {
            const messages = await client.messages(sessionId);
            const mine = [...messages].reverse().find((m) => m.role === "owner" && m.text === text && !known.has(m.id));
            if (mine) {
              h.onEvent({ type: "owner-message", message: mine });
              h.onEvent({ type: "error", error: CUT_OFF });
              accepted = true;
              resolve("sent");
            }
          } catch (e) {
            const p = problemOf(e);
            problem = p.kind === "signed-out" ? p : UNKNOWN;
          }
        }
      } finally {
        h.onLive(false);
        if (!accepted) {
          h.onProblem(problem);
          resolve(notSent(problem));
        }
        h.afterSend();
      }
    })();
  });
}
