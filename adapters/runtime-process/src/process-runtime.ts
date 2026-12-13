// Process runtime: runs each service version as a local child process
// (contracts/ports/service-runtime.port.ts). The command comes from the
// manifest's run.process section; the runtime picks a free loopback port and
// passes it in PORT, so the base URL is http://<host>:<PORT>.
//
// The port comes from the runtime's own range (default 20000-29999), outside
// the range the kernel hands out by itself. A port has to be released before
// the child can bind it; a port from the kernel's ephemeral range (what
// binding port 0 gives) can be handed to any other process's listen(0) or
// outgoing connection in that gap, and the service then either fails to bind
// or, worse, its base URL reaches somebody else's server. Nothing gets a port
// in our range without asking for that port by number.
//
// Guarantees beyond the port:
// - The child gets only PATH from the hub's environment (plus the manifest's
//   env, PORT, NOVA_SERVICE_ID and NOVA_SERVICE_VERSION). Hub secrets never
//   leak into a service through its environment.
// - Each child runs in its own process group. Stopping a version signals the
//   whole group: SIGTERM, then, once the group is empty or the grace period
//   is over, SIGKILL to the group whatever the leader did. Helpers a service
//   spawns stop with it, even ones that ignore SIGTERM and outlive the
//   leader. That holds for every route that stops a version (stop, update,
//   rollback, remove, close), and for a version whose leader already exited
//   on its own: its group is reaped when it is stopped, started again or the
//   runtime closes.
// - After close() starts, nothing starts any more: start() is
//   NovaUnavailableError.
// - Calls touching one service are serialised, so two concurrent starts can
//   never spawn two processes.
//
// Known gaps (README): instances live in this process's memory. If the hub
// dies without stopping them (e.g. SIGKILL), its children keep running and
// are not re-adopted; the Service Manager starts fresh ones on the next boot.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  NovaConflictError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaUnavailableError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { InstanceInfo, InstanceRef, ServiceRuntimePort } from "@nova/contracts/ports/service-runtime.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";

export interface ProcessRuntimeOptions {
  /** Base for a relative run.process.cwd. Default: the hub's working directory. */
  workDir?: string;
  /** Interface services bind to and are reached on. Default 127.0.0.1. */
  host?: string;
  /** Time between SIGTERM and SIGKILL on stop. Default 5000 ms. */
  stopGraceMs?: number;
  /** Health-check timeout when the manifest sets none. Default 2000 ms. */
  defaultHealthTimeoutMs?: number;
  /** When set, each instance's stdout/stderr is appended to <logDir>/<id>@<version>.log; otherwise discarded. */
  logDir?: string;
  /**
   * Ports services are given, inclusive. Default 20000-29999. Keep it clear
   * of the kernel's ephemeral range (Linux: /proc/sys/net/ipv4/ip_local_port_range);
   * ports inside that range are skipped, unless the whole range is inside it.
   */
  portRange?: { from: number; to: number };
}

interface Instance {
  manifest: ServiceManifest;
  state: "installed" | "running" | "exited";
  child?: ChildProcess | undefined;
  /** Process group of the last start, until it is known to be empty. Outlives the leader. */
  pgid?: number | undefined;
  exitPromise?: Promise<void>;
  /** The port of the last start, held until the instance is reaped. */
  port?: number | undefined;
  baseUrl?: string;
  startedAt?: string;
  exitCode?: number;
  exitSignal?: string;
}

const now = (): string => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Signals a whole process group; a group that no longer exists is fine. */
function signalGroup(pgid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch (e) {
    // ESRCH: nobody left in the group. EPERM: something there we may not signal (not ours).
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Waits until the group is empty or the deadline passes; true when empty. */
async function groupGone(pgid: number, deadline: number): Promise<boolean> {
  for (;;) {
    if (!signalGroup(pgid, 0)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

const keyOf = (r: InstanceRef): string => `${r.serviceId}@${r.version}`;

export const DEFAULT_PORT_RANGE = { from: 20000, to: 29999 } as const;

/** The kernel's own range for port 0 and outgoing connections (Linux), or undefined. */
function ephemeralRange(): { from: number; to: number } | undefined {
  try {
    const [from, to] = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number);
    return Number.isInteger(from) && Number.isInteger(to) ? { from: from!, to: to! } : undefined;
  } catch {
    return undefined;
  }
}

/** True when `port` can be bound on `host` right now. */
function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once("error", () => done(false));
    srv.listen(port, host, () => srv.close(() => done(true)));
  });
}

function describeFetchError(e: unknown, timeoutMs: number): string {
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return `timed out after ${timeoutMs} ms`;
  const code = (e as { cause?: { code?: unknown } })?.cause?.code;
  if (code === "ECONNREFUSED") return "connection refused";
  if (typeof code === "string") return `request failed (${code})`;
  return "request failed";
}

export class ProcessRuntime implements ServiceRuntimePort {
  readonly #instances = new Map<string, Instance>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #workDir: string;
  readonly #host: string;
  readonly #stopGraceMs: number;
  readonly #healthTimeoutMs: number;
  readonly #logDir: string | undefined;
  readonly #portRange: { from: number; to: number };
  #closing = false;

  constructor(options: ProcessRuntimeOptions = {}) {
    this.#workDir = resolve(options.workDir ?? process.cwd());
    this.#host = options.host ?? "127.0.0.1";
    this.#stopGraceMs = options.stopGraceMs ?? 5000;
    this.#healthTimeoutMs = options.defaultHealthTimeoutMs ?? 2000;
    this.#logDir = options.logDir;
    const range = options.portRange ?? DEFAULT_PORT_RANGE;
    if (!Number.isInteger(range.from) || !Number.isInteger(range.to) || range.from < 1 || range.to > 65535 || range.from > range.to) {
      throw new RangeError(`portRange must be whole ports within 1-65535, from <= to (got ${range.from}-${range.to})`);
    }
    this.#portRange = range;
  }

  install(manifest: ServiceManifest): Promise<Result<InstanceInfo>> {
    const id = typeof manifest?.id === "string" ? manifest.id : "";
    return this.#locked(id, async () => this.#install(manifest));
  }

  start(ref: InstanceRef): Promise<Result<InstanceInfo>> {
    return this.#locked(ref.serviceId, () => this.#start(ref));
  }

  stop(ref: InstanceRef): Promise<Result<InstanceInfo>> {
    return this.#locked(ref.serviceId, () => this.#stop(ref));
  }

  async inspect(ref: InstanceRef): Promise<Result<InstanceInfo>> {
    const inst = this.#instances.get(keyOf(ref));
    return inst ? ok(this.#info(ref, inst)) : err(this.#notFound(ref));
  }

  async checkHealth(ref: InstanceRef): Promise<Result<ServiceHealth>> {
    const inst = this.#instances.get(keyOf(ref));
    if (!inst) return err(this.#notFound(ref));
    const checkedAt = now();
    if (inst.state !== "running" || !inst.baseUrl) {
      const message =
        inst.state === "exited"
          ? `process exited (${inst.exitSignal ? `signal ${inst.exitSignal}` : `code ${inst.exitCode ?? "unknown"}`})`
          : "not running";
      return ok({ status: "unhealthy", checkedAt, message });
    }
    const endpoint = inst.manifest.health.endpoint;
    const url = /^https?:\/\//.test(endpoint) ? endpoint : new URL(endpoint, inst.baseUrl).toString();
    const timeoutMs = inst.manifest.health.timeoutMs ?? this.#healthTimeoutMs;
    const started = performance.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      await res.body?.cancel();
      const latencyMs = Math.round(performance.now() - started);
      return res.status >= 200 && res.status < 300
        ? ok({ status: "healthy", checkedAt, latencyMs })
        : ok({ status: "unhealthy", checkedAt, latencyMs, message: `health endpoint answered ${res.status}` });
    } catch (e) {
      return ok({ status: "unhealthy", checkedAt, message: `health check ${describeFetchError(e, timeoutMs)}` });
    }
  }

  update(from: InstanceRef, to: ServiceManifest): Promise<Result<InstanceInfo>> {
    return this.#locked(from.serviceId, async () => {
      if (to?.id !== from.serviceId) {
        return err(new NovaInvalidInputError("update must keep the service id", [{ path: "/id", message: `must be "${from.serviceId}"` }]));
      }
      if (to.version === from.version) {
        return err(new NovaInvalidInputError("update needs a different version", [{ path: "/version", message: `is already ${from.version}` }]));
      }
      const fromInst = this.#instances.get(keyOf(from));
      if (!fromInst) return err(this.#notFound(from));
      const installed = this.#install(to);
      if (!installed.ok) return installed;
      const toRef: InstanceRef = { serviceId: to.id, version: to.version };
      const toInst = this.#instances.get(keyOf(toRef))!;
      if (toInst.state === "running" && fromInst.state !== "running") return ok(this.#info(toRef, toInst));
      return this.#switch(from, toRef);
    });
  }

  rollback(from: InstanceRef, to: InstanceRef): Promise<Result<InstanceInfo>> {
    return this.#locked(from.serviceId, async () => {
      if (from.serviceId !== to.serviceId) {
        return err(new NovaInvalidInputError("rollback stays within one service", [{ path: "/serviceId", message: `must be "${from.serviceId}"` }]));
      }
      if (!this.#instances.has(keyOf(to))) return err(this.#notFound(to));
      return this.#switch(from, to);
    });
  }

  remove(ref: InstanceRef): Promise<Result<void>> {
    return this.#locked(ref.serviceId, async () => {
      if (!this.#instances.has(keyOf(ref))) return ok(undefined);
      const stopped = await this.#stop(ref);
      if (!stopped.ok) return stopped;
      this.#instances.delete(keyOf(ref));
      return ok(undefined);
    });
  }

  async health(): Promise<ServiceHealth> {
    const running = [...this.#instances.values()].filter((i) => i.state === "running").length;
    return { status: "healthy", checkedAt: now(), message: `${running} instance(s) running` };
  }

  /**
   * Stops every instance, running or exited, and reaps their process groups.
   * From the moment it is called nothing starts any more. For hub shutdown
   * and test cleanup; not part of the port. Safe to call twice.
   */
  async close(): Promise<void> {
    this.#closing = true;
    const refs = [...this.#instances.values()].map((i) => ({ serviceId: i.manifest.id, version: i.manifest.version }));
    await Promise.all(refs.map((r) => this.stop(r)));
  }

  // --- internals (callers hold the service's lock) ---

  async #locked<T>(serviceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(serviceId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.#locks.set(serviceId, tail);
    try {
      return await run;
    } finally {
      if (this.#locks.get(serviceId) === tail) this.#locks.delete(serviceId);
    }
  }

  #install(manifest: ServiceManifest): Result<InstanceInfo> {
    const command = manifest?.run?.process?.command;
    if (typeof manifest?.id !== "string" || typeof manifest?.version !== "string" || typeof command !== "string" || command === "") {
      return err(
        new NovaInvalidInputError("this runtime starts services from a manifest's run.process section, and this manifest has none", [
          { path: "/run/process", message: "is required by the process runtime" },
        ]),
      );
    }
    const ref: InstanceRef = { serviceId: manifest.id, version: manifest.version };
    const existing = this.#instances.get(keyOf(ref));
    if (existing) {
      if (!isDeepStrictEqual(existing.manifest, manifest)) {
        return err(new NovaConflictError(`${keyOf(ref)} is already installed with a different manifest`));
      }
      return ok(this.#info(ref, existing));
    }
    const inst: Instance = { manifest: structuredClone(manifest), state: "installed" };
    this.#instances.set(keyOf(ref), inst);
    return ok(this.#info(ref, inst));
  }

  async #start(ref: InstanceRef): Promise<Result<InstanceInfo>> {
    const inst = this.#instances.get(keyOf(ref));
    if (!inst) return err(this.#notFound(ref));
    if (inst.state === "running") return ok(this.#info(ref, inst));
    if (this.#closing) return err(new NovaUnavailableError(`the runtime is shutting down; ${keyOf(ref)} was not started`));
    // A previous run whose leader exited may have left helpers behind: reap them first.
    await this.#reap(inst);
    const run = inst.manifest.run!.process;
    const port = await this.#freePort();
    if (port === undefined) {
      const { from, to } = this.#portRange;
      return err(new NovaUnavailableError(`could not find a free port in ${from}-${to} for ${keyOf(ref)}`));
    }
    const env: Record<string, string> = {};
    if (process.env["PATH"] !== undefined) env["PATH"] = process.env["PATH"];
    Object.assign(env, run.env ?? {}, {
      PORT: String(port),
      NOVA_SERVICE_ID: ref.serviceId,
      NOVA_SERVICE_VERSION: ref.version,
    });
    const cwd = run.cwd === undefined ? this.#workDir : isAbsolute(run.cwd) ? run.cwd : join(this.#workDir, run.cwd);

    let logFd: number | undefined;
    if (this.#logDir) {
      mkdirSync(this.#logDir, { recursive: true });
      logFd = openSync(join(this.#logDir, `${keyOf(ref)}.log`), "a");
    }
    const out = logFd ?? "ignore";
    let child: ChildProcess;
    try {
      child = spawn(run.command, run.args ?? [], { cwd, env, stdio: ["ignore", out, out], detached: true });
    } catch (e) {
      if (logFd !== undefined) closeSync(logFd);
      return err(new NovaUnavailableError(`could not start ${keyOf(ref)}: ${(e as { code?: string }).code ?? "spawn failed"}`));
    }
    const spawned = await new Promise<{ ok: true } | { ok: false; code: string }>((done) => {
      child.once("spawn", () => done({ ok: true }));
      child.once("error", (e: NodeJS.ErrnoException) => done({ ok: false, code: e.code ?? "spawn failed" }));
    });
    if (logFd !== undefined) closeSync(logFd);
    if (!spawned.ok) return err(new NovaUnavailableError(`could not start ${keyOf(ref)}: ${spawned.code}`));

    inst.child = child;
    inst.pgid = child.pid;
    inst.port = port;
    inst.state = "running";
    inst.baseUrl = `http://${this.#host.includes(":") ? `[${this.#host}]` : this.#host}:${port}`;
    inst.startedAt = now();
    delete inst.exitCode;
    delete inst.exitSignal;
    inst.exitPromise = new Promise((done) => {
      child.once("exit", (code, signal) => {
        if (inst.child === child) {
          inst.child = undefined;
          delete inst.baseUrl;
          if (inst.state === "running") {
            inst.state = "exited";
            if (code !== null) inst.exitCode = code;
            if (signal !== null) inst.exitSignal = signal;
          }
        }
        done();
      });
    });
    return ok(this.#info(ref, inst));
  }

  async #stop(ref: InstanceRef): Promise<Result<InstanceInfo>> {
    const inst = this.#instances.get(keyOf(ref));
    if (!inst) return err(this.#notFound(ref));
    if (inst.state === "exited") inst.state = "installed";
    // Running, or exited with its group possibly still populated: either way the group goes.
    await this.#reap(inst);
    delete inst.baseUrl;
    delete inst.startedAt;
    return ok(this.#info(ref, inst));
  }

  /**
   * Ends an instance's process group: SIGTERM to the group, wait for the
   * leader (if still running) and the rest of the group until the grace
   * period ends, then SIGKILL to the group regardless, and wait for it to
   * be gone. Nothing to do when the instance never ran or was reaped.
   */
  async #reap(inst: Instance): Promise<void> {
    const child = inst.child;
    const pgid = inst.pgid;
    if (inst.state === "running") inst.state = "installed"; // so the exit handler does not record a crash
    if (pgid === undefined) {
      inst.port = undefined;
      return;
    }
    const exited = child ? inst.exitPromise : undefined;
    const deadline = Date.now() + this.#stopGraceMs;
    if (!signalGroup(pgid, "SIGTERM") && child) child.kill("SIGTERM");
    if (exited) await Promise.race([exited, sleep(this.#stopGraceMs)]);
    await groupGone(pgid, deadline);
    signalGroup(pgid, "SIGKILL");
    if (exited) {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
    await groupGone(pgid, Date.now() + 2000);
    inst.child = undefined;
    inst.pgid = undefined;
    inst.port = undefined;
  }

  /**
   * A port in this runtime's range that no instance of ours holds, outside
   * the kernel's ephemeral range, and bindable now. Random picks, so two
   * runtimes on one machine rarely try the same port; undefined when none
   * is found.
   */
  async #freePort(): Promise<number | undefined> {
    const { from, to } = this.#portRange;
    const kernel = ephemeralRange();
    // A range wholly inside the kernel's (a host that gives the kernel nearly
    // every port) is used anyway: racy as before, but better than no port.
    const avoid = kernel && !(kernel.from <= from && to <= kernel.to) ? kernel : undefined;
    const held = new Set([...this.#instances.values()].map((i) => i.port));
    const size = to - from + 1;
    const offset = Math.floor(Math.random() * size);
    let probes = 0;
    for (let i = 0; i < size && probes < 64; i++) {
      const port = from + ((offset + i) % size);
      if (held.has(port)) continue;
      if (avoid && port >= avoid.from && port <= avoid.to) continue;
      probes++;
      if (await canBind(port, this.#host)) return port;
    }
    return undefined;
  }

  /** Stops `from` (if installed), starts `to`; on failure starts `from` again. */
  async #switch(from: InstanceRef, to: InstanceRef): Promise<Result<InstanceInfo>> {
    const hadFrom = this.#instances.has(keyOf(from));
    if (hadFrom) {
      const stopped = await this.#stop(from);
      if (!stopped.ok) return stopped;
    }
    const started = await this.#start(to);
    if (started.ok) return started;
    if (hadFrom) await this.#start(from);
    return started;
  }

  #info(ref: InstanceRef, inst: Instance): InstanceInfo {
    const info: InstanceInfo = { serviceId: ref.serviceId, version: ref.version, state: inst.state };
    if (inst.baseUrl !== undefined) info.baseUrl = inst.baseUrl;
    if (inst.startedAt !== undefined && inst.state === "running") info.startedAt = inst.startedAt;
    if (inst.exitCode !== undefined) info.exitCode = inst.exitCode;
    if (inst.exitSignal !== undefined) info.exitSignal = inst.exitSignal;
    return info;
  }

  #notFound(ref: InstanceRef): NovaNotFoundError {
    return new NovaNotFoundError(`${keyOf(ref)} is not installed in this runtime`);
  }
}
