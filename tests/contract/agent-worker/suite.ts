// Contract suite for contracts/ports/agent-worker.port.ts. Every agent worker
// (the dev demo worker, the test fakes, and later every LLM seat worker
// adapter) runs these identical cases:
//
//   agentWorkerContract("claude-code seat", () => ({
//     worker: new ClaudeCodeWorker({ ... }),
//     finishing: { input: { ... } },   // a run that ends on its own
//     long: { input: { ... } },        // a run still working when aborted
//     usageLimit: { input: { ... } },  // seat workers: a run that hits the seat's limit
//   }));
//
// The obligations, from the port:
// - stop promptly when ctx.signal aborts: the call in flight ends within
//   abortBoundMs, then at most one final "spend" step, then the iterable ends;
// - end a run with exactly one "result" or "fail" step, and nothing after it;
// - report spend as whole cents >= 0, also after an abort;
// - a seat worker signals its seat's usage limit with NovaRateLimitedError
//   carrying retryAfterMs (a whole number of ms >= 0);
// - need no owner text in events: run through the real runtime and the real
//   validating bus, no step text (notes, question, summary, error message)
//   nor the goal shows up in any event, and no event is refused;
// - use ctx.withSlot() as a scope: every callback it starts has settled by
//   the time its run ends (a callback still running holds a slot), and it
//   starts none after its signal aborted. The suite's withSlot() records
//   every call (SlotRecord) so a worker's use of it is checked, not ignored.
//
// Each obligation is also exported as a check returning its violations, so
// tests/contract/agent-worker/broken.test.ts can prove a broken worker fails.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NovaConflictError, NovaError, NovaNotSupportedError, type JsonValue } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { AgentWorker, WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { Run } from "@nova/contracts/schemas/run";
import { FakeWorkspaces, harness, settle, SESSION } from "../../agents/support.ts";
import { waitFor } from "../wait.ts";

export interface WorkerScenario {
  input?: JsonValue;
}

export interface WorkerSubject {
  worker: AgentWorker;
  /** A run that ends on its own (with advance() called while the suite pulls). */
  finishing: WorkerScenario;
  /** A run that is still working when the suite aborts it, with a call in flight. */
  long: WorkerScenario;
  /** Required for a worker that needs a seat: a run that hits the seat's usage limit. */
  usageLimit?: WorkerScenario;
  /** Lets the worker make progress (a test fake's tokens or calls). Called while the suite pulls and after an abort. */
  advance?(): void;
  /** How long after an abort the worker may take to end. Default 2000 ms. */
  abortBoundMs?: number;
  /** How long a finishing run may take. Default 10 s. */
  finishBoundMs?: number;
}

const TIMED_OUT = Symbol("timed out");

async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<typeof TIMED_OUT>((r) => (t = setTimeout(() => r(TIMED_OUT), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

/** What a worker did with ctx.withSlot() in one run. */
export interface SlotRecord {
  /** Callbacks started. */
  calls: number;
  /** Callbacks running now. */
  running: number;
  /** withSlot() calls made after the signal aborted (refused, as the runtime does). */
  afterAbort: number;
}

function contextFor(subject: WorkerSubject, scenario: WorkerScenario, signal: AbortSignal, slot: SlotRecord = { calls: 0, running: 0, afterAbort: 0 }): WorkContext {
  const now = new Date().toISOString();
  const run: Run = {
    id: "run-contract", kind: "worker", status: "running", goal: "agent worker contract", spawnedBy: { kind: "session", ref: "contract" },
    namespace: "personal", approvalTier: 1, budget: { limitCents: 100_000, spentCents: 0 }, machine: "hub", createdAt: now, updatedAt: now,
  };
  const seat = subject.worker.requires?.seat;
  return {
    run,
    input: scenario.input,
    checkpoint: undefined,
    answers: [],
    ...(seat ? { seat: { id: "seat-a", provider: seat.providers?.[0] ?? "anthropic", machine: "hub" } } : {}),
    ...(subject.worker.requires?.workspace ? { workspace: { ref: "ws-contract", path: mkdtempSync(join(tmpdir(), "nova-worker-ws-")) } } : {}),
    signal,
    spawnSubagent: async () => err(new NovaNotSupportedError("the worker contract suite runs no subagents", "agents.subagents")),
    awaitSubagent: async () => err(new NovaNotSupportedError("the worker contract suite runs no subagents", "agents.subagents")),
    // No subagents, so the run always holds its slot: fn runs at once. Each
    // call is recorded; after an abort it is refused, as the runtime does.
    withSlot: async <T>(fn: () => Promise<T>): Promise<T> => {
      if (signal.aborted) {
        slot.afterAbort++;
        throw new NovaConflictError("this run is no longer running");
      }
      slot.calls++;
      slot.running++;
      try {
        return await fn();
      } finally {
        slot.running--;
      }
    },
  };
}

function spendViolation(step: WorkStep, when: string): string | undefined {
  const c = step.spentCents;
  if (c === undefined) return step.type === "spend" ? `a spend step ${when} has no spentCents` : undefined;
  return Number.isInteger(c) && c >= 0 ? undefined : `a ${step.type} step ${when} reported spentCents ${String(c)}, not a whole number of cents >= 0`;
}

/** Pulls a run to its end. Returns the steps, what it threw, and the violations of the "ends with exactly one result or fail" rule. */
async function pullToEnd(subject: WorkerSubject, scenario: WorkerScenario, slot?: SlotRecord): Promise<{ steps: WorkStep[]; thrown?: unknown; violations: string[] }> {
  const abort = new AbortController();
  const it = subject.worker.run(contextFor(subject, scenario, abort.signal, slot))[Symbol.asyncIterator]();
  const steps: WorkStep[] = [];
  const violations: string[] = [];
  const deadline = Date.now() + (subject.finishBoundMs ?? 10_000);
  try {
    for (;;) {
      const pending = it.next();
      let next: IteratorResult<WorkStep> | typeof TIMED_OUT = TIMED_OUT;
      // Keep letting the worker progress while it works on this step.
      while (Date.now() < deadline) {
        subject.advance?.();
        next = await within(pending, Math.max(1, Math.min(5, deadline - Date.now())));
        if (next !== TIMED_OUT) break;
      }
      if (next === TIMED_OUT) {
        pending.catch(() => {});
        violations.push(`the run did not end within ${subject.finishBoundMs ?? 10_000} ms`);
        abort.abort();
        break;
      }
      if (next.done) break;
      const step = next.value;
      const bad = spendViolation(step, "of a run");
      if (bad) violations.push(bad);
      const ended = steps.some((s) => s.type === "result" || s.type === "fail");
      if (ended) violations.push(`a ${step.type} step came after the run's result/fail step`);
      steps.push(step);
    }
  } catch (e) {
    return { steps, thrown: e, violations };
  }
  return { steps, violations };
}

/** Ends with exactly one result or fail step; spend is whole cents >= 0. */
export async function checkFinishes(subject: WorkerSubject): Promise<string[]> {
  const slot: SlotRecord = { calls: 0, running: 0, afterAbort: 0 };
  const { steps, thrown, violations } = await pullToEnd(subject, subject.finishing, slot);
  if (slot.running > 0) violations.push(`${slot.running} withSlot() callback(s) were still running when the run ended (each holds a slot)`);
  if (thrown !== undefined) violations.push(`the run threw (${thrown instanceof Error ? thrown.name : typeof thrown}) instead of ending with a result or fail step`);
  const last = steps.at(-1);
  if (thrown === undefined && !violations.some((v) => v.includes("did not end")) && (!last || (last.type !== "result" && last.type !== "fail"))) {
    violations.push(`the run ended without a result or fail step (last step: ${last?.type ?? "none"})`);
  }
  if (last?.type === "fail" && !(last.error instanceof NovaError)) violations.push("a fail step's error is not a NovaError");
  return violations;
}

/**
 * Aborted with a call in flight: that call settles within the bound, then at
 * most one final spend step, then the iterable ends. Throwing counts as ending.
 * Spend is whole cents >= 0 after the abort too, and no withSlot() call comes
 * after the abort.
 */
export async function checkAbort(subject: WorkerSubject): Promise<string[]> {
  const bound = subject.abortBoundMs ?? 2000;
  const abort = new AbortController();
  const slot: SlotRecord = { calls: 0, running: 0, afterAbort: 0 };
  const it = subject.worker.run(contextFor(subject, subject.long, abort.signal, slot))[Symbol.asyncIterator]();
  const violations: string[] = [];
  const slotAfterAbort = (): void => {
    if (slot.afterAbort > 0) violations.push(`the worker called withSlot() ${slot.afterAbort} time(s) after its abort; check ctx.signal before working`);
  };
  const inFlight = it.next();
  inFlight.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  abort.abort();
  subject.advance?.(); // a call already sent may still come back
  const pulls: Array<Promise<IteratorResult<WorkStep>>> = [inFlight];
  for (let i = 0; i < 3; i++) {
    let r: IteratorResult<WorkStep> | typeof TIMED_OUT;
    try {
      r = await within(pulls[i]!, bound);
    } catch {
      return slotAfterAbort(), violations; // ended by throwing
    }
    if (r === TIMED_OUT) {
      violations.push(`${i === 0 ? "the call in flight" : "the worker"} did not end within ${bound} ms of the abort`);
      void Promise.resolve(it.return?.()).catch(() => {});
      return slotAfterAbort(), violations;
    }
    if (r.done) return slotAfterAbort(), violations;
    const bad = spendViolation(r.value, "after the abort");
    if (bad) violations.push(bad);
    if (i === 1 && r.value.type !== "spend") violations.push(`after the abort, the step after the one in flight was a ${r.value.type} step; only a final spend step may come`);
    if (i === 2) {
      violations.push(`the worker kept going after its abort (a ${r.value.type} step after its final spend step)`);
      void Promise.resolve(it.return?.()).catch(() => {});
      return slotAfterAbort(), violations;
    }
    subject.advance?.();
    pulls.push(it.next());
  }
  return slotAfterAbort(), violations;
}

/** A seat worker signals its seat's usage limit with NovaRateLimitedError carrying retryAfterMs. */
export async function checkUsageLimit(subject: WorkerSubject): Promise<string[]> {
  if (!subject.worker.requires?.seat) return [];
  if (!subject.usageLimit) return ["the worker needs a seat but the subject gives no usageLimit scenario to check how it reports a usage limit"];
  const { steps, thrown, violations } = await pullToEnd(subject, subject.usageLimit);
  const last = steps.at(-1);
  const error = thrown ?? (last?.type === "fail" ? last.error : undefined);
  if (error === undefined) return [...violations, `the usage-limit run did not fail (last step: ${last?.type ?? "none"})`];
  if (!(error instanceof NovaError) || error.code !== "rate-limited") return [...violations, `a usage limit was reported as ${error instanceof NovaError ? error.code : "a non-Nova error"}, not rate-limited`];
  const retry = error.details["retryAfterMs"];
  if (typeof retry !== "number" || !Number.isInteger(retry) || retry < 0) violations.push("the rate-limited error carries no retryAfterMs (a whole number of ms >= 0)");
  return violations;
}

/** Through the real runtime and validating bus: no step text and no goal in any event; no event refused. */
export async function checkNoOwnerTextInEvents(subject: WorkerSubject): Promise<string[]> {
  const h = harness();
  const texts = new Set<string>();
  const goal = `contract goal ${Math.random().toString(36).slice(2)}`;
  texts.add(goal);
  const inner = subject.worker;
  const recording: AgentWorker = {
    id: inner.id,
    ...(inner.requires ? { requires: inner.requires } : {}),
    health: () => inner.health(),
    async *run(ctx) {
      for await (const step of inner.run(ctx)) {
        if (step.type === "progress") texts.add(step.note);
        if (step.type === "checkpoint" && step.note) texts.add(step.note);
        if (step.type === "park") texts.add(step.question);
        if (step.type === "result") texts.add(step.summary);
        if (step.type === "fail") texts.add(step.error.message);
        yield step;
      }
    },
  };
  const rt = await h.open({
    workers: [recording],
    seats: [{ id: "seat-a", provider: inner.requires?.seat?.providers?.[0] ?? "anthropic", machine: "hub" }],
    workspaces: new FakeWorkspaces(),
  });
  const violations: string[] = [];
  try {
    const spawned = await rt.spawn({
      kind: "worker", worker: inner.id, goal, ...(subject.finishing.input !== undefined ? { input: subject.finishing.input } : {}),
      spawnedBy: SESSION, authority: { approvalTier: 1, namespaces: ["personal"] }, budget: { limitCents: 100_000 },
    });
    if (!spawned.ok) return [`the runtime refused to spawn the worker: ${spawned.error.code}`];
    await waitFor("the run to end or park", async () => {
      subject.advance?.();
      const v = await rt.get(spawned.value.id);
      return v.ok && ["succeeded", "failed", "cancelled", "parked"].includes(v.value.run.status);
    }, subject.finishBoundMs ?? 10_000, 5);
    await settle();
    for (const r of h.bus.rejected) violations.push(`the bus refused a ${r.type} event`);
    const wire = JSON.stringify(h.events);
    for (const t of texts) if (t.length >= 4 && wire.includes(t)) violations.push(`an event carries owner text: ${JSON.stringify(t.slice(0, 40))}`);
  } finally {
    await rt.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
  return violations;
}

export function agentWorkerContract(name: string, make: () => WorkerSubject | Promise<WorkerSubject>): void {
  describe(`agent worker contract: ${name}`, () => {
    it("ends a run with exactly one result or fail step, spend in whole cents >= 0", async () => {
      expect(await checkFinishes(await make())).toEqual([]);
    });

    it("stops promptly on abort: the call in flight, at most one final spend step, then the end", async () => {
      expect(await checkAbort(await make())).toEqual([]);
    });

    it("signals a seat's usage limit with rate-limited carrying retryAfterMs (seat workers)", async () => {
      expect(await checkUsageLimit(await make())).toEqual([]);
    });

    it("needs no owner text in events: none reaches one through the real runtime and bus", async () => {
      expect(await checkNoOwnerTextInEvents(await make())).toEqual([]);
    });

    it("reports health", async () => {
      const h = await (await make()).worker.health();
      expect(["healthy", "degraded", "unhealthy"]).toContain(h.status);
      expect(Number.isNaN(Date.parse(h.checkedAt))).toBe(false);
    });
  });
}
