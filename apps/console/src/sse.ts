// Reads the hub's chat reply stream: server-sent events carried in a POST
// response body (EventSource cannot POST, so this parses the stream itself).
// Format: https://html.spec.whatwg.org/multipage/server-sent-events.html

import type { ChatStreamEvent, WireError } from "./wire.ts";

export interface RawEvent {
  event: string;
  data: string;
}

/**
 * Splits an SSE byte stream into events. Handles \n, \r\n and \r line ends,
 * multi-line data, comments, and events split across chunks. An event with
 * no `event:` field is "message", as the standard says.
 */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<RawEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const reader = body.getReader();
  const lineOf = function* (final: boolean): Generator<string> {
    for (;;) {
      const m = /\r\n|\r|\n/.exec(buffer);
      // A lone \r at the very end may be the first half of \r\n: wait for more.
      if (!m || (m[0] === "\r" && m.index === buffer.length - 1 && !final)) return;
      yield buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
    }
  };
  const take = (line: string): RawEvent | null => {
    if (line === "") {
      const out = data.length > 0 ? { event: event || "message", data: data.join("\n") } : null;
      event = "";
      data = [];
      return out;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      if (done) buffer += decoder.decode();
      for (const line of lineOf(done)) {
        const e = take(line);
        if (e) yield e;
      }
      if (done) {
        // A final event without its blank line is incomplete: the standard drops it.
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function wireError(v: unknown): WireError {
  if (isRecord(v) && typeof v["code"] === "string" && typeof v["message"] === "string") {
    return { code: v["code"], message: v["message"], retryable: v["retryable"] === true, ...(isRecord(v["details"]) ? { details: v["details"] } : {}) };
  }
  return { code: "upstream-error", message: "The hub sent an error this console could not read.", retryable: false };
}

/** One raw event as a chat event; null for kinds this console does not know (ignored, per the SSE convention). */
export function toChatEvent(raw: RawEvent): ChatStreamEvent | null {
  let data: unknown;
  try {
    data = JSON.parse(raw.data);
  } catch {
    return raw.event === "error" ? { type: "error", error: wireError(undefined) } : null;
  }
  if (!isRecord(data)) return null;
  switch (raw.event) {
    case "owner-message":
    case "reply":
      return isRecord(data["message"]) ? ({ type: raw.event, message: data["message"] } as unknown as ChatStreamEvent) : null;
    case "seat-changed":
      if (data["seatHidden"] === true) return { type: "seat-changed", move: { seatHidden: true } };
      return { type: "seat-changed", move: { seatHidden: false, from: String(data["from"] ?? ""), to: String(data["to"] ?? ""), reason: String(data["reason"] ?? "") } };
    case "seat":
      if (data["seatHidden"] === true) return { type: "seat", seatHidden: true };
      return { type: "seat", seatHidden: false, seatId: String(data["seatId"] ?? ""), label: String(data["label"] ?? ""), machine: String(data["machine"] ?? ""), model: String(data["model"] ?? "") };
    case "context":
      return { type: "context", report: data["report"] };
    case "text":
      return typeof data["text"] === "string" ? { type: "text", text: data["text"] } : null;
    case "error":
      return { type: "error", error: wireError(data["error"]), ...(data["stopped"] === true ? { stopped: true as const } : {}) };
    default:
      return null;
  }
}

/** The chat events of a reply stream, in order. */
export async function* readChatStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  for await (const raw of readEvents(body)) {
    const e = toChatEvent(raw);
    if (e) yield e;
  }
}
