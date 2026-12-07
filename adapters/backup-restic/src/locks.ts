// restic's locks. A restic that was killed leaves its lock in the repository,
// and one left by a prune or a check stops every later backup. A lock is
// removed only when the process that made it ran on this machine and is gone:
// restic's own `unlock` also removes any lock older than half an hour, also
// of a machine that only sleeps or whose clock is wrong.

import { readFileSync } from "node:fs";
import { hostname, uptime } from "node:os";

export interface ResticLock {
  time: string;
  hostname: string;
  pid: number;
}

export function parseLock(text: string): ResticLock | undefined {
  try {
    const l = JSON.parse(text) as Partial<ResticLock>;
    if (typeof l.time !== "string" || Number.isNaN(Date.parse(l.time)) || typeof l.hostname !== "string" || !Number.isSafeInteger(l.pid) || l.pid! <= 0) return undefined;
    return { time: l.time, hostname: l.hostname, pid: l.pid! };
  } catch {
    return undefined;
  }
}

/** A live restic writes its lock anew every few minutes, so its lock is never much older than its process. */
const SLACK_MS = 10 * 60_000;

/** The process that made this lock is gone for certain. */
export function lockIsDead(lock: ResticLock): boolean {
  if (lock.hostname !== hostname()) return false;
  try {
    process.kill(lock.pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
  // Something has that number: another program, when it started after the lock was made.
  try {
    const stat = readFileSync(`/proc/${lock.pid}/stat`, "utf8");
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const startedAt = Date.now() - uptime() * 1000 + ticks * 10; // Linux counts in hundredths of a second
    return Number.isFinite(startedAt) && startedAt > Date.parse(lock.time) + SLACK_MS;
  } catch {
    return false;
  }
}
