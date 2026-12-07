// Runs the restic program, one process per call.
//
// - The repository's location and the key file's path go in its environment,
//   never in its command line (which any user of the machine can read). It gets
//   nothing else of the hub's environment but TZ and TMPDIR.
// - Every call has a time limit. Past it restic is asked to end (it removes its
//   lock), then killed. The call answers then even if the process cannot be
//   killed (a disk that hangs), and no other restic is started until that one
//   is gone, so they do not pile up.
// - What restic writes to stderr names the repository: it is kept for the
//   adapter to tell one failure from another, and never passed on.

import { spawn, type ChildProcess } from "node:child_process";

export interface RunResult {
  /** restic's exit code; undefined when it did not run to its end. */
  code: number | undefined;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The limit that ran out. */
  timeoutMs: number;
}

const STDERR_KEPT = 256 * 1024;

/** restic processes of this hub: it does not leave them behind when it ends. */
const running = new Set<ChildProcess>();
let hooked = false;

export interface RunnerOptions {
  restic: string;
  repository: string;
  passwordFile: string;
  /** How long restic has to end by itself once asked. */
  killAfterMs: number;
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
        process.on("exit", () => {
          for (const c of running) c.kill("SIGTERM");
        });
      }
      running.add(child);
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
      child.on("exit", () => {
        running.delete(child);
        this.#stuck.delete(child);
        clearTimeout(kill);
      });
      child.on("close", (code) => {
        if (onLine && rest !== "") read("\n");
        if (code !== null && failure === undefined) out.code = code;
        done();
      });
    });
  }
}
