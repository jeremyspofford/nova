// Test support for the background-agent runtime: a controllable clock,
// workers driven step by step from the test, a workspace provider fake, and
// a real in-process event bus (with real event validation) whose agent
// events are collected.

import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NovaRateLimitedError, NovaUnavailableError, type JsonValue } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import type { AgentWorker, WorkContext, WorkStep, WorkerRequirements } from "@nova/contracts/ports/agent-worker.port";
import type { WorkspaceLease, WorkspaceProviderPort, WorkspaceRequest } from "@nova/contracts/ports/workspace-provider.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import { AgentRuntime, type AgentRuntimeOptions } from "@nova/core/agents/runtime";
import type { Clock } from "@nova/core/agents/clock";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { validateEvent } from "@nova/shared/event-validator";
import { validateRun } from "@nova/shared/run-validator";

export class FakeClock implements Clock {
  t: number;
  #timers = new Map<number, { at: number; fn: () => void }>();
  #next = 1;
  constructor(start = Date.parse("2026-12-05T15:00:00Z")) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimer(handle: unknown): void {
    this.#timers.delete(handle as number);
  }
  /** Moves time forward, firing due timers in order. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.#timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.t = Math.max(this.t, due[1].at);
      due[1].fn();
    }
    this.t = end;
  }
}

/** Lets a test hand out "go" tokens one at a time; workers wait for one per step. */
export class Pacer {
  #tokens = 0;
  #waiting: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  release(n = 1): void {
    this.#tokens += n;
    while (this.#tokens > 0 && this.#waiting.length > 0) {
      this.#tokens--;
      this.#waiting.shift()!.resolve();
    }
  }
  next(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error("aborted"));
    if (this.#tokens > 0) {
      this.#tokens--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const w = { resolve, reject };
      this.#waiting.push(w);
      signal.addEventListener("abort", () => {
        this.#waiting = this.#waiting.filter((x) => x !== w);
        reject(new Error("aborted"));
      }, { once: true });
    });
  }
  get waiting(): number {
    return this.#waiting.length;
  }
}

const healthy = async (): Promise<ServiceHealth> => ({ status: "healthy", checkedAt: new Date().toISOString() });

export function worker(id: string, run: (ctx: WorkContext) => AsyncIterable<WorkStep>, requires?: WorkerRequirements): AgentWorker {
  return { id, run, health: healthy, ...(requires ? { requires } : {}) };
}

/**
 * Counts from its checkpoint to input.total, one pacer token per step,
 * checkpointing { done } and spending input.centsPerStep (default 1) each step.
 * Records where every call of run() started, so a test can see a resume.
 */
export function counter(id: string, pacer: Pacer, requires?: WorkerRequirements) {
  const starts: Array<{ runId: string; from: number; seat?: string }> = [];
  const w = worker(id, async function* (ctx) {
    const input = (ctx.input ?? {}) as { total?: number; centsPerStep?: number };
    const total = input.total ?? 3;
    let done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
    starts.push({ runId: ctx.run.id, from: done, ...(ctx.seat ? { seat: ctx.seat.id } : {}) });
    while (done < total) {
      await pacer.next(ctx.signal);
      done++;
      yield { type: "checkpoint", state: { done }, note: `counted ${done} of ${total}`, spentCents: input.centsPerStep ?? 1 };
    }
    yield { type: "result", summary: `counted to ${total}`, output: { done } as JsonValue };
  }, requires);
  return { worker: w, starts };
}

/**
 * A workspace provider fake: each run gets a real directory under a temp
 * root. release() ends the hold and keeps the directory (the work a run left
 * there that nobody took), so acquiring the run again finds it.
 */
export class FakeWorkspaces implements WorkspaceProviderPort {
  readonly root = mkdtempSync(join(tmpdir(), "nova-fake-worktrees-"));
  leases = new Map<string, WorkspaceLease>();
  /** Every acquire() request, in order. */
  requests: WorkspaceRequest[] = [];
  released: string[] = [];
  /** Every release() call, also those that failed. */
  releaseCalls = 0;
  down = false;
  /** release() fails (the backing service is unreachable). */
  releaseDown = false;
  async acquire(r: WorkspaceRequest): Promise<Result<WorkspaceLease>> {
    this.requests.push({ ...r });
    if (this.down) return err(new NovaUnavailableError("workspace host is down"));
    let lease = this.leases.get(r.runId);
    if (!lease) {
      lease = { ref: `ws-${r.runId}`, path: join(this.root, r.runId) };
      mkdirSync(lease.path, { recursive: true });
      this.leases.set(r.runId, lease);
    }
    return ok({ ...lease });
  }
  async release(ref: string): Promise<Result<void>> {
    this.releaseCalls++;
    if (this.releaseDown) return err(new NovaUnavailableError("workspace host is down"));
    this.released.push(ref);
    for (const [k, v] of this.leases) if (v.ref === ref) this.leases.delete(k);
    return ok(undefined);
  }
  health = healthy;
}

/**
 * The real validating bus (core/hub + the contract event validator), noting
 * every event it refused. The runtime only logs a refused event, and a
 * refused event is never delivered, so without this a bad payload would just
 * go missing from `events`.
 */
export class CheckedBus extends InProcessEventBus {
  readonly rejected: { type: string; message: string }[] = [];
  override async publish(event: BaseEvent) {
    const r = await super.publish(event);
    if (!r.ok) this.rejected.push({ type: event.type, message: `${r.error.message} ${JSON.stringify(r.error.details)}` });
    return r;
  }
}

export interface Harness {
  dir: string;
  clock: FakeClock;
  bus: CheckedBus;
  events: BaseEvent[];
  log: string[];
  open(extra?: Partial<AgentRuntimeOptions>): Promise<AgentRuntime>;
}

export const SESSION = { kind: "session", ref: "chat-42" } as const;
export const OWNER = { approvalTier: 2, namespaces: ["personal"] } as const;

export function harness(base: Partial<AgentRuntimeOptions> = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "nova-agents-"));
  const clock = new FakeClock();
  const bus = new CheckedBus({ validate: validateEvent, onHandlerError: (i) => console.error(`handler failed: ${String(i.error)}`) });
  const events: BaseEvent[] = [];
  bus.subscribe({ namespaces: ["personal", "client", "system"], types: ["agent.*"] }, (e) => {
    events.push(e);
  });
  const log: string[] = [];
  return {
    dir, clock, bus, events, log,
    open: (extra = {}) =>
      AgentRuntime.open({
        dataDir: dir, bus, workers: [], machines: [{ id: "hub", maxConcurrent: 4 }], clock, validateRun,
        log: (l) => log.push(l), ...base, ...extra,
      }),
  };
}

/** An event's payload as plain fields, read without assuming which event it is. */
export function payloadOf(e: BaseEvent): Record<string, unknown> {
  return Object.fromEntries(Object.entries(e.payload));
}

/** Lets promise chains and event delivery settle. */
export async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

export function spawnReq(workerId: string, extra: Record<string, unknown> = {}) {
  return { kind: "worker" as const, worker: workerId, goal: `test ${workerId}`, spawnedBy: SESSION, authority: { ...OWNER, namespaces: [...OWNER.namespaces] }, budget: { limitCents: 100 }, ...extra };
}

/**
 * A worker whose every step is one paid call (e.g. a model request) that does
 * not stop when the signal aborts, the way an HTTP request already sent keeps
 * going. Each call costs input.centsPerCall (default 30) and finishes when the
 * test calls finishCall(). Between calls the worker keeps the abort contract:
 * once its signal is aborted it starts no new call and ends. With input.calls
 * it ends with a result after that many calls; without, it calls until stopped.
 */
export function paidCalls(id: string, requires?: WorkerRequirements) {
  const pending: Array<() => void> = [];
  const state = { started: 0, finished: 0 };
  const w = worker(id, async function* (ctx) {
    const input = (ctx.input ?? {}) as { centsPerCall?: number; calls?: number };
    const cents = input.centsPerCall ?? 30;
    let made = 0;
    while (!ctx.signal.aborted) {
      if (input.calls !== undefined && made >= input.calls) {
        yield { type: "result", summary: `made ${made} paid calls` };
        return;
      }
      state.started++;
      await new Promise<void>((resolve) => pending.push(resolve));
      state.finished++;
      made++;
      yield { type: "spend", spentCents: cents };
    }
  }, requires);
  return {
    worker: w,
    state,
    /** Calls in flight right now. */
    get inFlight() {
      return pending.length;
    },
    /** Finishes the oldest call in flight; false when none is. */
    finishCall(): boolean {
      const r = pending.shift();
      r?.();
      return r !== undefined;
    },
  };
}

/**
 * A stand-in for an LLM seat worker: needs a seat, and each step is a model
 * call that takes input.callMs (default 5) and costs input.centsPerCall
 * (default 3). Aborted mid-call it cancels the call and reports what the
 * part-done call cost (1 cent) as its final spend step, as the worker port
 * asks. With input.usageLimit it hits its seat's usage limit on the first
 * call, the way a provider says "come back in a minute".
 */
export function fakeSeatWorker(id = "fake-seat"): AgentWorker {
  return worker(id, async function* (ctx) {
    const input = (ctx.input ?? {}) as { calls?: number; callMs?: number; centsPerCall?: number; usageLimit?: boolean };
    let done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
    const calls = input.calls ?? 2;
    while (done < calls) {
      if (input.usageLimit) {
        yield { type: "fail", error: new NovaRateLimitedError(`seat ${ctx.seat?.id} is at its usage limit`, 60_000) };
        return;
      }
      const finished = await new Promise<boolean>((resolve) => {
        if (ctx.signal.aborted) return resolve(false);
        const t = setTimeout(() => resolve(true), input.callMs ?? 5);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve(false);
        }, { once: true });
      });
      if (!finished) {
        yield { type: "spend", spentCents: 1 };
        return;
      }
      done++;
      yield { type: "checkpoint", state: { done }, note: `call ${done} of ${calls} on ${ctx.seat?.id}`, spentCents: input.centsPerCall ?? 3 };
    }
    yield { type: "result", summary: `answered in ${calls} calls on ${ctx.seat?.id}` };
  }, { seat: {} });
}
