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
//   usage: {"model":"...","inputTokens":120,"outputTokens":48,"costCents":0.4}
//   ---
//
//   The message text.
//
// The block is YAML, read and written by the memory frontmatter module
// (session, role, createdAt, seat and usage are its "extra" keys), so a
// message file edited in Obsidian stays readable.
//
// The text lives here and only here: the journal line for the message holds
// only its id and this file's path (docs/adr/0001-journal-holds-no-content.md),
// so deleting this file deletes the text.

import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Provenance } from "@nova/contracts/schemas/common";
import { parseMemoryFile, serializeMemoryFile, type ExtraKeys } from "../memory/frontmatter.ts";
import type { ChatMessageRecord } from "./types.ts";

export function serializeMessage(m: Omit<ChatMessageRecord, "path">): string {
  const extra: ExtraKeys = [
    ["session", m.sessionId],
    ["role", m.role],
    ["createdAt", m.createdAt],
  ];
  if (m.seatId !== undefined) extra.push(["seat", m.seatId]);
  if (m.usage !== undefined) extra.push(["usage", m.usage]);
  return serializeMemoryFile({ id: m.id, provenance: m.provenance, body: m.text, extra });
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
  return {
    ok: true,
    message: {
      id: f.file.id,
      sessionId,
      role,
      text: f.file.body,
      createdAt,
      provenance: f.file.provenance as Provenance,
      ...(typeof seat === "string" && seat !== "" ? { seatId: seat } : {}),
      ...(usage !== null && typeof usage === "object" && !Array.isArray(usage) ? { usage: usage as LlmUsage } : {}),
      path,
    },
  };
}
