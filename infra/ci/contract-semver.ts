// Contract semver check (rule 4, docs/architecture/14-repo-structure-and-contracts.md):
// "A breaking change to a port = major version bump + an ADR in docs/adr/."
//
// Compares each contracts module's committed API snapshot on this branch with
// the base branch:
//   - unchanged API      -> version must not change
//   - lines only added   -> version must go up (minor or major)
//   - any line removed or changed, or the module deleted -> breaking:
//                           major version up AND a new docs/adr/*.md in the diff
// A line-level diff is deliberately conservative: renaming a field reads as a
// removal, so it is treated as breaking. Adding a required member to a port
// interface is not caught here; typechecking every adapter against the new
// port catches that.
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

/** Lines present in `before` that are missing from `after` (multiset). */
export function removedLines(before: string, after: string): string[] {
  const counts = new Map<string, number>();
  for (const l of after.split("\n")) if (l.trim()) counts.set(l, (counts.get(l) ?? 0) + 1);
  const removed: string[] = [];
  for (const l of before.split("\n")) {
    if (!l.trim()) continue;
    const n = counts.get(l) ?? 0;
    if (n === 0) removed.push(l);
    else counts.set(l, n - 1);
  }
  return removed;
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
      if (!adrAdded) problems.push(`${id}: module removed (breaking) — add an ADR in docs/adr/`);
      continue;
    }
    if (vBefore === undefined || vAfter === undefined) continue; // reported by contract-api.ts
    const cmp = compare(parse(vAfter), parse(vBefore));

    if (before === after) {
      if (cmp !== 0) problems.push(`${id}: version changed ${vBefore} -> ${vAfter} but the API did not`);
      continue;
    }
    const removed = removedLines(before, after);
    if (removed.length > 0) {
      if (parse(vAfter)[0] <= parse(vBefore)[0]) {
        problems.push(
          `${id}: breaking change (${removed.length} line(s) removed or changed) needs a major bump; ` +
            `${vBefore} -> ${vAfter}. First removed line: ${removed[0]!.trim()}`,
        );
      }
      if (!adrAdded) problems.push(`${id}: breaking change needs an ADR in docs/adr/`);
    } else if (cmp <= 0) {
      problems.push(`${id}: API grew but version did not go up (${vBefore} -> ${vAfter}); bump minor`);
    }
  }
  return problems;
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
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
