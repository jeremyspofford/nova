// restic's locks. A restic that was killed leaves its lock in the repository,
// and one left by a prune or a check stops every later backup. A lock is
// removed only when it is certain that the process that made it has ended:
// one Nova started (it has a run record, run.ts) on this machine, since
// this boot, in this pid namespace, and no process with its number and
// start time is there now; or one of an earlier boot of this machine.
// Anything else (another machine, a container, restic run by hand, a hostname
// that happens to match) stays, and the call that met it is a conflict.
// restic's own `unlock` also removes any lock older than half an hour, also of
// a machine that only sleeps or whose clock is wrong: Nova never runs it.

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { startTicks, thisBoot, thisPidNamespace, type RunRecord } from "./run.ts";

export interface ResticLock {
  hostname: string;
  pid: number;
}

export function parseLock(text: string): ResticLock | undefined {
  try {
    const l = JSON.parse(text) as Partial<ResticLock>;
    if (typeof l.hostname !== "string" || !Number.isSafeInteger(l.pid) || l.pid! <= 0) return undefined;
    return { hostname: l.hostname, pid: l.pid! };
  } catch {
    return undefined;
  }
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
  // The record is this machine's (runDir is on it): another boot means that process is gone.
  if (r.boot !== boot) return true;
  if (r.pidNamespace !== thisPidNamespace()) return false;
  return startTicks(lock.pid) !== r.started;
}

/** Removes the records of processes that have ended (a hub or a restore that was killed leaves them). */
export function dropEndedRecords(runDir: string): void {
  let names: string[];
  try {
    names = readdirSync(runDir);
  } catch {
    return;
  }
  for (const n of names) {
    const file = join(runDir, n);
    const r = /^\d+\.json$/.test(n) ? readRecord(file) : undefined;
    if (r && lockIsDead({ hostname: hostname(), pid: r.pid }, runDir)) rmSync(file, { force: true });
  }
}
