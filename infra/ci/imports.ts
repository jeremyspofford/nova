// Extracts module specifiers from TypeScript/JavaScript source without the
// TypeScript compiler API (TS 7's native compiler has no JS API yet).
//
// A small tokenizer drops comments and understands strings, template
// literals (with nested `${}` code) and regex literals, so an `import`
// written inside a comment or a string is never reported. Every form that
// creates a dependency is reported, including type-only ones:
//   import x from "m"; import "m"; import type { T } from "m";
//   export * from "m"; export { a } from "m"; export type { T } from "m";
//   import("m"); typeof import("m"); require("m"); import x = require("m");
//   /// <reference path="f.d.ts" />; /// <reference types="pkg" />
//
// A dynamic import() or require() whose argument is not one plain string
// literal (a template with a substitution, a concatenation, a variable) is
// reported with `nonLiteral: true`: its target cannot be known statically, so
// the boundary check fails closed on it in every restricted zone. A template
// literal with no substitution counts as a plain string.

export interface ImportRef {
  specifier: string;
  line: number;
  /** Set when a dynamic import()/require() argument is not one plain string literal. */
  nonLiteral?: true;
}

/** Specifier shown for a dynamic import whose target is not a plain literal. */
export const NON_LITERAL = "<not a plain string literal>";

type Token =
  | { kind: "word"; value: string; line: number }
  | { kind: "punct"; value: string; line: number }
  | { kind: "string"; value: string; line: number }
  | { kind: "template"; line: number; value?: string } // value only when it has no substitution
  | { kind: "reference"; value: string; line: number } // /// <reference path|types="..." />
  | { kind: "regex"; line: number }
  | { kind: "number"; line: number };

const REGEX_AFTER_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await",
]);

function isIdentStart(c: string): boolean {
  return /[A-Za-z_$\u0080-￿]/.test(c);
}
function isIdentPart(c: string): boolean {
  return /[A-Za-z0-9_$\u0080-￿]/.test(c);
}

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  // Stack of brace depths for template literal `${ ... }` nesting. When a
  // `}` closes the brace that opened a substitution, template scanning resumes.
  const templateStack: number[] = [];
  let braceDepth = 0;

  const regexAllowed = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === "word") return REGEX_AFTER_WORDS.has(prev.value);
    if (prev.kind === "punct") return prev.value !== ")" && prev.value !== "]" && prev.value !== "}";
    return false;
  };

  // Scans template characters from i (just after ` or after the } closing a
  // substitution). Stops at the closing ` or a `${`; returns the text read
  // when it reached the closing ` (null when it stopped at a substitution).
  const scanTemplate = (): string | null => {
    let text = "";
    while (i < src.length) {
      const c = src[i]!;
      if (c === "\\") { text += src[i + 1] ?? ""; i += 2; continue; }
      if (c === "\n") line++;
      if (c === "`") { i++; return text; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        braceDepth++;
        templateStack.push(braceDepth);
        return null;
      }
      text += c;
      i++;
    }
    return text;
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }

    if (c === "/" && src[i + 1] === "/") {
      const start = i;
      while (i < src.length && src[i] !== "\n") i++;
      const ref = /^\/\/\/\s*<reference\s+(path|types)\s*=\s*(["'])(.*?)\2/.exec(src.slice(start, i));
      if (ref) {
        // A path is relative to this file even without a leading "./".
        const value = ref[1] === "path" && !/^[./]/.test(ref[3]!) ? `./${ref[3]}` : ref[3]!;
        tokens.push({ kind: "reference", value, line });
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const startLine = line;
      let value = "";
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") { value += src[i + 1] ?? ""; i += 2; continue; }
        if (src[i] === "\n") break; // unterminated; stop at line end
        value += src[i];
        i++;
      }
      i++;
      tokens.push({ kind: "string", value, line: startLine });
      continue;
    }
    if (c === "`") {
      const token: Token = { kind: "template", line };
      tokens.push(token);
      i++;
      const text = scanTemplate();
      if (text !== null) token.value = text;
      continue;
    }
    if (c === "/" && regexAllowed()) {
      const startLine = line;
      i++;
      let inClass = false;
      while (i < src.length && src[i] !== "\n") {
        const r = src[i]!;
        if (r === "\\") { i += 2; continue; }
        if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < src.length && isIdentPart(src[i]!)) i++; // flags
      tokens.push({ kind: "regex", line: startLine });
      continue;
    }
    if (isIdentStart(c)) {
      const start = i;
      while (i < src.length && isIdentPart(src[i]!)) i++;
      tokens.push({ kind: "word", value: src.slice(start, i), line });
      continue;
    }
    if (/[0-9]/.test(c)) {
      while (i < src.length && /[0-9A-Za-z_.]/.test(src[i]!)) i++;
      tokens.push({ kind: "number", line });
      continue;
    }
    if (c === "{") { braceDepth++; tokens.push({ kind: "punct", value: c, line }); i++; continue; }
    if (c === "}") {
      if (templateStack.length > 0 && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        braceDepth--;
        i++;
        scanTemplate();
        continue;
      }
      braceDepth--;
      tokens.push({ kind: "punct", value: c, line });
      i++;
      continue;
    }
    tokens.push({ kind: "punct", value: c, line });
    i++;
  }
  return tokens;
}

const isWord = (t: Token | undefined, v: string): boolean => t?.kind === "word" && t.value === v;
const isPunct = (t: Token | undefined, v: string): boolean => t?.kind === "punct" && t.value === v;

export function extractImports(src: string): ImportRef[] {
  const toks = tokenize(src);
  const out: ImportRef[] = [];
  const seen = new Set<Token>(); // a string token is reported once, whichever form found it
  const push = (t: Token | undefined): void => {
    if (t?.kind === "string" && !seen.has(t)) {
      seen.add(t);
      out.push({ specifier: t.value, line: t.line });
    }
  };
  // The argument of `import(` / `require(` whose `(` is at index open: one
  // plain literal followed by `)` or `,` (import attributes), else non-literal.
  const pushCall = (open: number): void => {
    const arg = toks[open + 1];
    const after = toks[open + 2];
    const single = isPunct(after, ")") || isPunct(after, ",");
    if (single && arg?.kind === "string") { push(arg); return; }
    if (single && arg?.kind === "template" && arg.value !== undefined && !seen.has(arg)) {
      seen.add(arg);
      out.push({ specifier: arg.value, line: arg.line });
      return;
    }
    if (arg && !seen.has(arg)) {
      seen.add(arg);
      out.push({ specifier: NON_LITERAL, line: arg.line, nonLiteral: true });
    }
  };

  for (let k = 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.kind === "reference") {
      out.push({ specifier: t.value, line: t.line });
      continue;
    }
    if (t.kind !== "word") continue;
    // `x.import`, `x.require` are property accesses, not module references.
    if (isPunct(toks[k - 1], ".") && !isPunct(toks[k - 2], ".")) continue;

    if (t.value === "require" && isPunct(toks[k + 1], "(")) {
      pushCall(k + 1);
      continue;
    }
    if (t.value === "import") {
      const next = toks[k + 1];
      if (isPunct(next, ".")) continue; // import.meta
      if (next?.kind === "string") { push(next); continue; } // import "m"
      if (isPunct(next, "(")) { pushCall(k + 1); continue; } // import("m")
      // import ... from "m"   |   import x = require("m")
      for (let j = k + 1; j < toks.length; j++) {
        const u = toks[j]!;
        if (isPunct(u, ";")) break;
        if (isWord(u, "from") && toks[j + 1]?.kind === "string") { push(toks[j + 1]); break; }
        if (isWord(u, "require") && isPunct(toks[j + 1], "(")) { pushCall(j + 1); break; }
        if (u.kind === "string" || u.kind === "template" || u.kind === "regex") break;
      }
      continue;
    }
    if (t.value === "export") {
      // Only `export *` and `export [type] { ... }` can re-export from a module.
      let j = k + 1;
      if (isWord(toks[j], "type")) j++;
      if (isPunct(toks[j], "*")) {
        for (; j < toks.length; j++) {
          if (isWord(toks[j], "from")) { push(toks[j + 1]); break; }
          if (isPunct(toks[j], ";")) break;
        }
      } else if (isPunct(toks[j], "{")) {
        while (j < toks.length && !isPunct(toks[j], "}")) j++;
        if (isWord(toks[j + 1], "from")) push(toks[j + 2]);
      }
    }
  }
  return out;
}
