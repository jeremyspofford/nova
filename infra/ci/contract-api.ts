// Contract-drift check (rule 4, docs/architecture/14-repo-structure-and-contracts.md).
//
// The public API of every contracts module is emitted as a .d.ts and kept in
// contracts/api/ as a committed snapshot. CI regenerates the snapshot and
// fails if it differs from what is committed, so no contract can change
// without the change showing up, reviewed, in the PR diff. Every module also
// needs a semver entry in contracts/versions.json; contract-semver.ts checks
// that the entry moved correctly against the base branch.
//
// Usage: node infra/ci/contract-api.ts --write | --check

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const toPosix = (p: string): string => p.split(sep).join("/");

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** Normalises emitted declarations so the snapshot is stable. */
export function normalise(dts: string): string {
  return (
    dts
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((l) => !l.startsWith("//# sourceMappingURL"))
      .join("\n")
      .trimEnd() + "\n"
  );
}

/** Module id ("ports/search.port") for a snapshot path relative to contracts/api. */
export const moduleId = (snapshotRel: string): string => snapshotRel.replace(/\.d\.ts$/, "");

/**
 * Modules that must carry a version: everything except barrel index files.
 * A barrel is exempt only because it declares nothing: barrelProblems()
 * fails any index that does more than re-export versioned modules.
 */
export const isVersioned = (id: string): boolean => !/(^|\/)index$/.test(id);

const RE_EXPORT =
  /^export\s+(type\s+)?(\*(\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+(["'])[^"']+\4$|^export\s*\{\s*\}$/;

/** Every barrel index snapshot must hold re-exports only (`export * from`, `export { } from`, `export {}`). */
export function barrelProblems(snapshots: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, body] of snapshots) {
    if (isVersioned(moduleId(path))) continue;
    const code = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const raw of code.split(";")) {
      const stmt = raw.replace(/\s+/g, " ").trim();
      if (!stmt || RE_EXPORT.test(stmt)) continue;
      const first = raw.split("\n").map((l) => l.trim()).find(Boolean)!;
      problems.push(
        `contracts/api/${path}: a barrel index may only re-export (export * / export { } from); found: ${first}`,
      );
      break;
    }
  }
  return problems;
}

export function generate(root: string): Map<string, string> {
  const out = join(root, ".tmp/contracts-api");
  rmSync(out, { recursive: true, force: true });
  const tsc = join(root, "node_modules/.bin/tsc");
  execFileSync(tsc, ["-p", join(root, "contracts/tsconfig.json")], { stdio: "inherit" });
  const snapshots = new Map<string, string>();
  for (const file of walk(out)) {
    if (!file.endsWith(".d.ts")) continue;
    snapshots.set(toPosix(relative(out, file)), normalise(readFileSync(file, "utf8")));
  }
  return snapshots;
}

export function readCommitted(root: string): Map<string, string> {
  const dir = join(root, "contracts/api");
  const snapshots = new Map<string, string>();
  for (const file of walk(dir)) {
    if (file.endsWith(".d.ts")) snapshots.set(toPosix(relative(dir, file)), readFileSync(file, "utf8"));
  }
  return snapshots;
}

export function versionProblems(snapshots: Map<string, string>, versions: Record<string, string>): string[] {
  const problems: string[] = [];
  const ids = new Set([...snapshots.keys()].map(moduleId).filter(isVersioned));
  for (const id of ids) {
    const v = versions[id];
    if (v === undefined) problems.push(`contracts/versions.json: no version for module "${id}" (add "${id}": "1.0.0")`);
    else if (!SEMVER.test(v)) problems.push(`contracts/versions.json: "${id}" has "${v}", not a semver x.y.z`);
  }
  for (const id of Object.keys(versions)) {
    if (!ids.has(id)) problems.push(`contracts/versions.json: "${id}" has no matching contracts module (remove it)`);
  }
  return problems;
}

export function diffSnapshots(committed: Map<string, string>, fresh: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, body] of fresh) {
    const old = committed.get(path);
    if (old === undefined) problems.push(`contracts/api/${path}: new module, snapshot not committed`);
    else if (old !== body) problems.push(`contracts/api/${path}: API changed, snapshot not updated`);
  }
  for (const path of committed.keys()) {
    if (!fresh.has(path)) problems.push(`contracts/api/${path}: module removed, stale snapshot committed`);
  }
  return problems;
}

function main(): void {
  const root = process.cwd();
  const mode = process.argv[2];
  if (mode !== "--write" && mode !== "--check") {
    console.error("usage: node infra/ci/contract-api.ts --write | --check");
    process.exit(2);
  }
  const fresh = generate(root);
  const versions = JSON.parse(readFileSync(join(root, "contracts/versions.json"), "utf8")) as Record<string, string>;

  if (mode === "--write") {
    const dir = join(root, "contracts/api");
    rmSync(dir, { recursive: true, force: true });
    for (const [path, body] of fresh) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
    console.log(`contracts api: wrote ${fresh.size} snapshot(s) to contracts/api/`);
    const problems = [...versionProblems(fresh, versions), ...barrelProblems(fresh)];
    for (const p of problems) console.error(p);
    process.exit(problems.length ? 1 : 0);
  }

  const problems = [
    ...diffSnapshots(readCommitted(root), fresh),
    ...versionProblems(fresh, versions),
    ...barrelProblems(fresh),
  ];
  if (problems.length === 0) {
    console.log(`contracts api: ok (${fresh.size} module(s))`);
    return;
  }
  for (const p of problems) console.error(p);
  console.error("\nRun `npm run contracts:api`, review the diff, bump contracts/versions.json, and commit.");
  process.exit(1);
}

if (import.meta.main) main();
