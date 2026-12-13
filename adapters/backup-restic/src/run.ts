// Runs the restic program, one process per call.
//
// - The repository's location and the key file's path go in its environment,
//   never in its command line (which any user of the machine can read). It gets
//   nothing else of the hub's environment but TZ and TMPDIR.
// - Every call has a time limit. Past it restic is asked to end (it removes its
//   lock), then killed. The call answers then even if the process cannot be
//   killed (a disk that hangs), and no other restic is started until that one
//   is gone, so they do not pile up.
// - stopRestic() stops every restic this process started and waits until each
//   has ended, so a restore cancelled with Ctrl-C can remove what restic wrote
//   knowing nothing writes there any more. It runs when the process exits too.
// - Each restic started gets a record in runDir (when given): this machine's
//   boot, this process's pid namespace, restic's pid and start time. A lock
//   restic leaves behind is removed only when such a record says its process is
//   gone (locks.ts).
// - What restic writes to stderr names the repository: it is kept for the
//   adapter to tell one failure from another, and never passed on.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { BackupEngineRun } from "@nova/contracts/ports/backup.port";

export interface RunResult {
  /** restic's exit code; undefined when it did not run to its end. */
  code: number | undefined;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The limit that ran out. */
  timeoutMs: number;
  /** The signal that ended restic, when one did. */
  signal?: NodeJS.Signals;
}

const STDERR_KEPT = 256 * 1024;

/** The exit codes restic ends with by itself, its lock released (0 ok, 1 fatal, 3 incomplete, 10 no repository, 11 locked, 12 wrong password). */
const OWN_EXIT_CODES = new Set([0, 1, 3, 10, 11, 12]);

/** restic processes of this process: it does not leave them behind when it ends. */
const running = new Set<ChildProcess>();
let hooked = false;

/** Whether a process of ours has ended (a zombie has: it only waits to be reaped). */
function ended(pid: number): boolean {
  try {
    return /^\d+ \(.*\) [ZX] /s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Stops every restic this process started, and waits (blocking, at most
 * about waitMs) until each has ended. Answers the pids of those that have
 * not: a process stuck on a disk that hangs may not end even when killed.
 */
export function stopRestic(waitMs = 5000): number[] {
  const pids = [...running].map((c) => c.pid).filter((p): p is number => p !== undefined && !ended(p));
  const wait = (ms: number) => {
    const end = Date.now() + ms;
    while (pids.some((p) => !ended(p)) && Date.now() < end) pause(10);
  };
  for (const p of pids) kill(p, "SIGTERM");
  wait(waitMs * 0.6);
  for (const p of pids) if (!ended(p)) kill(p, "SIGKILL");
  wait(waitMs * 0.4);
  return pids.filter((p) => !ended(p));
}

function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // gone already
  }
}

/** What a run record holds: the port's BackupEngineRun, which the hub reads. */
export type RunRecord = BackupEngineRun;

export function thisBoot(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return undefined;
  }
}

export function thisPidNamespace(): string | undefined {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

/** When a process started, in clock ticks since boot; undefined when it is not there or it cannot be told. */
export function startTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const n = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isSafeInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the run record of a process of ours, durably (a power cut must not leave it empty); answers its file. */
export function writeRunRecord(runDir: string, pid: number): string | undefined {
  const boot = thisBoot();
  const started = startTicks(pid);
  const pidNamespace = thisPidNamespace();
  if (boot === undefined || started === undefined || pidNamespace === undefined) return undefined;
  try {
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const file = join(runDir, `${pid}.json`);
    const fd = openSync(`${file}.tmp`, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify({ boot, pidNamespace, pid, started } satisfies RunRecord));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${file}.tmp`, file);
    const dir = openSync(runDir, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    return file;
  } catch {
    return undefined;
  }
}

export interface RunnerOptions {
  restic: string;
  repository: string;
  passwordFile: string;
  /** How long restic has to end by itself once asked. */
  killAfterMs: number;
  /** Where each running restic is recorded (see above); none: no lock it leaves is ever removed. */
  runDir?: string;
}

export class ResticRunner {
  readonly #o: RunnerOptions;
  /** Processes past their time limit that are still there. */
  readonly #stuck = new Set<ChildProcess>();

  constructor(options: RunnerOptions) {
    this.#o = options;
  }

  run(args: string[], timeoutMs: number, onLine?: (line: string) => void): Promise<RunResult> {
    const out: RunResult = { code: undefined, stdout: "", stderr: "", timedOut: false, timeoutMs };
    if (this.#stuck.size > 0) return Promise.resolve({ ...out, timedOut: true });
    return new Promise((resolve) => {
      const env: Record<string, string> = { RESTIC_REPOSITORY: this.#o.repository, RESTIC_PASSWORD_FILE: this.#o.passwordFile, RESTIC_PROGRESS_FPS: "1" };
      for (const k of ["TZ", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k];
      // A group of its own: Ctrl-C in the hub's terminal is the hub's to handle.
      const child = spawn(this.#o.restic, ["--no-cache", ...args], { env, cwd: "/", detached: true, stdio: ["ignore", "pipe", "pipe"] });
      if (!hooked) {
        hooked = true;
        process.on("exit", () => stopRestic());
      }
      running.add(child);
      const recorded = child.pid !== undefined && this.#o.runDir !== undefined ? writeRunRecord(this.#o.runDir, child.pid) : undefined;
      let failure: unknown;
      let kill: NodeJS.Timeout | undefined;
      let giveUp: NodeJS.Timeout | undefined;
      const limit = setTimeout(() => {
        out.timedOut = true;
        this.#stuck.add(child);
        child.kill("SIGTERM");
        kill = setTimeout(() => child.kill("SIGKILL"), this.#o.killAfterMs);
        giveUp = setTimeout(done, this.#o.killAfterMs + 1000);
      }, timeoutMs);
      const done = () => {
        clearTimeout(limit);
        clearTimeout(giveUp);
        resolve(out);
      };
      let rest = "";
      const lines = (chunk: string) => {
        const all = (rest + chunk).split("\n");
        rest = all.pop()!;
        for (const l of all) if (l !== "") onLine!(l);
      };
      const read = (chunk: string) => {
        if (failure !== undefined) return;
        try {
          if (onLine) lines(chunk);
          else out.stdout += chunk;
        } catch (e) {
          failure = e;
          child.kill("SIGTERM");
        }
      };
      child.stdout.setEncoding("utf8").on("data", read);
      child.stderr.setEncoding("utf8").on("data", (c: string) => (out.stderr = (out.stderr + c).slice(-STDERR_KEPT)));
      child.on("error", () => {
        // It could not be started, or a signal could not be sent.
        if (child.pid === undefined) {
          running.delete(child);
          done();
        }
      });
      child.on("exit", (code, signal) => {
        running.delete(child);
        // restic killed by a signal (its time limit, stopRestic, the OOM killer), or one that
        // crashed (a Go panic is exit 2), may leave its lock: the record stays, so that lock can be
        // told dead and removed (locks.ts); dropEndedRecords removes it then. restic that ended by
        // itself with one of its own exit codes released its lock.
        if (recorded && signal === null && code !== null && OWN_EXIT_CODES.has(code)) rmSync(recorded, { force: true });
        this.#stuck.delete(child);
        clearTimeout(kill);
      });
      child.on("close", (code, signal) => {
        if (onLine && rest !== "") read("\n");
        if (code !== null && failure === undefined) out.code = code;
        if (signal !== null) out.signal = signal;
        done();
      });
    });
  }
}
