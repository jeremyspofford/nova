// Runs a test command with a temp folder of its own and fails if the run
// leaves anything in it.
//
//   node infra/ci/temp-guard.ts npm test
//
// The command gets TMPDIR=<os temp folder>/nova-test-tmp-<boot>-<pid>-XXXXXX,
// so every mkdtemp(), os.tmpdir() and Go t.TempDir() in it lands there and
// nothing another process makes can be mistaken for a leak. After the
// command, the guard lists what is left in that folder, removes the folder,
// and exits 1 if anything was left (or with the command's own status if the
// command failed). Tests make their folders with tests/support/temp.ts, which
// removes them.
//
// Interrupted (SIGINT, SIGTERM, SIGHUP): the signal goes to the command's
// process group, the guard waits for the command to end (SIGKILL after
// KILL_AFTER_MS, or at a second signal), kills what is left of the group and
// any other process given this TMPDIR (Linux), removes the folder, and exits
// 128 + the signal's number.
//
// At start, run folders whose guard is gone (killed with SIGKILL, or from
// before a reboot) are removed: the folder name holds the boot id and pid.
//
// With CI set, new nova-* entries in the temp folder itself (made by
// something that ignored TMPDIR) also fail the run. Elsewhere they are only
// noted, since another session's tests may be making them at the same time.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

/** Caches a tool keeps in TMPDIR on purpose, reused between runs: not a test's leftovers. */
const ALLOWED = new Set(["node-compile-cache"]);
const PREFIX = "nova-test-tmp-";
const RUN_DIR = /^nova-test-tmp-([0-9a-f]{8}|noboot)-(\d+)-[A-Za-z0-9]{6}$/;
const KILL_AFTER_MS = 10_000;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: node infra/ci/temp-guard.ts <command> [args...]");
  process.exit(2);
}

const base = tmpdir();
const boot = bootId();
for (const name of removeOrphanRunDirs()) console.log(`temp-guard: removed ${join(base, name)}, left by a guard that is gone`);

const novaEntries = () => new Set(readdirSync(base).filter((n) => n.startsWith("nova-")));
const before = novaEntries();
const runDir = mkdtempSync(join(base, `${PREFIX}${boot}-${process.pid}-`));

// Its own process group (detached), so a signal reaches everything the command started.
const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, TMPDIR: runDir }, detached: true });
let interrupted: NodeJS.Signals | undefined;
let killTimer: NodeJS.Timeout | undefined;
const signalGroup = (sig: NodeJS.Signals) => {
  try {
    process.kill(-child.pid!, sig);
  } catch {
    // the group is gone already
  }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    if (interrupted) {
      signalGroup("SIGKILL");
      return;
    }
    interrupted = sig;
    console.error(`\ntemp-guard: ${sig}: stopping the run, then removing ${runDir}`);
    signalGroup(sig);
    killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_AFTER_MS);
    killTimer.unref();
  });
}

const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
  child.on("error", (error) => resolve({ code: null, signal: null, error }));
  child.on("exit", (code, signal) => resolve({ code, signal }));
});
if (killTimer) clearTimeout(killTimer);

if (interrupted) {
  // Whatever the command left running in its group must not write into the folder after it is gone.
  signalGroup("SIGKILL");
  // A process a test started in a group of its own (restic is) may still be
  // writing into the folder: stop every process that was given this TMPDIR.
  for (let i = 0; i < 50; i++) {
    const pids = runProcesses();
    if (pids.length === 0) break;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone already
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  removeTree(runDir);
  process.exit(128 + constants.signals[interrupted]);
}

const left = readdirSync(runDir).filter((n) => !ALLOWED.has(n)).sort();
removeTree(runDir);

// Outside the run's folder: another process may be making nova-* folders in
// the shared temp folder now, so this fails only on CI, where nothing else runs.
const appeared = [...novaEntries()].filter((n) => !before.has(n) && !n.startsWith(PREFIX));
const failOnAppeared = Boolean(process.env["CI"]);

if (left.length > 0) {
  console.error(`\ntemp-guard: the run left ${left.length} entr${left.length === 1 ? "y" : "ies"} in its temp folder (TMPDIR):`);
  for (const [prefix, n] of byPrefix(left)) console.error(`  ${prefix}*  x${n}`);
  console.error("Make them with tempDir() from tests/support/temp.ts, or remove them in afterEach/afterAll/finally.");
} else {
  console.log("\ntemp-guard: the run left nothing in its temp folder.");
}
if (appeared.length > 0) {
  const say = failOnAppeared ? console.error : console.log;
  say(
    failOnAppeared
      ? `temp-guard: ${appeared.length} new nova-* entr${appeared.length === 1 ? "y" : "ies"} in ${base}, outside TMPDIR (something ignored TMPDIR):`
      : `temp-guard: note: ${appeared.length} new nova-* entr${appeared.length === 1 ? "y" : "ies"} in ${base} during the run (outside TMPDIR; maybe another process's):`,
  );
  for (const [prefix, n] of byPrefix(appeared)) say(`  ${prefix}*  x${n}`);
}

if (exit.error) {
  console.error(`temp-guard: could not run ${command}: ${exit.error.message}`);
  process.exit(1);
}
if (exit.signal) process.exit(128 + constants.signals[exit.signal]);
if (exit.code !== 0) process.exit(exit.code ?? 1);
process.exit(left.length > 0 || (failOnAppeared && appeared.length > 0) ? 1 : 0);

/** Processes (Linux: read from /proc) whose environment holds this run's TMPDIR. */
function runProcesses(): number[] {
  const mark = `TMPDIR=${runDir}\0`;
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
    try {
      const env = readFileSync(`/proc/${e}/environ`, "latin1");
      if (env.startsWith(mark) || env.includes(`\0${mark}`)) pids.push(Number(e));
    } catch {
      // gone, or not ours
    }
  }
  return pids;
}

/** The first 8 hex digits of this boot's id (Linux), or "noboot". */
function bootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").replace(/-/g, "").slice(0, 8);
  } catch {
    return "noboot";
  }
}

/** Removes run folders, this user's, whose guard is not running: from another boot, or a pid that is gone or is not a temp-guard. */
function removeOrphanRunDirs(): string[] {
  const removed: string[] = [];
  const uid = process.getuid?.();
  for (const name of readdirSync(base)) {
    const m = RUN_DIR.exec(name);
    if (!m) continue;
    const path = join(base, name);
    try {
      if (uid !== undefined && lstatSync(path).uid !== uid) continue;
    } catch {
      continue;
    }
    if (m[1] === boot && guardAlive(Number(m[2]))) continue;
    removeTree(path);
    removed.push(name);
  }
  return removed;
}

function guardAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  // The pid may have been reused by something else.
  const cmdline = `/proc/${pid}/cmdline`;
  if (!existsSync(cmdline)) return true;
  try {
    return readFileSync(cmdline, "utf8").includes("temp-guard");
  } catch {
    return true;
  }
}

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
