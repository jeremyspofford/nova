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
// The lock names its holder and where it runs: { holder, pid, token,
// startedAt, procStart, bootId, machineId, hostname, pidNs, containerId }
// (each place field when the system tells it: /proc/sys/kernel/random/boot_id,
// /etc/machine-id, the host name, /proc/self/ns/pid, the container id in
// /proc/self/cgroup or /proc/self/mountinfo). A holder is provably dead only
// when:
// - this machine (same machine id) has restarted since (another boot id), or
// - it ran in this very pid space (same host name, pid namespace and
//   container, same boot) and no process has its pid, or the process with
//   its pid started at another time (the pid was reused).
// A holder in another container, pid namespace or on another machine (a
// state folder on a shared disk) cannot be proven dead from here: it counts
// as alive ("unknown"), and is never taken over.
//
// A lock whose holder is provably dead:
// - left by a hub (it crashed, or the power went): taken over, and said so.
//   The stores recover from a crash on their own.
// - left by a restore that had begun to move folders (its journal of steps,
//   restore-in-progress.json, is there): a restore was interrupted. The hub
//   refuses to start and names the way out, `npm run hub:restore --
//   --recover`, which puts back what the restore had moved (restore.ts) and
//   then lets go of it.
// - left by a restore that had not (no journal of steps: it is written
//   before the first folder moves): nothing to put back, so it is taken over
//   like a hub's.
// A lock whose holder cannot be proven dead is never taken over. When the
// owner knows better (a system without /proc whose pid was reused), `npm run
// hub:restore -- --clear-lock` removes a lock whose holder is dead, and says
// who holds it when it is not. After an interrupted restore --recover asks
// the same question itself. Neither ever removes a lock, or a takeover in
// progress, whose process is known to run.
//
// Who may replace (or clear) a lock is elected, so two processes that both
// find a dead one cannot both take it. The lock's token T names one election,
// data.lock.takeover-<hash of T>, won by the process that creates it
// exclusively. A winner that died before it was done is followed by the winner
// of the election its own token names, and so on: no file is ever removed to
// make room for another taker (removing by name could remove a live taker's).
// The winner then looks again, and acts only when data.lock still holds T.
// T never comes back, so once it is gone every file of its election is
// removed, and a process that wins it late changes nothing.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { NovaConflictError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BackupEngineRun } from "@nova/contracts/ports/backup.port";
import { MARKER_FILE } from "./state.ts";

export const LOCK_FILE = "data.lock";
/** The processes a cancelled restore's engine left running (restic that did not end): its lock is not taken over until they have. */
export const ENGINE_RUNNING_FILE = "restore-engine-running.json";
/**
 * In the state folder: a record of each backup program process (restic) a hub
 * or a restore started, written by the engine while it runs ({ boot,
 * pidNamespace, pid, started: clock ticks since boot }). A dead holder's lock
 * is not taken over while one of them runs: it may be writing a plain-text
 * copy (restore-*, proof-scratch) that whoever takes the lock removes. This
 * holds when the marker above could not be written, or the restore was
 * killed outright and wrote none.
 */
export const ENGINE_RUNS_DIR = "engine-runs";
const TAKEOVER_PREFIX = `${LOCK_FILE}.takeover-`;
/** What stands for the token of a lock (or a takeover) that does not say who holds it. */
const NO_TOKEN = "unreadable";

/** The file whose creator may replace the lock with this token (undefined: a lock that does not say who holds it). */
export const takeoverFile = (stateDir: string, token: string = NO_TOKEN) => join(stateDir, `${TAKEOVER_PREFIX}${createHash("sha256").update(token).digest("hex").slice(0, 32)}`);

export type LockHolder = "hub" | "restore";

/** Where a process runs, as far as the system tells it. */
export interface LockPlace {
  /** /proc/sys/kernel/random/boot_id (Linux). */
  bootId?: string;
  /** /etc/machine-id. */
  machineId?: string;
  hostname?: string;
  /** /proc/self/ns/pid, e.g. "pid:[4026531836]" (Linux). */
  pidNs?: string;
  /** The container id (64 hex digits) when the process runs in one. */
  containerId?: string;
}

export interface LockInfo extends LockPlace {
  holder: LockHolder;
  pid: number;
  token: string;
  startedAt: string;
  /** The holder's start time in clock ticks since boot (/proc/<pid>/stat field 22, Linux). */
  procStart?: string;
}

export type LockState =
  | { kind: "free" }
  | { kind: "held"; info: LockInfo; alive: "yes" | "dead" | "unknown"; why?: string }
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

const readTrim = (file: string): string | undefined => {
  try {
    const t = readFileSync(file, "utf8").trim();
    return t === "" ? undefined : t;
  } catch {
    return undefined;
  }
};

/** The container id this process runs in, when there is one (docker, podman, containerd). */
function containerIdOf(): string | undefined {
  for (const f of ["/proc/self/cgroup", "/proc/self/mountinfo"]) {
    const text = readTrim(f);
    const m = text ? /(?:docker|libpod|cri-containerd|containers)[-/]([0-9a-f]{64})/.exec(text) : null;
    if (m) return m[1];
  }
  return undefined;
}

/** Where this process runs (for a lock, and for telling whether a lock's holder can be checked from here). */
export function lockIdentity(): LockPlace {
  let pidNs: string | undefined;
  try {
    pidNs = readlinkSync("/proc/self/ns/pid");
  } catch {
    pidNs = undefined;
  }
  const bootId = currentBootId();
  const machineId = readTrim("/etc/machine-id");
  const containerId = containerIdOf();
  return {
    ...(bootId !== undefined ? { bootId } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
    hostname: hostname(),
    ...(pidNs !== undefined ? { pidNs } : {}),
    ...(containerId !== undefined ? { containerId } : {}),
  };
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
    const str = (k: keyof LockInfo) => (typeof v[k] === "string" ? { [k]: v[k] } : {});
    return {
      holder: v.holder,
      pid: v.pid,
      token: v.token,
      startedAt: typeof v.startedAt === "string" ? v.startedAt : "",
      ...str("bootId"),
      ...str("procStart"),
      ...str("machineId"),
      ...str("hostname"),
      ...str("pidNs"),
      ...str("containerId"),
    };
  } catch {
    return undefined;
  }
}

const RESTARTED = "the machine restarted since";

/** Whether the lock's holder is provably dead ("dead"), running ("yes"), or cannot be checked from here ("unknown"). */
function liveness(info: LockInfo): { alive: "yes" | "dead" | "unknown"; why?: string } {
  const here = lockIdentity();
  // This machine restarted since: every process of the old boot is gone.
  if (info.bootId !== undefined && here.bootId !== undefined && info.bootId !== here.bootId && info.machineId !== undefined && info.machineId === here.machineId) {
    return { alive: "dead", why: RESTARTED };
  }
  // A pid means something only in the pid space it was taken in.
  const same = (k: keyof LockPlace) => info[k] === here[k];
  if (!same("hostname") || !same("pidNs") || !same("containerId") || !same("bootId")) {
    return { alive: "unknown", why: "it ran in another container, pid namespace or machine, so whether it still runs cannot be told from here" };
  }
  try {
    process.kill(info.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { alive: "dead", why: `no process ${info.pid} is running` };
  }
  if (info.procStart !== undefined) {
    const now = procStartOf(info.pid);
    if (now === undefined && here.bootId !== undefined) return { alive: "dead", why: `no process ${info.pid} is running` };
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

/**
 * Notes the engine processes a cancelled restore could not stop. Its data
 * lock is then not taken over, nor cleared, while any of them runs: they may
 * still write a plain-text copy into the state folder, which whoever takes
 * the lock removes.
 */
export function recordEngineStillRunning(stateDir: string, pids: readonly number[]): void {
  const here = lockIdentity();
  const processes = pids.map((pid) => ({ pid, procStart: procStartOf(pid) ?? null }));
  writeFileSync(join(stateDir, ENGINE_RUNNING_FILE), `${JSON.stringify({ bootId: here.bootId ?? null, pidNs: here.pidNs ?? null, processes })}\n`, { mode: 0o600 });
}

/**
 * The engine processes a cancelled restore left that still run, in words;
 * undefined when none does (the note is then removed). A note that cannot be
 * read, or is of another pid namespace of this boot, counts as running.
 */
function engineStillRunning(stateDir: string): string | undefined {
  const file = join(stateDir, ENGINE_RUNNING_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : `see ${ENGINE_RUNNING_FILE} in the backup state folder`;
  }
  const here = lockIdentity();
  let note: { bootId?: unknown; pidNs?: unknown; processes?: unknown };
  try {
    note = JSON.parse(text) as typeof note;
  } catch {
    note = {};
  }
  const processes = Array.isArray(note.processes) ? (note.processes as { pid?: unknown; procStart?: unknown }[]) : undefined;
  let running: number[];
  if (processes === undefined || processes.some((p) => !Number.isSafeInteger(p.pid))) return `see ${ENGINE_RUNNING_FILE} in the backup state folder`;
  if (typeof note.bootId === "string" && here.bootId !== undefined && note.bootId !== here.bootId) running = [];
  else if (note.pidNs !== (here.pidNs ?? null)) return `process ${processes.map((p) => p.pid).join(", ")}, in another pid namespace`;
  else running = processes.filter((p) => procStartOf(p.pid as number) !== undefined && (p.procStart === null || procStartOf(p.pid as number) === p.procStart)).map((p) => p.pid as number);
  if (running.length > 0) return `process ${running.join(", ")}`;
  rmSync(file, { force: true });
  return undefined;
}

/** A run record (BackupEngineRun) as an engine wrote it; undefined when it is not one. */
export function readEngineRun(text: string): BackupEngineRun | undefined {
  try {
    const r = JSON.parse(text) as Partial<Record<keyof BackupEngineRun, unknown>>;
    if (typeof r.boot !== "string" || typeof r.pidNamespace !== "string" || !Number.isSafeInteger(r.pid) || !Number.isSafeInteger(r.started)) return undefined;
    return { boot: r.boot, pidNamespace: r.pidNamespace, pid: r.pid as number, started: r.started as number };
  } catch {
    return undefined;
  }
}

/** When this boot began, ms since the epoch; undefined when the system does not say. */
function bootTime(): number | undefined {
  const m = /^btime (\d+)$/m.exec(readTrim("/proc/stat") ?? "");
  return m ? Number(m[1]) * 1000 : undefined;
}

/**
 * The recorded engine processes that may still run, in words: `running`
 * (certain), `unsure` (a record of this boot that cannot be read; another
 * pid namespace). Records of another boot, and unreadable ones older than
 * this boot (a power cut can leave one empty), are of processes that are gone.
 */
function engineRunsAlive(stateDir: string): { running: string[]; unsure: string[] } {
  const dir = join(stateDir, ENGINE_RUNS_DIR);
  const running: string[] = [];
  const unsure: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") unsure.push(`${ENGINE_RUNS_DIR} cannot be read`);
    return { running, unsure };
  }
  const here = lockIdentity();
  const began = bootTime();
  for (const n of names.filter((x) => /^\d+\.json$/.test(x))) {
    const file = join(dir, n);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // it ended meanwhile
      text = "";
    }
    const r = readEngineRun(text);
    if (!r) {
      const made = lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (made === undefined || (began !== undefined && made < began)) continue;
      unsure.push(`${ENGINE_RUNS_DIR}/${n} cannot be read`);
      continue;
    }
    if (here.bootId !== undefined && r.boot !== here.bootId) continue;
    if (r.pidNamespace !== here.pidNs) unsure.push(`process ${r.pid}, in another pid namespace`);
    else if (procStartOf(r.pid) === String(r.started)) running.push(`process ${r.pid}`);
  }
  return { running, unsure };
}

/** Why a dead holder's lock must not be taken over (or cleared) yet: the engine it started still runs, or may. */
function engineBusy(stateDir: string, holder: LockHolder, why: string | undefined): NovaConflictError | undefined {
  // Every process of an earlier boot is gone, whatever its notes say (a power cut can leave them unreadable).
  if (why === RESTARTED) return undefined;
  const marked = holder === "restore" ? engineStillRunning(stateDir) : undefined;
  if (marked) return engineError(marked);
  const { running, unsure } = engineRunsAlive(stateDir);
  const who = `the ${holder === "hub" ? "hub" : "restore"} that held the data lock is gone, but`;
  const rest = `it may be writing a plain-text copy of your data into the backup state folder, so nothing starts on the data until it has ended. Wait for it, or end it (kill), then try again; if it can no longer be running, remove ${ENGINE_RUNS_DIR} from the backup state folder`;
  if (running.length > 0) return new NovaConflictError(`${who} a backup program it started (restic, ${running.join(", ")}) still runs${unsure.length > 0 ? ` (and one may: ${unsure.join(", ")})` : ""}; ${rest}`);
  if (unsure.length > 0) return new NovaConflictError(`${who} a backup program it started may still run (restic: ${unsure.join(", ")}); ${rest}`);
  return undefined;
}

const engineError = (which: string) =>
  new NovaConflictError(
    `a restore was cancelled while its backup program (restic, ${which}) did not end; it may still be writing a plain-text copy of your data into the backup state folder, so nothing starts on the data until it has ended. Wait for it, or end it (kill), then try again; if it can no longer be running, remove ${ENGINE_RUNNING_FILE} from the backup state folder`,
  );

/** Who holds the lock, and whether they are alive. */
export function inspectDataLock(stateDir: string): LockState {
  return inspectFile(join(stateDir, LOCK_FILE));
}

/** Writes `text` to a temp file and hands it to `place`, so the file itself is never seen half written. */
function viaTemp(file: string, text: string, place: (tmp: string) => void): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    place(tmp);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Creates `file` holding `text`, failing with EEXIST when it exists. */
const createExclusive = (file: string, text: string) => viaTemp(file, text, (tmp) => linkSync(tmp, file));

/** This process, as a lock or a takeover names it. */
function newInfo(holder: LockHolder): LockInfo {
  const procStart = procStartOf(process.pid);
  return { holder, pid: process.pid, token: randomBytes(12).toString("hex"), startedAt: new Date().toISOString(), ...lockIdentity(), ...(procStart !== undefined ? { procStart } : {}) };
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

const unknownError = (info: LockInfo) =>
  new NovaConflictError(
    `${describeHolder(info)} holds the data lock and ran in another container, pid namespace or machine${info.hostname ? ` (host ${info.hostname})` : ""}: this process cannot tell whether it still runs, so it is not taken over. Stop it there; if you are sure it is not running, npm run hub:restore -- --clear-lock removes the lock.`,
  );

const interruptedError = (why: string) =>
  new NovaConflictError(`a restore was interrupted (${why}); nothing starts on the data until it is put back: run npm run hub:restore -- --recover`);

/**
 * Takes the lock for `holder`. Refused (NovaConflictError, in plain words)
 * while another holder is alive, while a dead restore that had begun to move
 * folders holds it (unless `holder` is a restore recovering it:
 * `recovering`), or when the lock file
 * cannot be read.
 */
export function acquireDataLock(stateDir: string, holder: LockHolder, log: (line: string) => void = () => {}, options: { recovering?: boolean } = {}): Result<DataLock> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = join(stateDir, LOCK_FILE);
  const info = newInfo(holder);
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
      sweepTakeovers(stateDir);
      return ok(handle);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return err(new NovaConflictError(`the data lock cannot be taken (${(e as NodeJS.ErrnoException).code ?? "error"})`));
    }
    const state = inspectFile(file);
    if (state.kind === "free") continue; // released meanwhile: try again
    if (state.kind === "unreadable") return err(new NovaConflictError("the data lock is there but does not say who holds it; if no hub or restore is running, npm run hub:restore -- --clear-lock removes it"));
    if (state.alive === "yes") return err(heldError(state.info, holder));
    if (state.alive === "unknown") return err(unknownError(state.info));
    if (state.info.holder === "restore" && !options.recovering && lstatSync(join(stateDir, MARKER_FILE), { throwIfNoEntry: false }) !== undefined) return err(interruptedError(state.why ?? "its process is gone"));
    const busy = engineBusy(stateDir, state.info.holder, state.why);
    if (busy) return err(busy);
    // Provably dead: take it over, one taker at a time.
    const taken = takeOver(stateDir, state.info, text);
    if (!taken.ok) return taken;
    if (!taken.value) continue; // changed hands meanwhile: look again
    sweepTakeovers(stateDir);
    log(`backup: the data lock left by ${describeHolder(state.info)} was taken over: it is not running (${state.why ?? "gone"})`);
    return ok(handle);
  }
  return err(new NovaConflictError("the data lock keeps changing hands; try again"));
}

/**
 * The election of who may replace or clear the lock with `token`. Won: `end`
 * lets go of it (`gone`: that lock is not there any more, so its whole
 * election is removed). Lost: `by` is who is at it, known to run, or (unless
 * `confirmed`) not provably dead.
 */
function electTaker(stateDir: string, token: string | undefined, confirmed = false): { won: true; end(gone: boolean): void } | { won: false; by: LockState } {
  const text = `${JSON.stringify(newInfo("restore"))}\n`;
  const dead: string[] = [];
  let over = token;
  let by: LockState = { kind: "unreadable" };
  for (let i = 0; i < 1000; i++) {
    const file = takeoverFile(stateDir, over);
    try {
      createExclusive(file, text);
      return {
        won: true,
        end: (gone) => {
          for (const f of gone ? [...dead, file] : [file]) rmSync(f, { force: true });
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    by = inspectFile(file);
    if (by.kind === "free") continue; // it let go meanwhile: try again
    if (by.kind === "held" ? by.alive !== "dead" && !(confirmed && by.alive === "unknown") : !confirmed) return { won: false, by };
    dead.push(file);
    over = by.kind === "held" ? by.info.token : `${NO_TOKEN} ${over ?? ""}`;
  }
  return { won: false, by };
}

/** A temp file of the state folder's own files (state.ts, viaTemp); a lock's, or any other. */
const TEMP_FILE = /^(?:(data\.lock)|restore-in-progress\.json|backup-status\.json|after-delete-pending|repository\.json)(?:\.takeover-[0-9a-f]+)?\.[0-9a-f]{12}\.tmp$/;
/** A process taking the lock writes its temp file and links it at once; one this old was left by a crash. */
const OLD_TEMP_MS = 10 * 60_000;

/**
 * Removes what takeovers of earlier locks left, and temp files a crash or a
 * full disk left (only the lock's holder writes the others; a lock's own may
 * be one a process is making now, unless it is old). Only for the lock's holder: no election but its own lock's matters any more. */
function sweepTakeovers(stateDir: string): void {
  try {
    for (const n of readdirSync(stateDir)) {
      const file = join(stateDir, n);
      const temp = TEMP_FILE.exec(n);
      if (n.startsWith(TAKEOVER_PREFIX)) rmSync(file, { force: true });
      else if (temp) {
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (st?.isFile() && (!temp[1] || Date.now() - st.mtimeMs > OLD_TEMP_MS)) rmSync(file, { force: true });
      }
    }
  } catch {
    // Only litter.
  }
}

/** Replaces a dead holder's lock with ours. Answers false when the lock changed hands meanwhile. */
function takeOver(stateDir: string, dead: LockInfo, text: string): Result<boolean> {
  const file = join(stateDir, LOCK_FILE);
  let gone = false;
  let end = (_gone: boolean) => {};
  try {
    const e = electTaker(stateDir, dead.token);
    if (!e.won) {
      const stuck = e.by.kind !== "held" || e.by.alive !== "yes";
      return err(new NovaConflictError(`another process is taking the data lock over; try again${stuck ? ". If no hub or restore is running on this data anywhere, npm run hub:restore -- --clear-lock removes the lock" : ""}`));
    }
    end = e.end;
    const now = inspectFile(file);
    gone = !(now.kind === "held" && now.info.token === dead.token);
    if (gone) return ok(false);
    viaTemp(file, text, (tmp) => renameSync(tmp, file));
    gone = true;
    return ok(true);
  } catch {
    return err(new NovaConflictError("the data lock cannot be taken over"));
  } finally {
    end(gone);
  }
}

/** What can be said of a lock file that does not say who holds it: its size, when it was last written, its owner. */
export function describeUnreadableLock(stateDir: string): { bytes: number; modifiedAt: string; uid: number } | undefined {
  try {
    const st = lstatSync(join(stateDir, LOCK_FILE));
    return { bytes: st.size, modifiedAt: st.mtime.toISOString(), uid: st.uid };
  } catch {
    return undefined;
  }
}

const sameLock = (a: LockState, b: LockState) => a.kind === b.kind && (a.kind !== "held" || (b.kind === "held" && a.info.token === b.info.token));

/**
 * Removes a lock whose holder is provably dead (npm run hub:restore --
 * --clear-lock), once elected (electTaker) so no taker races it; refuses a
 * live one. A holder that cannot be checked from here (another container or
 * machine), or a lock that does not say who holds it, is removed only with
 * `confirmed` (the owner typed it, having seen what is known: `seen`, the
 * state the first call answered; a lock that is another one by then is left
 * alone). The same goes for a takeover that was left half way (`takeover`).
 */
export function clearDataLock(
  stateDir: string,
  options: { confirmed?: boolean; seen?: LockState } = {},
): Result<{ cleared: LockInfo | undefined; needsConfirmation?: false } | { cleared: undefined; needsConfirmation: true; state: LockState; takeover?: true }> {
  const file = join(stateDir, LOCK_FILE);
  const state = inspectFile(file);
  if (options.seen !== undefined && state.kind !== "free" && !sameLock(options.seen, state)) return err(new NovaConflictError("the data lock changed hands while you were asked; look again"));
  if (state.kind === "free") return ok({ cleared: undefined });
  if (state.kind === "held" && state.alive === "yes") return err(new NovaConflictError(`${describeHolder(state.info)} holds the data lock and is running; stop it first`));
  const busy = engineBusy(stateDir, state.kind === "held" ? state.info.holder : "restore", state.kind === "held" ? state.why : undefined);
  if (busy) return err(busy);
  if ((state.kind === "unreadable" || state.alive === "unknown") && !options.confirmed) return ok({ cleared: undefined, needsConfirmation: true, state });
  let e: ReturnType<typeof electTaker>;
  try {
    e = electTaker(stateDir, state.kind === "held" ? state.info.token : undefined, options.confirmed);
  } catch {
    return err(new NovaConflictError("the data lock cannot be cleared"));
  }
  if (!e.won) {
    if (options.confirmed || (e.by.kind === "held" && e.by.alive === "yes")) return err(new NovaConflictError("another process is taking the data lock over; try again"));
    return ok({ cleared: undefined, needsConfirmation: true, state, takeover: true });
  }
  let gone = false;
  try {
    // Only the lock that was looked at: one that changed hands meanwhile is left alone.
    if (!sameLock(state, inspectFile(file))) return err(new NovaConflictError("the data lock changed hands while it was being cleared; look again"));
    rmSync(file, { force: true });
    gone = true;
    return ok({ cleared: state.kind === "held" ? state.info : undefined });
  } finally {
    e.end(gone);
  }
}
