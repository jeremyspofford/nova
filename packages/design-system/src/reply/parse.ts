// Reading a reply's Markdown. The text is a model's, so it is hostile input.
//
// @lezer/markdown gives positions in the text and never any HTML; ReplyText
// makes React elements from them. Switched off in it: raw HTML; underlined
// headings and link references, which change the meaning of text above them
// (a reply still being written must not change what is already shown).
// Everything it is given is bounded: its inline parser and its nesting are
// quadratic on text made to be slow.

import { parser, Table } from "@lezer/markdown";

/** A paragraph, heading or table cell longer than this is shown without inline formatting. */
const MAX_INLINE = 8000;
/** A reply, or the part of it still being written, longer than this is plain text. */
export const MAX_TEXT = 400_000;
/** Quotes and lists opened on one line; more of them and it is plain text. */
const MAX_MARKS = 24;

const md = parser.configure([Table, { remove: ["SetextHeading", "HTMLBlock", "HTMLTag", "LinkReference"] }]);
const inline = md.parseInline.bind(md);
md.parseInline = (text, offset) => (text.length > MAX_INLINE ? [] : inline(text, offset));

export type Tree = ReturnType<typeof md.parse>;
export type Node = Tree["topNode"];

/** The text's structure, or null when it is to be shown as plain text. */
export function parse(text: string): Tree | null {
  if (text.length > MAX_TEXT || nestedTooDeep(text)) return null;
  try {
    return md.parse(text);
  } catch {
    return null; // Nested deeper than the stack.
  }
}

function nestedTooDeep(text: string): boolean {
  for (let at = 0; at < text.length; ) {
    let marks = 0;
    for (let i = at; i < text.length; i++) {
      const c = text[i]!;
      if (c === " " || c === "\t" || (c >= "0" && c <= "9")) continue;
      if (!">-+*.)".includes(c)) break;
      // All but ">" need a space after them: a line of dashes is no list.
      if (c !== ">" && text[i + 1] !== " " && text[i + 1] !== "\t") break;
      if (++marks > MAX_MARKS) return true;
    }
    const nl = text.indexOf("\n", at);
    if (nl < 0) return false;
    at = nl + 1;
  }
  return false;
}

export function children(node: Node): Node[] {
  const out: Node[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
}

const CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

/** The last paragraph, code block, table or such. */
function lastLeaf(tree: Tree): Node | null {
  let n: Node | null = tree.topNode;
  while (n && CONTAINERS.has(n.name)) n = n.lastChild;
  return n;
}

/** A line that so far is only marks: what it starts (a list, a rule, a fence, a heading) is not known yet. */
const ONLY_MARKS = /^[\s>*+\-=_#~`|:.)\d]*$/;
/** What a line of a quote or list starts with. */
const LINE_START = /^[\s>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*/;

/** How far past a "[" to look for its "]": no link's words are longer. */
const WORDS_MAX = 500;

/**
 * A reply still being written, as it can be shown now: without what could
 * still become something else (half a link, a table without its second line),
 * and with what is open (bold, code) closed at its end. So nothing shown has
 * to change when the rest arrives.
 */
export function settleEnd(text: string): string {
  // A web address still being written is no address yet: a click on it would go to a shorter one.
  const address = /(?:^|[^\p{L}\p{N}])(h(?:t(?:t(?:p(?:s?(?::(?:\/(?:\/\S*)?)?)?)?)?)?)?)$/iu.exec(text);
  if (address) text = text.slice(0, text.length - address[1]!.length);
  const nl = text.lastIndexOf("\n") + 1;
  const line = text.slice(nl);
  let shown = text.slice(0, nl);
  const before = parse(shown);
  if (!before) return text;
  const last = lastLeaf(before);
  const open = last !== null && last.to >= shown.length - 1;
  if (last?.name === "FencedCode" && open && last.getChildren("CodeMark").length < 2) {
    return /^[\s>]*[`~]*$/.test(line) ? shown : text;
  }
  const bare = line.slice(LINE_START.exec(line)![0].length);
  if (!ONLY_MARKS.test(line) && !bare.startsWith("|") && !bare.startsWith("```") && !bare.startsWith("~~~")) shown = text;
  else if (last?.name === "Paragraph" && open) {
    // Perhaps a table's first line: which it is, the next line says.
    const lines = shown.slice(last.from, last.to).split("\n").map((l) => l.trimStart());
    if (lines.at(-1)!.startsWith("|") && !lines.at(-2)?.startsWith("|")) shown = shown.slice(0, shown.lastIndexOf("\n", shown.length - 2) + 1);
  }
  const tree = parse(shown);
  const leaf = tree && lastLeaf(tree);
  if (!leaf || (leaf.name !== "Paragraph" && !leaf.name.startsWith("ATXHeading")) || leaf.to < shown.trimEnd().length || leaf.to - leaf.from > MAX_INLINE) return shown;
  const { end, close } = openMarks(shown.slice(leaf.from));
  return close === "" && end === shown.length - leaf.from ? shown : shown.slice(0, leaf.from + end).trimEnd() + close;
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** In a paragraph's text: where what is not known yet starts (`end`), and what closes the bold, italic or code open there. */
function openMarks(s: string): { end: number; close: string } {
  const stack: { mark: string; at: number }[] = [];
  const done = (end: number, code = "") => ({
    end,
    close: code + stack.filter((o) => o.at + o.mark.length < end && (o.mark.length > 1 || end - o.at < 400)).map((o) => o.mark).reverse().join(""),
  });
  const run = (i: number) => {
    let n = 1;
    while (s[i + n] === s[i]) n++;
    return n;
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i]!;
    if (c === "\\") {
      if (i + 1 === s.length) return done(i);
      i += 2;
    } else if (c === "`") {
      const n = run(i);
      if (i + n === s.length) return done(i);
      let j = i + n;
      for (;;) {
        j = s.indexOf("`", j);
        if (j < 0) return done(s.length, "`".repeat(n));
        const m = run(j);
        // The closing one, as far as it has come.
        if (j + m === s.length && m <= n) return done(j, "`".repeat(n));
        j += m;
        if (m === n) break;
      }
      i = j;
    } else if (c === "[") {
      const from = s[i - 1] === "!" ? i - 1 : i;
      let depth = 0;
      let j = i;
      // A link's words are not this long: looking no further keeps many "[" from costing a pass each over all of it.
      const end = Math.min(s.length, i + WORDS_MAX);
      for (; j < end; j++) {
        if (s[j] === "\\") j++;
        else if (s[j] === "[") depth++;
        else if (s[j] === "]" && --depth === 0) break;
      }
      if (j >= end && end < s.length) {
        i++;
        continue;
      }
      if (j >= s.length - 1) {
        // No "]" yet, or nothing after it. A bracket this long is no link.
        if (s.length - i < 300) return done(from);
        i++;
        continue;
      }
      if (s[j + 1] !== "(") {
        i = j + 1;
        continue;
      }
      // "[words](<address": its "<" is still open, so where it goes is not known yet.
      if (s[j + 2] === "<" && s.indexOf(">", j + 3) < 0 && s.length - j < 2100) return done(from);
      const close = closing(s, j + 1);
      if (close < 0 && !/\s/.test(s.slice(j + 2)) && s.length - j < 2100) return done(from);
      i = close < 0 ? j + 2 : close + 1;
    } else if (c === "!" && i + 1 === s.length) return done(i);
    else if (c === "&") {
      if (/^&#?\w{0,8}$/.test(s.slice(i, i + 12))) return done(i);
      i++;
    } else if (c === "*" || c === "_") {
      const n = run(i);
      const [prev, next] = [s[i - 1], s[i + n]];
      if (next === undefined) return done(i);
      const canOpen = !isSpace(next) && !isWord(prev);
      const canClose = !isSpace(prev) && !(c === "_" && isWord(next));
      let left = n;
      while (canClose && left > 0 && stack.at(-1)?.mark[0] === c && stack.at(-1)!.mark.length <= left) left -= stack.pop()!.mark.length;
      // Three is bold and italic.
      if (canOpen && left > 0 && left <= 3) for (const m of left === 3 ? [2, 1] : [left]) stack.push({ mark: c.repeat(m), at: i + n - m });
      i += n;
    } else i++;
  }
  return done(s.length);
}

/** Where the bracket opened at `at` closes, or -1. An address may have brackets in it; none is longer than this looks. */
function closing(s: string, at: number): number {
  let depth = 0;
  for (let i = at; i < s.length && i < at + 2100; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Characters that turn the text after them around ("Sign in (moc.elgoog.com)" shown as "...(moc.google.com)"): a reply never has them. */
export const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Combining marks kept on one letter: enough for any script's accents; a longer run is one unbreakable, ever-wider glyph. */
export const MARKS_MAX = 4;
/** The combining marks past `MARKS_MAX` on one letter (or on nothing). */
export const MARKS_OVER = new RegExp(`(?<=\\p{M}{${MARKS_MAX}})\\p{M}+`, "gu");

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", laquo: "\u00ab", raquo: "\u00bb", bull: "\u2022", middot: "\u00b7",
  times: "\u00d7", divide: "\u00f7", deg: "\u00b0", plusmn: "\u00b1", le: "\u2264", ge: "\u2265", ne: "\u2260", larr: "\u2190", rarr: "\u2192", euro: "\u20ac", pound: "\u00a3",
};

/** "&amp;" as "&"; one it does not know stays as written. */
export function entity(written: string): string {
  const name = written.slice(1, -1);
  if (name[0] !== "#") return Object.hasOwn(NAMED, name) ? NAMED[name]! : written;
  const n = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  if (n === 0x061c || n === 0x200e || n === 0x200f || (n >= 0x202a && n <= 0x202e) || (n >= 0x2066 && n <= 0x2069)) return "";
  // A combining mark written as an entity could stack past MARKS_MAX unseen: dropped.
  if (/^\p{M}$/u.test(String.fromCodePoint(n >= 0 && n <= 0x10ffff ? n : 0))) return "";
  return n >= 32 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : written;
}

export interface Destination {
  href: string;
  host: string;
}

/** Where a link really goes, when it may be a link at all: http or https, and no name or password in it ("https://bank.com@evil.com"). */
export function destination(written: string): Destination | null {
  if (written.length > 2000 || !/^https?:\/\//i.test(written)) return null;
  try {
    const u = new URL(written);
    return (u.protocol === "https:" || u.protocol === "http:") && u.username === "" && u.password === "" && u.hostname !== "" ? { href: u.href, host: u.host } : null;
  } catch {
    return null;
  }
}

/** The web addresses written out in plain text. */
export function findUrls(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (let at = text.indexOf("http"); at >= 0; at = text.indexOf("http", at)) {
    const scheme = text.startsWith("://", at + 4) ? 7 : text.startsWith("s://", at + 4) ? 8 : 0;
    if (scheme === 0 || isWord(text[at - 1])) {
      at += 4;
      continue;
    }
    let to = at + scheme;
    let parens = 0;
    for (; to < text.length; to++) {
      const c = text[to]!;
      if (isSpace(c) || "<>\"`|\\".includes(c)) break;
      if (c === "(") parens++;
      // A ")" that closes nothing in it is the sentence's.
      if (c === ")" && --parens < 0) break;
    }
    while (to > at + scheme && ".,;:!?'*_".includes(text[to - 1]!)) to--;
    if (to > at + scheme) out.push({ from: at, to });
    at = Math.max(to, at + 4);
  }
  return out;
}
