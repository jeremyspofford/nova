// Runs a test command with a temp folder of its own and fails if the run
// leaves anything in it.
//
//   node infra/ci/temp-guard.ts npm test
//
// The command gets TMPDIR=<os temp folder>/nova-test-tmp-XXXXXX, so every
// mkdtemp(), os.tmpdir() and Go t.TempDir() in it lands there and nothing
// another process makes can be mistaken for a leak. After the command, the
// guard lists what is left in that folder, removes the folder, and exits 1 if
// anything was left (or with the command's own status if the command failed).
// Tests make their folders with tests/support/temp.ts, which removes them.

import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Caches a tool keeps in TMPDIR on purpose, reused between runs: not a test's leftovers. */
const ALLOWED = new Set(["node-compile-cache"]);

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: node infra/ci/temp-guard.ts <command> [args...]");
  process.exit(2);
}

const base = tmpdir();
const novaEntries = () => new Set(readdirSync(base).filter((n) => n.startsWith("nova-")));
const before = novaEntries();
const runDir = mkdtempSync(join(base, "nova-test-tmp-"));

const r = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, TMPDIR: runDir } });

const left = readdirSync(runDir).filter((n) => !ALLOWED.has(n)).sort();
removeTree(runDir);

// Outside the run's folder: only a hint, since other processes (another
// session's tests) may be making nova-* folders in the shared temp folder now.
const appeared = [...novaEntries()].filter((n) => !before.has(n) && n !== runDir.slice(base.length + 1));

if (left.length > 0) {
  console.error(`\ntemp-guard: the run left ${left.length} entr${left.length === 1 ? "y" : "ies"} in its temp folder (TMPDIR):`);
  for (const [prefix, n] of byPrefix(left)) console.error(`  ${prefix}*  x${n}`);
  console.error("Make them with tempDir() from tests/support/temp.ts, or remove them in afterEach/afterAll/finally.");
} else {
  console.log("\ntemp-guard: the run left nothing in its temp folder.");
}
if (appeared.length > 0) {
  console.log(`temp-guard: note: ${appeared.length} new nova-* entr${appeared.length === 1 ? "y" : "ies"} in ${base} during the run (outside TMPDIR; maybe another process's):`);
  for (const [prefix, n] of byPrefix(appeared)) console.log(`  ${prefix}*  x${n}`);
}

if (r.error) {
  console.error(`temp-guard: could not run ${command}: ${r.error.message}`);
  process.exit(1);
}
if (r.status !== 0) process.exit(r.status ?? 1);
process.exit(left.length > 0 ? 1 : 0);

/** Groups names by their prefix, the random mkdtemp suffix cut off. */
function byPrefix(names: string[]): [string, number][] {
  const m = new Map<string, number>();
  for (const n of names) {
    const p = n.replace(/[A-Za-z0-9]{6}$/, "");
    m.set(p, (m.get(p) ?? 0) + 1);
  }
  return [...m];
}

function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    allowAccess(path);
    rmSync(path, { recursive: true, force: true });
  }
}

function allowAccess(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) allowAccess(join(path, name));
}
