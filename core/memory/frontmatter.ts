// The memory file format: Markdown with a small frontmatter block.
//
//   ---
//   id: m-mibx3k2a-7f3c9e01d2
//   title: "Beelink is the always-on hub"
//   tags: ["hardware", "hub"]
//   provenance: {"source":{"kind":"owner-edit","ref":"hub-api"},"createdAt":"2026-12-05T14:03:00Z",...}
//   ---
//
//   The Beelink mini PC is the always-on hub. ...
//
// Why not a YAML library: one line per key, each value either JSON or a bare
// string to the end of the line, is the whole format. JSON is a subset of
// YAML 1.2 flow style, so Obsidian and any YAML reader still read these files
// (row #7: Obsidian works on the same files), while Nova parses them with a
// few lines of code and no dependency, and rejects anything it does not
// understand instead of guessing.
//
// Rules a person editing by hand needs:
// - The file starts with a line "---" and the block ends at the next "---".
// - Each line is "key: value". A value starting with ", [ or { is JSON;
//   anything else is plain text. Blank lines and lines starting with # are ignored.
// - id and provenance are required. tags may also be written plain: "tags: hub, hardware".
// - lastEdit (written by Nova on an update: when, who, through what) is optional.
// - Other keys (e.g. Obsidian's "aliases") are kept as they are when Nova
//   rewrites the file.
//
// A parse problem names a line number and a reason, never the file's text:
// problems are logged and returned by scan(), and the file may hold anything.

export interface MemoryFile {
  id: string;
  title?: string;
  tags?: string[];
  provenance: unknown;
  /** The latest edit through Nova (schema MemoryEdit), if any. */
  lastEdit?: unknown;
  body: string;
  /** Keys Nova does not use, kept verbatim ("key: value" lines). */
  extra: string[];
}

export type ParseResult = { ok: true; file: MemoryFile } | { ok: false; problem: string };

const KEY = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s(.*))?$/;

function value(raw: string): { ok: true; v: unknown } | { ok: false } {
  const t = raw.trim();
  if (t.startsWith('"') || t.startsWith("[") || t.startsWith("{")) {
    try {
      return { ok: true, v: JSON.parse(t) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, v: t };
}

export function parseMemoryFile(text: string): ParseResult {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { ok: false, problem: 'no frontmatter: the file must start with a line "---"' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { ok: false, problem: 'frontmatter is not closed by a second "---" line' };

  const fields = new Map<string, unknown>();
  const extra: string[] = [];
  for (let i = 1; i < end; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const m = KEY.exec(line);
    // Never quote the line: a problem report must not carry what the file says.
    if (!m) return { ok: false, problem: `frontmatter line ${i + 1} is not "key: value"` };
    const key = m[1]!;
    const raw = m[2] ?? "";
    if (!["id", "title", "tags", "provenance", "lastEdit"].includes(key)) {
      extra.push(line);
      continue;
    }
    if (fields.has(key)) return { ok: false, problem: `frontmatter has "${key}" twice` };
    const v = value(raw);
    if (!v.ok) return { ok: false, problem: `frontmatter "${key}" (line ${i + 1}) is not valid JSON` };
    fields.set(key, v.v);
  }

  const id = fields.get("id");
  if (typeof id !== "string" || id === "") return { ok: false, problem: 'frontmatter has no "id"' };
  if (!fields.has("provenance")) return { ok: false, problem: 'frontmatter has no "provenance": every memory says where it came from' };
  const title = fields.get("title");
  if (title !== undefined && typeof title !== "string") return { ok: false, problem: '"title" must be text' };
  let tags = fields.get("tags");
  if (typeof tags === "string") tags = tags.split(",").map((t) => t.trim()).filter(Boolean);
  if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== "string"))) {
    return { ok: false, problem: '"tags" must be a list of text, e.g. ["hub", "hardware"] or hub, hardware' };
  }

  // One blank line after the block is formatting, not content.
  let bodyLines = lines.slice(end + 1);
  if (bodyLines[0] === "") bodyLines = bodyLines.slice(1);
  const file: MemoryFile = { id, provenance: fields.get("provenance"), body: bodyLines.join("\n"), extra };
  if (title !== undefined && title !== "") file.title = title as string;
  if (tags !== undefined && (tags as string[]).length > 0) file.tags = tags as string[];
  if (fields.has("lastEdit")) file.lastEdit = fields.get("lastEdit");
  return { ok: true, file };
}

export function serializeMemoryFile(f: MemoryFile): string {
  const head = ["---", `id: ${f.id}`];
  if (f.title !== undefined) head.push(`title: ${JSON.stringify(f.title)}`);
  if (f.tags !== undefined && f.tags.length > 0) head.push(`tags: ${JSON.stringify(f.tags)}`);
  head.push(`provenance: ${JSON.stringify(f.provenance)}`);
  if (f.lastEdit !== undefined) head.push(`lastEdit: ${JSON.stringify(f.lastEdit)}`);
  head.push(...f.extra, "---", "");
  return `${head.join("\n")}\n${f.body}`;
}
