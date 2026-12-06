// The memory file format: Markdown with a YAML frontmatter block.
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
// The block is YAML 1.2 (core schema), read with the `yaml` package, so any
// YAML a person or a tool writes is read: Obsidian's Properties panel
// rewrites the block in block style (`tags:\n  - hub`, nested maps, quoted
// or plain strings), and the memory stays the same memory. Nova writes its
// own keys one per line as JSON flow values (JSON is valid YAML 1.2), so
// Obsidian and any YAML reader read the files Nova writes.
//
// Parsing is defensive: the file may hold anything.
// - Core schema only: no custom tags, and no explicit tag at all (`!!binary`,
//   `!!str`, `!foo`): a tagged node is a problem, not a value.
// - No timestamp type: `createdAt: 2026-12-05T14:03:00Z` stays a string, so
//   the schema check sees what the file says.
// - Duplicate keys and non-string keys are problems.
// - Aliases are limited (MAX_ALIASES) and nesting is limited (MAX_DEPTH);
//   an alias bomb or a deeply nested value is a problem, never a crash or a
//   hang. The file's size is limited by the store before it gets here.
//
// Rules a person editing by hand needs:
// - The file starts with a line "---" and the block ends at the next "---".
// - id and provenance are required. tags may be a list or plain text
//   ("tags: hub, hardware"). id, title and tags are text: a plain `title: 2026`
//   is the text "2026".
// - lastEdit (written by Nova on an update: when, who, through what) is optional.
// - Other keys (e.g. Obsidian's "aliases", "cssclasses") are kept, with their
//   values, when Nova rewrites the file (Nova writes them back as YAML; comments
//   and the block's own layout are not kept).
//
// A parse problem names a line number and a reason (a YAML error code), never
// the file's text: problems are logged and returned by scan().

import { isCollection, isMap, isScalar, LineCounter, parseDocument, stringify, visit, type Document, type DocumentOptions, type Node as YamlNode, type ParseOptions, type SchemaOptions } from "yaml";

/** Keys Nova does not use, with their values, in file order. */
export type ExtraKeys = [string, unknown][];

export interface MemoryFile {
  id: string;
  title?: string;
  tags?: string[];
  provenance: unknown;
  /** The latest edit through Nova (schema MemoryEdit), if any. */
  lastEdit?: unknown;
  body: string;
  /** Keys Nova does not use, kept when Nova rewrites the file. */
  extra: ExtraKeys;
}

export type ParseResult = { ok: true; file: MemoryFile } | { ok: false; problem: string };

/** At most this many alias expansions per file (yaml's maxAliasCount). */
export const MAX_ALIASES = 16;
/** At most this many collections nested in one another. */
export const MAX_DEPTH = 32;

const NOVA_KEYS = new Set(["id", "title", "tags", "provenance", "lastEdit"]);

const PARSE_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  version: "1.2",
  schema: "core",
  customTags: [],
  merge: false,
  strict: true,
  uniqueKeys: true,
  stringKeys: true,
  intAsBigInt: false,
  prettyErrors: false,
};

const STRINGIFY_OPTIONS = { version: "1.2", schema: "core", lineWidth: 0, aliasDuplicateObjects: false } as const;

/** A scalar node's text: the string, or for a plain number/boolean the text as written ("2026", not 2026). Null for null or a collection. */
function text(node: unknown): string | null | undefined {
  if (node === null || node === undefined) return null;
  if (!isScalar(node)) return undefined;
  if (typeof node.value === "string") return node.value;
  if (node.value === null) return null;
  return node.source !== undefined ? String(node.source) : String(node.value);
}

export function parseMemoryFile(input: string): ParseResult {
  const lines = input.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { ok: false, problem: 'no frontmatter: the file must start with a line "---"' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { ok: false, problem: 'frontmatter is not closed by a second "---" line' };

  const block = lines.slice(1, end).join("\n");
  // Line numbers are the file's: the block starts on line 2.
  const counter = new LineCounter();
  const lineOf = (offset: number | undefined) => (offset === undefined ? 2 : counter.linePos(offset).line + 1);
  let doc: Document.Parsed;
  try {
    doc = parseDocument(block, { ...PARSE_OPTIONS, lineCounter: counter });
  } catch (e) {
    // Never quote the file: only the error's code.
    return { ok: false, problem: `frontmatter is not valid YAML (${yamlCode(e)})` };
  }
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) return { ok: false, problem: `frontmatter is not valid YAML (${problem.code}, line ${lineOf(problem.pos?.[0])})` };

  // No explicit tags (core schema only), and a bounded depth.
  let refused: string | undefined;
  visit(doc, {
    Node(_key, node, path) {
      const n = node as YamlNode;
      if (n.tag !== undefined) {
        refused = `frontmatter line ${lineOf(n.range?.[0])} has a YAML tag (e.g. !!binary or !something); tags are not allowed in a memory's frontmatter`;
        return visit.BREAK;
      }
      if (isCollection(n) && path.filter((p) => isCollection(p)).length >= MAX_DEPTH) {
        refused = `frontmatter line ${lineOf(n.range?.[0])} nests deeper than ${MAX_DEPTH} levels`;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (refused !== undefined) return { ok: false, problem: refused };

  const contents = doc.contents;
  if (contents !== null && !isMap(contents)) {
    return { ok: false, problem: `frontmatter line ${lineOf(contents.range?.[0])} is not "key: value": the block must be a list of properties` };
  }
  let js: unknown;
  try {
    js = doc.toJS({ maxAliasCount: MAX_ALIASES });
  } catch (e) {
    return { ok: false, problem: `frontmatter cannot be read (${e instanceof ReferenceError ? "too many aliases" : yamlCode(e)})` };
  }
  const values = new Map<string, unknown>(js !== null && typeof js === "object" ? Object.entries(js as Record<string, unknown>) : []);
  const nodes = new Map<string, unknown>();
  const extra: ExtraKeys = [];
  for (const pair of contents?.items ?? []) {
    const key = isScalar(pair.key) ? pair.key.value : pair.key;
    if (typeof key !== "string") return { ok: false, problem: "frontmatter has a key that is not text" };
    if (NOVA_KEYS.has(key)) nodes.set(key, pair.value);
    else extra.push([key, values.get(key)]);
  }

  const id = text(nodes.get("id"));
  if (typeof id !== "string" || id === "") return { ok: false, problem: 'frontmatter has no "id"' };
  if (!nodes.has("provenance")) return { ok: false, problem: 'frontmatter has no "provenance": every memory says where it came from' };
  const title = nodes.has("title") ? text(nodes.get("title")) : null;
  if (title === undefined) return { ok: false, problem: '"title" must be text' };
  let tags: string[] | undefined;
  const tagNode = nodes.get("tags");
  if (nodes.has("tags") && tagNode !== null) {
    const plain = text(tagNode);
    if (typeof plain === "string") tags = plain.split(",").map((t) => t.trim()).filter(Boolean);
    else if (plain === undefined) {
      const items = isCollection(tagNode) && !isMap(tagNode) ? tagNode.items.map((i) => text(i)) : [undefined];
      if (items.some((t) => typeof t !== "string")) {
        return { ok: false, problem: '"tags" must be a list of text, e.g. ["hub", "hardware"] or hub, hardware' };
      }
      tags = items as string[];
    }
  }

  // One blank line after the block is formatting, not content.
  let bodyLines = lines.slice(end + 1);
  if (bodyLines[0] === "") bodyLines = bodyLines.slice(1);
  const file: MemoryFile = { id, provenance: values.get("provenance") ?? null, body: bodyLines.join("\n"), extra };
  if (typeof title === "string" && title !== "") file.title = title;
  if (tags !== undefined && tags.length > 0) file.tags = tags;
  if (nodes.has("lastEdit")) file.lastEdit = values.get("lastEdit");
  return { ok: true, file };
}

export function serializeMemoryFile(f: MemoryFile): string {
  const head = ["---", `id: ${f.id}`];
  if (f.title !== undefined) head.push(`title: ${JSON.stringify(f.title)}`);
  if (f.tags !== undefined && f.tags.length > 0) head.push(`tags: ${JSON.stringify(f.tags)}`);
  head.push(`provenance: ${JSON.stringify(f.provenance)}`);
  if (f.lastEdit !== undefined) head.push(`lastEdit: ${JSON.stringify(f.lastEdit)}`);
  for (const [key, value] of f.extra) head.push(stringify(new Map([[key, value]]), STRINGIFY_OPTIONS).replace(/\n$/, ""));
  head.push("---", "");
  return `${head.join("\n")}\n${f.body}`;
}

/** A thrown error's YAML code, or a generic word: never its message (it can quote the file). */
function yamlCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Z_]{1,40}$/.test(code)) return code;
  return e instanceof RangeError ? "RESOURCE_EXHAUSTION" : "error";
}
