// Contract semver check (rule 4, docs/architecture/14-repo-structure-and-contracts.md):
// "A breaking change to a port = major version bump + an ADR in docs/adr/.
// Old adapters keep working against the old contract during a deprecation
// window."
//
// Compares each contracts module's committed API snapshot on this branch with
// the base branch:
//   - unchanged API      -> version must not change
//   - additive change    -> version must go up (minor or major)
//   - breaking change    -> major version up AND a new docs/adr/*.md in the diff
//   - module removed     -> allowed only when the BASE snapshot already marks
//                           the module deprecated, AND a new ADR is in the diff
//   - module newly deprecated -> additive (minor bump) AND a new ADR
//
// Breaking means: any declaration line removed or changed, counted per block
// (a member moved from one interface or class to another is a removal from
// the first; reordering inside one block is not; renaming a field reads as a
// removal), or a REQUIRED member added inside an interface or an object type
// (`type X = {`), at any nesting depth, because every adapter implementing
// that type stops compiling, or an `abstract` member added to an existing
// abstract class, which every subclass must then implement. Optional members
// (`name?:`, `name?(`), comments and JSDoc (added, edited or removed), and
// concrete members added to a class body stay additive. Imports are compared
// as (module, imported name, local name) bindings: a binding removed,
// retargeted or re-aliased is breaking; new or regrouped bindings are not.
//
// Deprecating a module: put this block at the very top of the contract file,
// directly above the first exported declaration:
//
//   /**
//    * @module
//    * @deprecated <what replaces it>, see docs/adr/NNNN-....md
//    */
//
// TypeScript keeps it in the emitted declarations, so the snapshot in
// contracts/api/ starts with it; isDeprecatedModule() reads exactly that. The
// `@module` tag is what tells a module-level deprecation apart from a
// deprecation of the first declaration only.
//
// Usage: node infra/ci/contract-semver.ts [base-ref]   (default origin/main)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isVersioned, moduleId, readCommitted } from "./contract-api.ts";

type Version = [number, number, number];

export function parse(v: string): Version {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`not a semver x.y.z: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}


/**
 * True when the snapshot opens with a module-level deprecation: its first
 * non-blank content is a JSDoc block carrying both `@module` and
 * `@deprecated` tags.
 */
export function isDeprecatedModule(snapshot: string): boolean {
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(snapshot);
  if (!m) return false;
  const body = m[1]!;
  return /(^|\s)@module\b/.test(body) && /(^|\s)@deprecated\b/.test(body);
}

type BlockKind = "interface" | "object" | "class" | "other";

const isCommentLine = (t: string): boolean =>
  t.startsWith("/*") || t.startsWith("*") || t.startsWith("//");

/** What kind of block a line ending in `{` opens, given the enclosing block. */
function openedKind(line: string, parent: BlockKind | undefined): BlockKind {
  const t = line.replace(/^[}\s]+/, "");
  if (/(^|\s)interface\s/.test(t)) return "interface";
  if (/(^|\s)class\s/.test(t)) return "class";
  if (/(^|\s)type\s+[\w$]+[^=]*=/.test(t)) return "object";
  if (/^[|&]/.test(t)) return parent === undefined ? "other" : parent; // `} | {` continues a union arm
  if (parent === "interface" || parent === "object") return "object"; // nested object type
  return "other";
}

/**
 * Splits a snapshot into (context, line) entries. The context is the chain of
 * lines that opened each enclosing block, so the same line inside two
 * different interfaces counts as two different members, and reordering does
 * not read as a change. `memberOf` is the kind of the innermost block.
 */
interface Entry {
  key: string;
  context: string;
  line: string;
  memberOf: BlockKind | undefined;
  comment: boolean;
}

export function entries(snapshot: string): Entry[] {
  const out: Entry[] = [];
  const stack: { opener: string; kind: BlockKind }[] = [];
  for (const raw of snapshot.split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    const context = stack.map((b) => b.opener).join(" > ");
    if (isCommentLine(t)) {
      out.push({ key: `${context} | ${t}`, context, line: t, memberOf: undefined, comment: true });
      continue;
    }
    const memberOf = stack.at(-1)?.kind;
    out.push({ key: `${context} | ${t}`, context, line: t, memberOf, comment: false });
    let popped: BlockKind | undefined;
    for (const ch of t) {
      if (ch !== "}") break;
      popped = stack.pop()?.kind ?? popped;
    }
    if (t.endsWith("{")) stack.push({ opener: t, kind: openedKind(t, popped ?? stack.at(-1)?.kind) });
  }
  return out;
}

/** One name an import statement brings in: where from, the name there, and the name here. */
export interface ImportBinding {
  module: string;
  imported: string; // "*" for `import * as x`, "default" for `import x`
  local: string;
}

/**
 * An import clause: `{ ... }` (may span lines), `* as x`, or a default name
 * with an optional `, { ... }` or `, * as x`. Anchored to those shapes so a
 * side-effect import (`import "./x";`, matched by the second alternative as
 * a statement of its own) can never run on to the next `from "..."` and
 * swallow the declarations in between.
 */
const IMPORT_CLAUSE = String.raw`(?:\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)`;
const IMPORT_STATEMENT = new RegExp(
  String.raw`^[ \t]*import\s+(?:type\s+)?(${IMPORT_CLAUSE})\s+from\s+(["'])([^"']+)\2\s*;?[ \t]*$|^[ \t]*import\s+(["'])([^"']+)\4\s*;?[ \t]*$`,
  "gm",
);

/**
 * Splits a snapshot into its top-level import bindings and the rest of the
 * text (the declarations). Imports may span lines; `type` modifiers (on the
 * statement or one name) do not change a binding.
 */
export function splitImports(snapshot: string): { bindings: ImportBinding[]; rest: string } {
  const bindings: ImportBinding[] = [];
  const rest = snapshot.replace(IMPORT_STATEMENT, (_m, clause: string | undefined, _q, from: string | undefined, _q2, bare: string | undefined) => {
    if (clause === undefined) {
      bindings.push({ module: bare!, imported: "", local: "" }); // side-effect import
      return "";
    }
    const module = from!;
    let c = clause.trim();
    const ns = /^(?:([\w$]+)\s*,\s*)?\*\s+as\s+([\w$]+)$/.exec(c);
    if (ns) {
      if (ns[1]) bindings.push({ module, imported: "default", local: ns[1] });
      bindings.push({ module, imported: "*", local: ns[2]! });
      return "";
    }
    const def = /^([\w$]+)\s*(?:,\s*([\s\S]*))?$/.exec(c);
    if (def && !c.startsWith("{")) {
      bindings.push({ module, imported: "default", local: def[1]! });
      c = (def[2] ?? "").trim();
    }
    const named = /^\{([\s\S]*)\}$/.exec(c);
    if (named) {
      for (const part of named[1]!.split(",")) {
        const t = part.trim().replace(/^type\s+/, "");
        if (!t) continue;
        const m = /^([\w$]+|"[^"]*"|'[^']*')(?:\s+as\s+([\w$]+))?$/.exec(t);
        if (m) bindings.push({ module, imported: m[1]!, local: m[2] ?? m[1]! });
        else bindings.push({ module, imported: t, local: t }); // unparsed: compared as written
      }
    }
    return "";
  });
  return { bindings, rest };
}

const bindingKey = (b: ImportBinding) => `${b.module}\u0000${b.imported}\u0000${b.local}`;
const describeBinding = (b: ImportBinding) =>
  b.imported === ""
    ? `import "${b.module}"`
    : b.imported === "*"
      ? `import * as ${b.local} from "${b.module}"`
      : b.imported === "default"
        ? `import ${b.local} from "${b.module}"`
        : `import { ${b.imported === b.local ? b.imported : `${b.imported} as ${b.local}`} } from "${b.module}"`;

/**
 * Declaration lines of `before` missing from `after`, compared per block (the
 * entries() key: enclosing block chain + trimmed line, as a multiset). A line
 * that moves to another block counts as removed; reordering inside one block
 * does not. Comment and JSDoc lines never count: editing them is additive.
 *
 * Top-level imports are compared as bindings (module, imported name, local
 * name), not as lines: a binding of `before` that is not in `after` (removed,
 * retargeted to another module, or aliased differently) is a removal,
 * reported as `import { Name } from "module"`. New bindings, and the same
 * bindings regrouped, reordered or reformatted, are not: adding a name to an
 * existing import rewrites its line without changing what any name means.
 */
export function removedLines(before: string, after: string): string[] {
  const b = splitImports(before);
  const a = splitImports(after);
  const have = new Set(a.bindings.map(bindingKey));
  const removed: string[] = [];
  for (const binding of b.bindings) if (!have.has(bindingKey(binding))) removed.push(describeBinding(binding));
  const counts = new Map<string, number>();
  for (const e of entries(a.rest)) counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
  for (const e of entries(b.rest)) {
    const n = counts.get(e.key) ?? 0;
    if (n > 0) counts.set(e.key, n - 1);
    else if (!e.comment) removed.push(e.line);
  }
  return removed;
}

/** An added line that is a required member (not optional, not a brace or comment). */
function isRequiredMember(line: string): boolean {
  if (line.startsWith("}")) return false;
  const optional = /^(readonly\s+)?(["']?[\w$#-]+["']?|\[[^\]]+\])\?\s*[:(<]/;
  return !optional.test(line);
}

const ABSTRACT_MEMBER = /^((public|protected|private|static|override|readonly|accessor)\s+)*abstract\s+/;
/** Strips leading modifiers so `abstract readonly name?: T` reads as `name?: T`. */
const MODIFIERS = /^((public|protected|private|static|override|readonly|accessor|abstract)\s+)+/;

/**
 * Lines added inside an interface or object type (at any depth) that declare
 * a required member, and non-optional `abstract` members added to a class.
 * Each one breaks every implementer (or subclass) of that type.
 *
 * Only blocks that already existed on the base count: the members of a newly
 * added type break nobody (nothing implements it yet). If the new type is
 * then used as a required member of an existing type, that member line is
 * itself flagged.
 */
export function addedRequiredMembers(before: string, after: string): string[] {
  const counts = new Map<string, number>();
  const contexts = new Set<string>();
  before = splitImports(before).rest;
  after = splitImports(after).rest;
  for (const e of entries(before)) {
    counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
    contexts.add(e.context);
  }
  const added: string[] = [];
  for (const e of entries(after)) {
    const n = counts.get(e.key) ?? 0;
    if (n > 0) {
      counts.set(e.key, n - 1);
      continue;
    }
    if (!contexts.has(e.context)) continue; // inside a block that is new in this change
    if ((e.memberOf === "interface" || e.memberOf === "object") && isRequiredMember(e.line)) added.push(e.line);
    else if (e.memberOf === "class" && ABSTRACT_MEMBER.test(e.line) && isRequiredMember(e.line.replace(MODIFIERS, ""))) {
      added.push(e.line);
    }
  }
  return added;
}

export interface Side {
  snapshots: Map<string, string>;
  versions: Record<string, string>;
}

export function semverProblems(base: Side, head: Side, adrAdded: boolean): string[] {
  const problems: string[] = [];
  const ids = new Set(
    [...base.snapshots.keys(), ...head.snapshots.keys()].map(moduleId).filter(isVersioned),
  );
  for (const id of [...ids].sort()) {
    const path = `${id}.d.ts`;
    const before = base.snapshots.get(path);
    const after = head.snapshots.get(path);
    const vBefore = base.versions[id];
    const vAfter = head.versions[id];

    if (before === undefined) continue; // new module: contract-api.ts checks it has a version
    if (after === undefined) {
      if (!isDeprecatedModule(before)) {
        problems.push(
          `${id}: module removed without a deprecation window. Removal takes two PRs: ` +
            `(1) deprecate it — add a \`/** @module @deprecated ... */\` block at the top of the file, ` +
            `bump its version minor, add an ADR; (2) after that is merged and the window has passed, ` +
            `remove it in a later PR with another ADR`,
        );
      } else if (!adrAdded) {
        problems.push(`${id}: removing a deprecated module needs an ADR in docs/adr/`);
      }
      continue;
    }
    if (vBefore === undefined || vAfter === undefined) continue; // reported by contract-api.ts
    const cmp = compare(parse(vAfter), parse(vBefore));

    if (before === after) {
      if (cmp !== 0) problems.push(`${id}: version changed ${vBefore} -> ${vAfter} but the API did not`);
      continue;
    }
    const removed = removedLines(before, after);
    const required = addedRequiredMembers(before, after);
    if (removed.length > 0 || required.length > 0) {
      const what =
        removed.length > 0
          ? `${removed.length} line(s) removed or changed. First removed line: ${removed[0]!.trim()}`
          : `required member added to an interface or object type, or abstract member added to a class, ` +
            `which breaks every implementer. ` +
            `First added: ${required[0]!} (make it optional to keep the change additive)`;
      if (parse(vAfter)[0] <= parse(vBefore)[0]) {
        problems.push(`${id}: breaking change needs a major bump; ${vBefore} -> ${vAfter}. ${what}`);
      }
      if (!adrAdded) problems.push(`${id}: breaking change needs an ADR in docs/adr/`);
    } else if (cmp <= 0) {
      problems.push(`${id}: API grew but version did not go up (${vBefore} -> ${vAfter}); bump minor`);
    }
    if (!isDeprecatedModule(before) && isDeprecatedModule(after) && !adrAdded) {
      problems.push(`${id}: deprecating a module needs an ADR in docs/adr/ (what replaces it, the window)`);
    }
  }
  return problems;
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function readBase(ref: string): Side {
  const snapshots = new Map<string, string>();
  const files = git(["ls-tree", "-r", "--name-only", ref, "--", "contracts/api"]).split("\n").filter(Boolean);
  for (const f of files) {
    if (f.endsWith(".d.ts")) snapshots.set(f.slice("contracts/api/".length), git(["show", `${ref}:${f}`]));
  }
  let versions: Record<string, string> = {};
  try {
    versions = JSON.parse(git(["show", `${ref}:contracts/versions.json`])) as Record<string, string>;
  } catch {
    // base predates contracts/versions.json
  }
  return { snapshots, versions };
}

function main(): void {
  const ref = process.argv[2] ?? "origin/main";
  try {
    git(["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    console.log(`contracts semver: base ${ref} not found, nothing to compare`);
    return;
  }
  const root = process.cwd();
  const head: Side = {
    snapshots: readCommitted(root),
    versions: JSON.parse(readFileSync(join(root, "contracts/versions.json"), "utf8")) as Record<string, string>,
  };
  const mergeBase = git(["merge-base", ref, "HEAD"]).trim();
  const adrAdded = git(["diff", "--name-only", "--diff-filter=A", mergeBase, "HEAD", "--", "docs/adr"])
    .split("\n")
    .some((f) => f.endsWith(".md"));
  const problems = semverProblems(readBase(mergeBase), head, adrAdded);
  if (problems.length === 0) {
    console.log("contracts semver: ok");
    return;
  }
  for (const p of problems) console.error(p);
  process.exit(1);
}

if (import.meta.main) main();
