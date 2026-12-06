// The data lock: <stateDir>/data.lock. One holder at a time, the hub or a
// restore, for as long as it runs:
//
// - The hub takes it before it opens any store and holds it until it
//   closes; it does not start while a restore holds it.
// - A restore takes it before it looks at anything and holds it until it
//   has finished (or put everything back); it does not start while the hub
//   holds it.
//
// Taken with an exclusive create: the lock's whole content is written to a
// temp file first, which is then hard-linked to data.lock. link() fails with
// EEXIST when data.lock exists, so two takers can never both succeed, and a
// lock file is never seen half written.
//
// The lock names its holder: { holder, pid, token, startedAt, bootId,
// procStart }. A holder is provably dead when the machine has restarted
// since (another boot id), or no process has its pid, or the process with
// its pid started at another time (the pid was reused). Otherwise it counts
// as alive.
//
// A lock whose holder is provably dead:
// - left by a hub (it crashed, or the power went): taken over, and said so.
//   The stores recover from a crash on their own.
// - left by a restore: a restore was interrupted. The hub refuses to start
//   and names the way out, `npm run hub:restore -- --recover`, which puts
//   back what the restore had moved (restore.ts) and then lets go of it.
// A lock whose holder cannot be proven dead is never taken over. When the
// owner knows better (a system without /proc whose pid was reused), `npm run
// hub:restore -- --clear-lock` removes a lock whose holder is dead, and says
// who holds it when it is not.
//
// A takeover is itself exclusive (data.lock.takeover, taken the same way),
// so two processes that both find a dead lock cannot both take it.

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { NovaConflictError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";

export const LOCK_FILE = "data.lock";
const TAKEOVER_FILE = "data.lock.takeover";

export type LockHolder = "hub" | "restore";

export interface LockInfo {
  holder: LockHolder;
  pid: number;
  token: string;
  startedAt: string;
  /** /proc/sys/kernel/random/boot_id when the lock was taken (Linux). */
  bootId?: string;
  /** The holder's start time in clock ticks since boot (/proc/<pid>/stat field 22, Linux). */
  procStart?: string;
}

export type LockState =
  | { kind: "free" }
  | { kind: "held"; info: LockInfo; alive: "yes" | "dead"; why?: string }
  /** The file is there but does not say who holds it (written by something else): never taken over. */
  | { kind: "unreadable" };

export interface DataLock {
  readonly info: LockInfo;
  /** Removes the lock if it is still this holder's. Safe to call more than once. */
  release(): void;
}

/** This machine's boot id, when the system tells it. */
export function currentBootId(): string | undefined {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id === "" ? undefined : id;
  } catch {
    return undefined;
  }
}

/** When the process with this pid started (clock ticks since boot), when the system tells it. */
function procStartOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is in parentheses and may hold spaces: count from the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19]; // field 22 overall
  } catch {
    return undefined;
  }
}

function parseInfo(text: string): LockInfo | undefined {
  try {
    const v = JSON.parse(text) as Partial<LockInfo>;
    if ((v.holder !== "hub" && v.holder !== "restore") || typeof v.pid !== "number" || !Number.isInteger(v.pid) || v.pid <= 0 || typeof v.token !== "string") return undefined;
    return {
      holder: v.holder,
      pid: v.pid,
      token: v.token,
      startedAt: typeof v.startedAt === "string" ? v.startedAt : "",
      ...(typeof v.bootId === "string" ? { bootId: v.bootId } : {}),
      ...(typeof v.procStart === "string" ? { procStart: v.procStart } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Whether the lock's holder is provably dead, and why. */
function liveness(info: LockInfo): { alive: "yes" | "dead"; why?: string } {
  const boot = currentBootId();
  if (info.bootId !== undefined && boot !== undefined && info.bootId !== boot) return { alive: "dead", why: "the machine restarted since" };
  try {
    process.kill(info.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { alive: "dead", why: `no process ${info.pid} is running` };
  }
  if (info.procStart !== undefined) {
    const now = procStartOf(info.pid);
    if (now === undefined && boot !== undefined) return { alive: "dead", why: `no process ${info.pid} is running` };
    if (now !== undefined && now !== info.procStart) return { alive: "dead", why: `process ${info.pid} is another program now` };
  }
  return { alive: "yes" };
}

function inspectFile(file: string): LockState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "free" } : { kind: "unreadable" };
  }
  const info = parseInfo(text);
  if (!info) return { kind: "unreadable" };
  return { kind: "held", info, ...liveness(info) };
}

/** Who holds the lock, and whether they are alive. */
export function inspectDataLock(stateDir: string): LockState {
  return inspectFile(join(stateDir, LOCK_FILE));
}

/** Creates `file` holding `text`, failing with EEXIST when it exists. Never leaves it half written. */
function createExclusive(file: string, text: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const describeHolder = (info: LockInfo) => `${info.holder === "hub" ? "a hub" : "a restore"} (process ${info.pid}, since ${info.startedAt || "an unknown time"})`;

function heldError(info: LockInfo, by: LockHolder): NovaConflictError {
  if (info.holder === "hub") {
    return new NovaConflictError(
      `the hub is running: ${describeHolder(info)} holds the data lock. ${by === "restore" ? "Stop it first, then restore." : "Only one hub runs on a data folder."} If no hub is running, npm run hub:restore -- --clear-lock removes the lock.`,
    );
  }
  return new NovaConflictError(
    `a restore is running: ${describeHolder(info)} holds the data lock; wait for it to finish. If no restore is running, npm run hub:restore -- --clear-lock removes the lock.`,
  );
}

const interruptedError = (why: string) =>
  new NovaConflictError(`a restore was interrupted (${why}); nothing starts on the data until it is put back: run npm run hub:restore -- --recover`);

/**
 * Takes the lock for `holder`. Refused (NovaConflictError, in plain words)
 * while another holder is alive, while a dead restore holds it (unless
 * `holder` is a restore recovering it: `recovering`), or when the lock file
 * cannot be read.
 */
export function acquireDataLock(stateDir: string, holder: LockHolder, log: (line: string) => void = () => {}, options: { recovering?: boolean } = {}): Result<DataLock> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = join(stateDir, LOCK_FILE);
  const boot = currentBootId();
  const procStart = procStartOf(process.pid);
  const info: LockInfo = {
    holder,
    pid: process.pid,
    token: randomBytes(12).toString("hex"),
    startedAt: new Date().toISOString(),
    ...(boot !== undefined ? { bootId: boot } : {}),
    ...(procStart !== undefined ? { procStart } : {}),
  };
  const text = `${JSON.stringify(info)}\n`;
  const handle: DataLock = {
    info,
    release() {
      const now = inspectFile(file);
      if (now.kind === "held" && now.info.token === info.token) rmSync(file, { force: true });
    },
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      createExclusive(file, text);
      return ok(handle);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return err(new NovaConflictError(`the data lock cannot be taken (${(e as NodeJS.ErrnoException).code ?? "error"})`));
    }
    const state = inspectFile(file);
    if (state.kind === "free") continue; // released meanwhile: try again
    if (state.kind === "unreadable") return err(new NovaConflictError("the data lock is there but does not say who holds it; if no hub or restore is running, npm run hub:restore -- --clear-lock removes it"));
    if (state.alive === "yes") return err(heldError(state.info, holder));
    if (state.info.holder === "restore" && !options.recovering) return err(interruptedError(state.why ?? "its process is gone"));
    // Provably dead: take it over, one taker at a time.
    const taken = takeOver(stateDir, state.info, text);
    if (!taken.ok) return taken;
    log(`backup: the data lock left by ${describeHolder(state.info)} was taken over: it is not running (${state.why ?? "gone"})`);
    return ok(handle);
  }
  return err(new NovaConflictError("the data lock keeps changing hands; try again"));
}

/** Replaces a dead holder's lock with ours, under the takeover lock. */
function takeOver(stateDir: string, dead: LockInfo, text: string): Result<void> {
  const file = join(stateDir, LOCK_FILE);
  const guard = join(stateDir, TAKEOVER_FILE);
  const guardText = `${JSON.stringify({ holder: "restore", pid: process.pid, token: randomBytes(12).toString("hex"), startedAt: new Date().toISOString(), ...(currentBootId() ? { bootId: currentBootId() } : {}) })}\n`;
  try {
    createExclusive(guard, guardText);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") return err(new NovaConflictError("the data lock cannot be taken over"));
    // A takeover in progress, or one that died half way: clear it only when its taker is dead.
    const g = inspectFile(guard);
    if (g.kind === "held" && g.alive === "dead") {
      rmSync(guard, { force: true });
      return takeOver(stateDir, dead, text);
    }
    return err(new NovaConflictError("another process is taking the data lock over; try again"));
  }
  try {
    const now = inspectFile(file);
    if (now.kind === "held" && now.info.token !== dead.token) return err(heldError(now.info, "restore"));
    if (now.kind === "held") unlinkSync(file);
    createExclusive(file, text);
    return ok(undefined);
  } catch {
    return err(new NovaConflictError("the data lock cannot be taken over"));
  } finally {
    rmSync(guard, { force: true });
  }
}

/** Removes a lock whose holder is provably dead (npm run hub:restore -- --clear-lock); refuses a live one. */
export function clearDataLock(stateDir: string): Result<{ cleared: LockInfo | undefined }> {
  const file = join(stateDir, LOCK_FILE);
  const state = inspectFile(file);
  if (state.kind === "free") return ok({ cleared: undefined });
  if (state.kind === "unreadable") {
    rmSync(file, { force: true });
    return ok({ cleared: undefined });
  }
  if (state.alive === "yes") return err(new NovaConflictError(`${describeHolder(state.info)} holds the data lock and is running; stop it first`));
  rmSync(file, { force: true });
  rmSync(join(stateDir, TAKEOVER_FILE), { force: true });
  return ok({ cleared: state.info });
}
