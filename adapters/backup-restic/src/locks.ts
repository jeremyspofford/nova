// restic's locks. A restic that was killed leaves its lock in the repository,
// and one left by a prune or a check stops every later backup. A lock is
// removed only when it is certain that the process that made it has ended:
// - Nova started a restic with that number on this machine (it has a run
//   record, run.ts), in this pid namespace, and that process is gone: no
//   process has the number now, or the one that has it started after the lock
//   was made, so it cannot have made it (a number is reused: a restic run by
//   hand may have it now, with a lock of its own);
// - or the record is of an earlier boot, and the lock is dated before this
//   boot began (a lock made since then is someone else's).
// Anything else (another machine, a container, restic run by hand, a hostname
// that happens to match) stays, and the call that met it is a conflict.
// restic's own `unlock` also removes any lock older than half an hour, also of
// a machine that only sleeps or whose clock is wrong: Nova never runs it.

import { readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { startTicks, thisBoot, thisPidNamespace, type RunRecord } from "./run.ts";

export interface ResticLock {
  hostname: string;
  pid: number;
  /** When restic made it, ms since the epoch. */
  time: number;
}

export function parseLock(text: string): ResticLock | undefined {
  try {
    const l = JSON.parse(text) as { hostname?: unknown; pid?: unknown; time?: unknown };
    const time = typeof l.time === "string" ? Date.parse(l.time) : NaN;
    if (typeof l.hostname !== "string" || !Number.isSafeInteger(l.pid) || (l.pid as number) <= 0 || !Number.isFinite(time)) return undefined;
    return { hostname: l.hostname, pid: l.pid as number, time };
  } catch {
    return undefined;
  }
}

/** Clock ticks per second in /proc (USER_HZ: 100 on every Linux ABI). */
const TICKS = 100;
/** How much later than its lock a process must have started to be certain it did not make it: /proc's boot time is in whole seconds. */
const MARGIN_MS = 3000;

/** When this boot began, ms since the epoch; undefined when it cannot be told. */
export function bootTime(): number | undefined {
  try {
    const m = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    return m ? Number(m[1]) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the process with this number is a restic (its name, or the program it runs). */
function isRestic(pid: number): boolean {
  try {
    if (readFileSync(`/proc/${pid}/comm`, "utf8").startsWith("restic")) return true; // also a renamed copy (restic_0.20.0), run as anyone
  } catch {
    // gone, or not ours to look at
  }
  try {
    return basename(readlinkSync(`/proc/${pid}/exe`)).startsWith("restic");
  } catch {
    return false;
  }
}

/** Whether the process that has this number now (if one does) may have made a lock dated `time`. */
function mayHaveMade(pid: number, time: number): boolean {
  const ticks = startTicks(pid);
  if (ticks === undefined) {
    // No such process here, or it cannot be looked at.
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
  // A restic has it: whatever the clocks say (one stepped forward), it may be the one.
  if (isRestic(pid)) return true;
  const boot = bootTime();
  if (boot === undefined) return true;
  return boot + (ticks * 1000) / TICKS <= time + MARGIN_MS;
}

function readRecord(file: string): RunRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Partial<RunRecord>;
    if (typeof r.boot !== "string" || typeof r.pidNamespace !== "string" || !Number.isSafeInteger(r.pid) || !Number.isSafeInteger(r.started)) return undefined;
    return r as RunRecord;
  } catch {
    return undefined;
  }
}

/** The process that made this lock has ended for certain. `runDir`: where Nova records the restic it starts. */
export function lockIsDead(lock: ResticLock, runDir: string | undefined): boolean {
  if (runDir === undefined || lock.hostname !== hostname()) return false;
  const r = readRecord(join(runDir, `${lock.pid}.json`));
  const boot = thisBoot();
  if (!r || r.pid !== lock.pid || boot === undefined) return false;
  if (r.boot !== boot) {
    // That restic is gone with its boot; a lock made since this boot began is not its.
    const began = bootTime();
    if (began === undefined || lock.time >= began) return false;
  } else {
    if (r.pidNamespace !== thisPidNamespace()) return false;
    // Nova's restic still runs: its lock is live.
    if (startTicks(lock.pid) === r.started) return false;
  }
  return !mayHaveMade(lock.pid, lock.time);
}

/** The restic a record is of has ended (another boot, or no process of its number and start in this namespace). */
const recordEnded = (r: RunRecord): boolean => r.boot !== thisBoot() || (r.pidNamespace === thisPidNamespace() && startTicks(r.pid) !== r.started);

/**
 * Removes the records of processes that have ended (a hub or a restore that
 * was killed leaves them), except those of `keep` (their lock is still
 * there). A record that cannot be read is removed when it is older than this
 * boot: a power cut can leave one empty.
 */
export function dropEndedRecords(runDir: string, keep: ReadonlySet<number> = new Set()): void {
  let names: string[];
  try {
    names = readdirSync(runDir);
  } catch {
    return;
  }
  const began = bootTime();
  for (const n of names) {
    const file = join(runDir, n);
    if (!/^\d+\.json$/.test(n) || keep.has(Number(n.slice(0, -5)))) continue;
    const r = readRecord(file);
    if (r ? recordEnded(r) : began !== undefined && (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < began) rmSync(file, { force: true });
  }
}
