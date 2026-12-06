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
// - Duplicate keys and non-string keys are problems. Duplicates are found
//   here, with a Set per map (linear): yaml's own uniqueKeys check compares
//   every key with every other, and 134k keys took minutes.
// - Bounded before and while it is parsed, so a hostile file costs
//   milliseconds: the block is at most MAX_FRONTMATTER_BYTES and
//   MAX_TOP_KEYS lines at column 0 (checked on the text, before parsing),
//   and at most MAX_NODES values. Aliases are limited (MAX_ALIASES) and
//   nesting is limited (MAX_DEPTH). Anything over is a problem, never a crash
//   or a hang. The file's size is limited by the store before it gets here.
//
// Rules a person editing by hand needs:
// - The file starts with a line "---" and the block ends at the next line
//   "---" at column 0 (an indented "---" is inside a value).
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
/** The frontmatter block (between the "---" lines) is at most this many bytes, apart from the body. */
export const MAX_FRONTMATTER_BYTES = 64 * 1024;
/** At most this many lines at column 0 (top-level properties) in the block. */
export const MAX_TOP_KEYS = 1000;
/** At most this many values (scalars, lists, maps, keys included) in the block. */
export const MAX_NODES = 10_000;

const NOVA_KEYS = new Set(["id", "title", "tags", "provenance", "lastEdit"]);

const PARSE_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  version: "1.2",
  schema: "core",
  customTags: [],
  merge: false,
  strict: true,
  uniqueKeys: false, // checked below with a Set per map: yaml's own check is quadratic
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

/** A delimiter line: "---" at column 0 (trailing spaces allowed). */
const isDelimiter = (l: string | undefined) => l !== undefined && l.trimEnd() === "---";

/** Whether the text starts with a frontmatter block's opening line (it may not parse). A file without one is a plain note. */
export function hasFrontmatter(text: string): boolean {
  const nl = text.indexOf("\n");
  return isDelimiter((nl < 0 ? text : text.slice(0, nl)).replace(/^\uFEFF/, "").replace(/\r$/, ""));
}

/** The frontmatter block's lines and where it ends, or why there is none. Never reads past MAX_FRONTMATTER_BYTES of block. */
function splitBlock(input: string): { lines: string[]; end: number } | { problem: string } {
  const lines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!isDelimiter(lines[0])) return { problem: 'no frontmatter: the file must start with a line "---"' };
  let bytes = 0;
  let top = 0;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (isDelimiter(l)) return { lines, end: i };
    bytes += Buffer.byteLength(l, "utf8") + 1;
    if (bytes > MAX_FRONTMATTER_BYTES) return { problem: `frontmatter is larger than ${MAX_FRONTMATTER_BYTES / 1024} KiB, the limit for a memory's properties (the body has its own limit)` };
    // A line at column 0 that is not blank, a comment or a list item starts a top-level property.
    if (l !== "" && !/^[\s#]/.test(l) && !/^-(\s|$)/.test(l) && ++top > MAX_TOP_KEYS) {
      return { problem: `frontmatter has more than ${MAX_TOP_KEYS} properties, the limit for a memory` };
    }
  }
  return { problem: 'frontmatter is not closed by a second "---" line' };
}

/**
 * The id a file's frontmatter names on its own "id:" line, read leniently
 * from its first MAX_FRONTMATTER_BYTES even when the block does not parse
 * (or the file is too big to read whole). Null when there is no such line.
 * Only used to recognise a known memory's file that a hand edit broke.
 */
export function sniffId(head: string): string | null {
  const lines = head.replace(/^\uFEFF/, "").slice(0, MAX_FRONTMATTER_BYTES).split(/\r?\n/);
  if (!isDelimiter(lines[0])) return null;
  for (let i = 1; i < lines.length && !isDelimiter(lines[i]); i++) {
    const m = /^id:[ \t]*(.*?)[ \t]*$/.exec(lines[i]!);
    if (m) {
      const v = m[1]!;
      const q = /^"(.*)"$/.exec(v) ?? /^'(.*)'$/.exec(v);
      return q ? q[1]! : v;
    }
  }
  return null;
}

export function parseMemoryFile(input: string): ParseResult {
  const split = splitBlock(input);
  if ("problem" in split) return { ok: false, problem: split.problem };
  const { lines, end } = split;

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

  // No explicit tags (core schema only), no repeated key in any map, a bounded depth and a bounded number of values.
  let refused: string | undefined;
  let count = 0;
  visit(doc, {
    Node(_key, node, path) {
      const n = node as YamlNode;
      if (++count > MAX_NODES) {
        refused = `frontmatter has more than ${MAX_NODES} values, the limit for a memory`;
        return visit.BREAK;
      }
      if (n.tag !== undefined) {
        refused = `frontmatter line ${lineOf(n.range?.[0])} has a YAML tag (e.g. !!binary or !something); tags are not allowed in a memory's frontmatter`;
        return visit.BREAK;
      }
      if (isCollection(n) && path.filter((p) => isCollection(p)).length >= MAX_DEPTH) {
        refused = `frontmatter line ${lineOf(n.range?.[0])} nests deeper than ${MAX_DEPTH} levels`;
        return visit.BREAK;
      }
      if (isMap(n)) {
        const keys = new Set<string>();
        for (const pair of n.items) {
          // stringKeys: every key is a scalar holding text; a key that is not (a list as a key) is refused below or by the schema.
          if (!isScalar(pair.key)) continue;
          const k = String(pair.key.value);
          if (keys.has(k)) {
            refused = `frontmatter is not valid YAML (DUPLICATE_KEY, line ${lineOf(pair.key.range?.[0])}): each property may appear once`;
            return visit.BREAK;
          }
          keys.add(k);
        }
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
