// Sending one message, as the Composer needs to hear about it. The rule:
// a message is "sent" only once the hub has stored it (the stream's
// `owner-message`). Anything else is "not sent", with the reason, and the
// Composer keeps the text in the field. Nothing is queued.
//
// - The hub refused before storing (403 outside the namespaces, 409 seat
//   location changed, 503 a message file unreadable, 400 bad input, 401):
//   not sent, in the hub's words; the text stays in the field.
// - The hub is not answering, or the stream broke before the message was
//   stored: not sent; the text stays in the field.
// - Stored, then the reply failed (no seat connected, usage limit with no
//   seat to move to, seat location changed, the stream cut): sent. The text
//   is the stored message, shown in the conversation and marked "Saved ·
//   nothing answered", with the failure in the hub's words. Keeping it in
//   the field too would invite sending it twice.

import type { SendResult } from "@nova/design-system";
import type { HubClient, HubProblem } from "./api.ts";
import { problemOf } from "./api.ts";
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

export interface SendHandlers {
  /** Every stream event, in order (also after the send resolved). */
  onEvent: (e: ChatStreamEvent) => void;
  /** True while the stream is open. */
  onLive: (live: boolean) => void;
  /** A problem the app should know about (a 401 signs out). */
  onProblem: (p: HubProblem) => void;
  /** The stream ended, however it ended (refresh the session list: a seat may have moved). */
  afterSend: () => void;
}

/** Sends `text`; resolves as soon as the outcome for the Composer is known, and keeps reading the reply. */
export async function sendMessage(client: HubClient, sessionId: string, text: string, h: SendHandlers): Promise<SendResult> {
  let stream: AsyncIterable<ChatStreamEvent>;
  try {
    stream = await client.send(sessionId, text);
  } catch (e) {
    const p = problemOf(e);
    h.onProblem(p);
    return { notSent: notSentReason(p) };
  }
  return new Promise<SendResult>((resolve) => {
    let accepted = false;
    let problem: HubProblem = { kind: "offline" };
    h.onLive(true);
    void (async () => {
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
      } finally {
        h.onLive(false);
        if (!accepted) {
          h.onProblem(problem);
          resolve({ notSent: notSentReason(problem) });
        }
        h.afterSend();
      }
    })();
  });
}
