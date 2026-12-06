// Rule 1 and rule 5 of docs/architecture/14-repo-structure-and-contracts.md,
// enforced on every import in the repo:
//
//   1. Dependency direction is inward only. Core -> contracts (and other
//      core files). Adapters -> contracts. Nothing -> a concrete adapter
//      except the hub's composition root (core/hub/composition-root/), the
//      one wiring place: it may import adapters, packages/shared helpers, and
//      Nova's own services (services/<x>/) that the hub hosts in-process; the
//      rest of core reaches them only through their ports.
//   5. Services never talk to each other directly. No adapter imports another
//      adapter; no service imports another service.
//
// Each file belongs to a zone, decided by its path. A zone lists the zones it
// may import from. Imports of npm packages and node builtins are not internal
// and are not checked here.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { extractImports, type ImportRef } from "./imports.ts";

export interface Zone {
  /** Zone id, e.g. "core", "adapter:search-searxng". */
  id: string;
  /** Zone kind, used by the rules below. */
  kind: ZoneKind;
}

export type ZoneKind =
  | "contracts"
  | "composition-root"
  | "core"
  | "adapter"
  | "service"
  | "app"
  | "package"
  | "shared"
  | "unrestricted";

/** Repo-relative POSIX path -> zone. */
export function zoneOf(path: string): Zone {
  const parts = path.split("/");
  const [top, second] = parts;
  if (top === "contracts") return { id: "contracts", kind: "contracts" };
  if (top === "core") {
    if (second === "hub" && parts[2] === "composition-root") {
      return { id: "composition-root", kind: "composition-root" };
    }
    return { id: "core", kind: "core" };
  }
  if (top === "adapters" && second) return { id: `adapter:${second}`, kind: "adapter" };
  if (top === "services" && second) return { id: `service:${second}`, kind: "service" };
  if (top === "apps" && second) return { id: `app:${second}`, kind: "app" };
  if (top === "packages" && second === "shared") return { id: "package:shared", kind: "shared" };
  if (top === "packages" && second) return { id: `package:${second}`, kind: "package" };
  // tests/, tools/, infra/, docs/, root files: wiring and checking code that
  // legitimately reaches everything (the contract suites import adapters).
  return { id: "unrestricted", kind: "unrestricted" };
}

/** Why `from` may not import `to`, or null when it may. */
export function violation(from: Zone, to: Zone): string | null {
  if (from.id === to.id) return null;
  if (from.kind === "unrestricted") return null;
  const allowed = (): boolean => {
    switch (from.kind) {
      case "contracts":
        return false; // contracts are the law: they depend on nothing internal
      case "shared":
        return to.kind === "contracts";
      case "core":
        // Rule 1: Core -> contracts. Shared helpers and adapters reach core
        // only through the composition root, which wires them in.
        return to.kind === "contracts" || to.kind === "core";
      case "composition-root":
        // The one place concrete parts are wired: adapters, and Nova's own
        // services when the hub runs them in-process (the Service Manager).
        return (
          to.kind === "contracts" ||
          to.kind === "core" ||
          to.kind === "shared" ||
          to.kind === "adapter" ||
          to.kind === "service"
        );
      case "adapter":
      case "service":
      case "package":
        return to.kind === "contracts" || to.kind === "shared";
      case "app":
        return to.kind === "contracts" || to.kind === "shared" || to.kind === "package";
      case "unrestricted":
        return true;
    }
  };
  if (allowed()) return null;
  if (to.kind === "adapter") {
    return from.kind === "adapter"
      ? "an adapter may not import another adapter (rule 5)"
      : "only core/hub/composition-root/ may import a concrete adapter (rule 1)";
  }
  if (from.kind === "service" && to.kind === "service") {
    return "services never talk to each other directly; go through the hub or the event bus (rule 5)";
  }
  if (from.kind === "contracts") return "contracts may not depend on anything outside contracts/";
  return `${from.id} may not import ${to.id} (dependency direction is inward only, rule 1)`;
}

export interface Violation {
  file: string;
  line: number;
  specifier: string;
  target: string;
  reason: string;
}

const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".worktrees", ".tmp"]);
/**
 * Repo-relative directories never scanned: this checker's own planted-violation
 * fixtures, and the contracts/api snapshots (generated from contracts/, which
 * is scanned itself). Only these exact paths; a `fixtures` directory anywhere
 * else is ordinary code and is checked.
 */
const SKIP_PATHS = new Set(["infra/ci/test/fixtures", "contracts/api"]);

const skipped = (root: string, full: string, name: string): boolean =>
  SKIP_DIRS.has(name) || name.startsWith(".") || SKIP_PATHS.has(toPosix(relative(root, full)));

/** Every source file under root, .d.ts included (outside the skipped paths). */
export function listSourceFiles(root: string, dir = root): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (skipped(root, full, name)) continue;
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(root, full));
    else if (SOURCE_EXT.test(name)) out.push(full);
  }
  return out;
}

/** Workspace package name -> repo-relative POSIX directory. */
export function workspacePackages(root: string): Map<string, string> {
  const map = new Map<string, string>();
  const visit = (dir: string, depth: number): void => {
    const pkgPath = join(dir, "package.json");
    if (dir !== root) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
        if (pkg.name) map.set(pkg.name, toPosix(relative(root, dir)));
      } catch {
        // no package.json here
      }
    }
    if (depth === 0) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (skipped(root, full, name)) continue;
      if (statSync(full).isDirectory()) visit(full, depth - 1);
    }
  };
  visit(root, 2);
  return map;
}

const toPosix = (p: string): string => p.split(sep).join("/");

/**
 * Resolves a specifier to a repo-relative path, or null when it is external
 * (an npm package or a node builtin). Returns "<outside repo>" for a relative
 * import that climbs out of the repository.
 */
export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  packages: Map<string, string>,
): string | null {
  if (specifier.startsWith(".")) {
    const joined = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
    return joined.startsWith("..") ? "<outside repo>" : joined;
  }
  if (specifier.startsWith("/")) return "<outside repo>";
  // Longest workspace package name that prefixes the specifier.
  let best: string | null = null;
  for (const name of packages.keys()) {
    if (specifier === name || specifier.startsWith(`${name}/`)) {
      if (!best || name.length > best.length) best = name;
    }
  }
  if (!best) return null;
  const dir = packages.get(best)!;
  return posix.join(dir, specifier.slice(best.length).replace(/^\//, "") || "index");
}

export function checkFile(
  file: string,
  source: string,
  packages: Map<string, string>,
): Violation[] {
  const from = zoneOf(file);
  const out: Violation[] = [];
  for (const ref of extractImports(source)) {
    if (ref.nonLiteral) {
      if (from.kind !== "unrestricted") out.push(nonLiteralViolation(file, ref));
      continue;
    }
    const target = resolveSpecifier(file, ref.specifier, packages);
    if (target === null) continue;
    if (target === "<outside repo>") {
      if (from.kind !== "unrestricted") {
        out.push({ file, line: ref.line, specifier: ref.specifier, target, reason: "import escapes the repository" });
      }
      continue;
    }
    const reason = violation(from, zoneOf(target));
    if (reason) out.push({ file, line: ref.line, specifier: ref.specifier, target, reason });
  }
  return out;
}

function nonLiteralViolation(file: string, ref: ImportRef): Violation {
  return {
    file,
    line: ref.line,
    specifier: ref.specifier,
    target: "<unknown>",
    reason:
      "dynamic import()/require() argument is not a single plain string literal, so its target " +
      "cannot be checked; use a literal specifier (fails closed in every restricted zone)",
  };
}

export function checkRepo(root: string): Violation[] {
  const packages = workspacePackages(root);
  const out: Violation[] = [];
  for (const full of listSourceFiles(root)) {
    const file = toPosix(relative(root, full));
    out.push(...checkFile(file, readFileSync(full, "utf8"), packages));
  }
  return out;
}
