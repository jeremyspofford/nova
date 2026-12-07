// A chat message on disk: one Markdown file per message, named by its id,
// in the same frontmatter format as memory files (core/memory/frontmatter.ts),
// so the owner can open, read and take his conversations with him.
//
//   ---
//   id: msg-mibx3k2a-7f3c9e01
//   provenance: {"source":{"kind":"conversation","ref":"s-..."},"createdAt":"...","namespace":"personal","author":{"kind":"owner","id":"..."}}
//   session: s-mibx2z0q-0b1c2d3e
//   role: owner
//   createdAt: 2026-12-06T10:00:00.000Z
//   seat: claude-sub                                     (agent messages)
//   seatLocation: cloud                                  (agent messages: where the seat ran)
//   sendId: 3f6c...                                      (the id the client made for this Send, if any)
//   inReplyTo: msg-...                                   (agent messages: the message it answers)
//   eol: crlf                                            (only when the text's line ends are all CRLF)
//   cutShort: true                                       (agent messages: stopped at the length limit)
//   usage: {"model":"...","inputTokens":120,"outputTokens":48,"costCents":0.4}
//   ---
//
//   The message text.
//
// The block is YAML, read and written by the memory frontmatter module
// (session, role, createdAt, seat and usage are its "extra" keys), so a
// message file edited in Obsidian stays readable.
//
// Line ends: the frontmatter module reads lines split on CRLF or LF and
// writes LF. A text whose every line end is CRLF is marked `eol: crlf` and
// read back with CRLF, so it round-trips exactly. A text that mixes CRLF and
// bare LF reads back with LF line ends (the words are kept; only the CR
// before a line feed is lost). A lone CR (not before a line feed) is kept.
//
// The text lives here and only here: the journal line for the message holds
// only its id and this file's path (docs/adr/0001-journal-holds-no-content.md),
// so deleting this file deletes the text.

import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Provenance } from "@nova/contracts/schemas/common";
import { parseMemoryFile, serializeMemoryFile, type ExtraKeys } from "../memory/frontmatter.ts";
import type { ChatMessageRecord } from "./types.ts";

/** Every line feed in the text comes after a CR, and there is at least one. */
const allCrlf = (t: string): boolean => t.includes("\r\n") && !/(^|[^\r])\n/.test(t);

export function serializeMessage(m: Omit<ChatMessageRecord, "path">): string {
  const crlf = allCrlf(m.text);
  const extra: ExtraKeys = [
    ["session", m.sessionId],
    ["role", m.role],
    ["createdAt", m.createdAt],
  ];
  if (m.seatId !== undefined) extra.push(["seat", m.seatId]);
  if (m.seatLocation !== undefined) extra.push(["seatLocation", m.seatLocation]);
  if (m.usage !== undefined) extra.push(["usage", m.usage]);
  if (m.cutShort) extra.push(["cutShort", true]);
  if (m.sendId !== undefined) extra.push(["sendId", m.sendId]);
  if (m.inReplyTo !== undefined) extra.push(["inReplyTo", m.inReplyTo]);
  if (crlf) extra.push(["eol", "crlf"]);
  return serializeMemoryFile({ id: m.id, provenance: m.provenance, body: crlf ? m.text.replace(/\r\n/g, "\n") : m.text, extra });
}

export function parseMessage(text: string, path: string): { ok: true; message: ChatMessageRecord } | { ok: false; problem: string } {
  const f = parseMemoryFile(text);
  if (!f.ok) return f;
  const fields = new Map<string, unknown>(f.file.extra);
  const sessionId = fields.get("session");
  const role = fields.get("role");
  const createdAt = fields.get("createdAt");
  if (typeof sessionId !== "string" || sessionId === "") return { ok: false, problem: 'no "session"' };
  if (role !== "owner" && role !== "agent") return { ok: false, problem: '"role" must be owner or agent' };
  if (typeof createdAt !== "string") return { ok: false, problem: 'no "createdAt"' };
  const usage = fields.get("usage");
  const seat = fields.get("seat");
  const seatLocation = fields.get("seatLocation");
  const sendId = fields.get("sendId");
  const inReplyTo = fields.get("inReplyTo");
  const body = fields.get("eol") === "crlf" ? f.file.body.replace(/\n/g, "\r\n") : f.file.body;
  return {
    ok: true,
    message: {
      id: f.file.id,
      sessionId,
      role,
      text: body,
      createdAt,
      provenance: f.file.provenance as Provenance,
      ...(typeof seat === "string" && seat !== "" ? { seatId: seat } : {}),
      ...(seatLocation === "local" || seatLocation === "cloud" ? { seatLocation } : {}),
      ...(usage !== null && typeof usage === "object" && !Array.isArray(usage) ? { usage: usage as LlmUsage } : {}),
      ...(fields.get("cutShort") === true ? { cutShort: true as const } : {}),
      ...(typeof sendId === "string" && sendId !== "" ? { sendId } : {}),
      ...(typeof inReplyTo === "string" && inReplyTo !== "" ? { inReplyTo } : {}),
      path,
    },
  };
}
