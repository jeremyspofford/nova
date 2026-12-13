// Runs a test command with a temp folder of its own and fails if the run
// leaves anything in it.
//
//   node infra/ci/temp-guard.ts npm test
//
// The command gets TMPDIR=<os temp folder>/nova-tmpguard-XXXXXX, so every
// mkdtemp(), os.tmpdir() and Go t.TempDir() in it lands there and nothing
// another process makes can be mistaken for a leak. After the command, the
// guard lists what is left in that folder, removes the folder, and exits 1 if
// anything was left (or with the command's own status if the command failed).
// Tests make their folders with tests/support/temp.ts, which removes them.
//
// The command runs in a process group of its own, so it is not in the
// terminal's foreground group: Ctrl-C reaches the guard, which passes it on.
// Interrupted (SIGINT, SIGTERM, SIGHUP): the signal goes to the command's
// group, the guard waits for the command to end (SIGKILL after KILL_AFTER_MS,
// or at a second signal), kills what is left of the group and any other
// process given exactly this TMPDIR (Linux), removes the folder, and exits
// 128 + the signal's number.
//
// While the run lasts, the guard listens on a socket in the folder (LOCK):
// that is how another guard tells a live run from one whose guard is gone,
// whatever PID namespace either is in. At start, a guard removes run folders
// of this user that it can tell are orphaned: same boot and PID namespace
// (OWNER), nobody listening on the lock, and the recorded pid not a running
// temp-guard. It first kills the processes still given that TMPDIR.
//
// With CI set, new nova-* entries in the temp folder itself (made by
// something that ignored TMPDIR) also fail the run. Elsewhere they are only
// noted, since another session's tests may be making them at the same time.

import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "nova-tmpguard-";
/** The socket the guard listens on while its run lasts. */
const LOCK = ".guard.sock";
/** {boot, pidNs, pid} of the guard, written once LOCK is listening. */
const OWNER = ".guard.json";
/** Caches a tool keeps in TMPDIR on purpose, reused between runs, and the guard's own files: not a test's leftovers. */
const ALLOWED = new Set(["node-compile-cache", LOCK, OWNER]);
/** A folder with no OWNER yet is being set up; after this long its guard died before writing it. */
const SETUP_MS = 10 * 60_000;
const KILL_AFTER_MS = 10_000;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: node infra/ci/temp-guard.ts <command> [args...]");
  process.exit(2);
}

const base = tmpdir();
const here = { boot: bootId(), pidNs: pidNamespace(), pid: process.pid };
for (const name of await removeOrphanRunDirs()) console.log(`temp-guard: removed ${join(base, name)}, left by a guard that is gone`);

const novaEntries = () => new Set(readdirSync(base).filter((n) => n.startsWith("nova-")));
const before = novaEntries();
const runDir = mkdtempSync(join(base, PREFIX));
const lock = createServer((c) => c.destroy());
await new Promise<void>((resolve, reject) => {
  lock.once("error", reject);
  inDir(runDir, () => lock.listen(LOCK, () => resolve()));
});
lock.unref();
writeFileSync(join(runDir, OWNER), `${JSON.stringify(here)}\n`);

// Its own process group (detached), so a signal reaches everything the command started.
const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, TMPDIR: runDir }, detached: true });
let exited = false;
let interrupted: NodeJS.Signals | undefined;
let killTimer: NodeJS.Timeout | undefined;
/** Signals the command's group; once the command has exited, only while the group still has members (its id may be reused after). */
const signalGroup = (sig: NodeJS.Signals) => {
  if (exited && groupMembers(child.pid!).length === 0) return;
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
exited = true;
if (killTimer) clearTimeout(killTimer);

if (interrupted) {
  // Whatever the command left running in its group must not write into the folder after it is gone.
  signalGroup("SIGKILL");
  // A process a test started in a group of its own (restic is) may still be
  // writing into the folder: stop every process that was given this TMPDIR.
  await killWriters(runDir);
  lock.close();
  removeTree(runDir);
  process.exit(128 + constants.signals[interrupted]);
}

let left: string[];
try {
  left = readdirSync(runDir).filter((n) => !ALLOWED.has(n)).sort();
} catch (e) {
  console.error(`\ntemp-guard: the run's temp folder ${runDir} could not be read after the run (${(e as NodeJS.ErrnoException).code}): something removed it.`);
  process.exit(1);
}
lock.close();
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

/** This boot's id (Linux), or "": then no folder is ever taken for orphaned. */
function bootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "";
  }
}

/** This process's PID namespace (Linux), or "": then no folder is ever taken for orphaned. */
function pidNamespace(): string {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
}

/** Removes this user's run folders whose guard is gone (see the header); returns their names. */
async function removeOrphanRunDirs(): Promise<string[]> {
  const removed: string[] = [];
  const uid = process.getuid?.();
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (!(await orphaned(dir, st.mtimeMs))) continue;
    } catch {
      continue;
    }
    await killWriters(dir);
    removeTree(dir);
    removed.push(name);
  }
  return removed;
}

async function orphaned(dir: string, mtimeMs: number): Promise<boolean> {
  let owner: { boot?: unknown; pidNs?: unknown; pid?: unknown };
  try {
    owner = JSON.parse(readFileSync(join(dir, OWNER), "utf8"));
  } catch {
    // Being set up, or its guard died before it wrote OWNER (it listens on LOCK first).
    return Date.now() - mtimeMs > SETUP_MS && !(await lockHeld(dir));
  }
  if (!here.boot || !here.pidNs || owner.boot !== here.boot || owner.pidNs !== here.pidNs) return false;
  if (await lockHeld(dir)) return false;
  return typeof owner.pid === "number" && !guardRunning(owner.pid);
}

/** Whether a guard is listening on the folder's LOCK. In doubt: yes. */
function lockHeld(dir: string): Promise<boolean> {
  return new Promise((resolve) => {
    let s: Socket;
    try {
      s = inDir(dir, () => connect(LOCK));
    } catch {
      resolve(true);
      return;
    }
    s.setTimeout(2000, () => {
      s.destroy();
      resolve(true);
    });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", (e: NodeJS.ErrnoException) => resolve(!(e.code === "ECONNREFUSED" || e.code === "ENOENT")));
  });
}

/**
 * Runs `fn` with `dir` as the working folder: a socket's path is limited to
 * about 100 bytes, so LOCK is bound and reached by its name relative to its
 * folder. Node binds, and starts connecting, before listen()/connect() return.
 */
function inDir<T>(dir: string, fn: () => T): T {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(cwd);
  }
}

/** Whether `pid` is a running temp-guard. In doubt (not ours to signal, or unreadable): yes. */
function guardRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("temp-guard");
  } catch {
    return true;
  }
}

/** SIGKILLs every process whose environment holds exactly TMPDIR=<dir>, until none is left (Linux; at most 5 s). */
async function killWriters(dir: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const pids = processesWithTmpdir(dir);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone already
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Processes (read from /proc) whose environment holds exactly TMPDIR=<dir>. */
function processesWithTmpdir(dir: string): number[] {
  const mark = `TMPDIR=${dir}\0`;
  return procPids().filter((pid) => {
    try {
      const env = readFileSync(`/proc/${pid}/environ`, "latin1");
      return env.startsWith(mark) || env.includes(`\0${mark}`);
    } catch {
      return false;
    }
  });
}

/** The processes in process group `pgid` (read from /proc). */
function groupMembers(pgid: number): number[] {
  return procPids().filter((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
      // pid (comm) state ppid pgrp ...; comm may hold spaces and parentheses.
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) === pgid;
    } catch {
      return false;
    }
  });
}

function procPids(): number[] {
  try {
    return readdirSync("/proc").filter((e) => /^\d+$/.test(e)).map(Number).filter((p) => p !== process.pid);
  } catch {
    return [];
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
