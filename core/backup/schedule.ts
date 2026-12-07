// Daily clock times in a time zone: when the next nightly backup and the
// next restore-proof are due.

/** Milliseconds the zone is ahead of UTC at `at`. */
function offsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return local - Math.floor(at / 1000) * 1000;
}

/** The local calendar date (y, m, d) at `at` in the zone. */
function localDate(at: number, timeZone: string): [number, number, number] {
  const d = new Date(at + offsetMs(at, timeZone));
  return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
}

/** The first moment strictly after `now` whose wall-clock time in `timeZone` is `hhmm` ("03:00"). */
export function nextDailyAt(now: Date, hhmm: string, timeZone: string): Date {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error(`"${hhmm}" is not a time of day (HH:MM)`);
  const [h, min] = [Number(m[1]), Number(m[2])];
  const [y, mo, d] = localDate(now.getTime(), timeZone);
  for (let day = 0; day < 3; day++) {
    const wall = Date.UTC(y, mo, d + day, h, min);
    // Two passes: the offset at the guess, then at the answer (DST edges).
    let t = wall - offsetMs(wall, timeZone);
    t = wall - offsetMs(t, timeZone);
    if (t > now.getTime()) return new Date(t);
  }
  throw new Error("no next time found"); // unreachable: a day later is always after now
}

/** Whether a time zone name is one this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
