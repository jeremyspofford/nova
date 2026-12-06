// Contract suite for contracts/ports/agent-runtime.port.ts. Every background
// agent runtime (today core/agents AgentRuntime) runs these identical cases
// through a harness factory:
//
//   agentRuntimeContract("core/agents", async (config) => {
//     const rt = await AgentRuntime.open({ ...config mapped to its options });
//     return { runtime: rt, tick: () => rt.tick(), close: () => rt.close() };
//   });
//
// The factory is called again over the same dataDir to model a hub restart.
// Time is the config's fake clock; the suite moves it and calls tick().
//
// The guarantees checked, from the port:
// - limits: never more working runs than a machine's slots, also when
//   coordinators race awaitSubagent over finished and pending subagents;
// - budget: the step that crosses a run's envelope is kept, then the run
//   fails with budget-exceeded; a subagent gets no more than its coordinator
//   has left;
// - the daily cap: spend an abandoned worker call reports after its run was
//   paused is charged, and a day it uses up holds new runs back;
// - park / answer; stop (with subagents); pause / resume conflicts;
// - nesting is capped and authority is inherited, never widened;
// - handoffs at least once: to a later subscriber, again after a handler
//   threw (on the live subscription), and after a restart;
// - checkpoint / resume over the same files, spend neither lost nor doubled;
// - interactive work preempts and refuses unknown machines;
// - retention deletes finished runs past the window;
// - one run, one call: a run paused and resumed, or preempted, at once, or
//   resumed after its abandoned call's drain time, starts no new call of
//   worker.run() until the old one has ended;
// - no run is left running without a worker: after every pump, also while
//   the data directory is read-only and after it is writable again, every
//   run the runtime says is running has a call of worker.run() at work
//   (doing a step or waiting on a subagent); port methods answer a failed
//   write with a Result, health is not healthy while writes fail, and the
//   runs finish with exact spend once the disk is back;
// - no deadlock on a coordinator's own slot: a coordinator that waits on
//   several subagents at once (Promise.all) holds no slot while any wait is
//   pending, so its subagents finish on a one-slot machine, on one shared
//   seat, and after a restart in the middle of the fan-out;
// - Promise.race, then work: a coordinator that works after one outcome of
//   several does it inside ctx.withSlot(), and a one-slot seat shared with
//   its subagents never has two calls in flight;
// - Promise.race, work, then wait again: whatever the coordinator awaits
//   after its withSlot() work (the original pending promise, Promise.all
//   over all of them), it holds no slot its subagents need: on a one-slot
//   machine, on one shared seat, and across a restart in the middle;
// - spend earned with the run's own slot before a wait started (no
//   withSlot() needed then) and reported after the run gave the slot up
//   (after a Promise.race, or with a wait not awaited yet) is charged and
//   never fails a correct worker (the ninth review);
// - workspaces are released (at least once): after a run has finished
//   (succeeded, failed, stopped, budget-stopped) and its last call of
//   worker.run() has ended, never before; a release that fails degrades health and is retried, also
//   across a restart; retention deletes a run only after its release.
//
// Each guarantee is also exported as a check returning its violations, so
// tests/contract/agent-runtime/broken.test.ts can prove a broken runtime fails.

import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentHandoffPayload } from "@nova/contracts/events/base-events";
import type { AgentRuntimePort, RunView } from "@nova/contracts/ports/agent-runtime.port";
import type { AgentWorker, WorkerRequirements } from "@nova/contracts/ports/agent-worker.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import { validateEvent } from "@nova/shared/event-validator";
import { CheckedBus, counter, FakeClock, FakeWorkspaces, Pacer, paidCalls, SESSION, settle, spawnReq, worker } from "../../agents/support.ts";

export interface RuntimeConfig {
  dataDir: string;
  bus: EventBusPort;
  clock: FakeClock;
  workers: AgentWorker[];
  machines: Array<{ id: string; maxConcurrent: number }>;
  /** The day's background budget in cents. */
  dailyBackgroundCents: number;
  /** How long finished runs are kept. */
  retainFinishedMs: number;
  /** Seats, for workers that need one. */
  seats?: Array<{ id: string; provider: string; machine: string; maxConcurrent?: number }>;
  /** Isolation for workers that need a workspace. */
  workspaces?: WorkspaceProviderPort;
}

export interface RuntimeSubject {
  runtime: AgentRuntimePort;
  /** Runs the implementation's scheduling and housekeeping now. */
  tick(): void;
  /** Stops it the way a hub shutdown does; its files stay. */
  close(): Promise<void>;
}

export type MakeRuntime = (config: RuntimeConfig) => Promise<RuntimeSubject>;

const DAY = 24 * 3600_000;
const TERMINAL = ["succeeded", "failed", "cancelled"];

/** One scenario's files, clock and bus; every runtime it opened is closed by dispose(). */
class Env {
  readonly dir = mkdtempSync(join(tmpdir(), "nova-runtime-contract-"));
  readonly clock = new FakeClock();
  readonly bus = new CheckedBus({ validate: validateEvent, onHandlerError: () => {} });
  readonly #open: RuntimeSubject[] = [];
  readonly make: MakeRuntime;
  constructor(make: MakeRuntime) {
    this.make = make;
  }
  async open(workers: AgentWorker[], extra: Partial<RuntimeConfig> = {}): Promise<RuntimeSubject> {
    const s = await this.make({
      dataDir: this.dir, bus: this.bus, clock: this.clock, workers,
      machines: [{ id: "hub", maxConcurrent: 4 }], dailyBackgroundCents: 100_000, retainFinishedMs: 30 * DAY, ...extra,
    });
    this.#open.push(s);
    return s;
  }
  async close(s: RuntimeSubject): Promise<void> {
    await s.close();
    this.#open.splice(this.#open.indexOf(s), 1);
  }
  /** Moves the fake clock in steps, letting promise chains settle in between. */
  async pass(ms: number, step = 1000): Promise<void> {
    for (let t = 0; t < ms; t += step) {
      this.clock.advance(Math.min(step, ms - t));
      for (const s of this.#open) s.tick();
      await settle(5);
    }
  }
  async dispose(violations: string[]): Promise<string[]> {
    for (const s of this.#open.splice(0)) await s.close();
    rmSync(this.dir, { recursive: true, force: true });
    if (this.bus.rejected.length > 0) violations.push(`the bus refused ${this.bus.rejected.length} event(s): ${this.bus.rejected.map((r) => r.type).join(", ")}`);
    return violations;
  }
}

async function view(rt: AgentRuntimePort, id: string): Promise<RunView | undefined> {
  const r = await rt.get(id);
  return r.ok ? r.value : undefined;
}

async function untilDone(rt: AgentRuntimePort, ids: string[], release?: () => void): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    release?.();
    await settle(5);
    const views = await Promise.all(ids.map((id) => view(rt, id)));
    if (views.every((v) => v && TERMINAL.includes(v.run.status))) return true;
  }
  return false;
}

/** A deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ checks

/**
 * Never more working runs than slots, while coordinators race waits over
 * finished and pending subagents. A coordinator counts as working from the
 * step it yields after a wait (applied only once it holds a slot again)
 * until its next wait.
 */
export async function checkSlots(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  for (const seed of [11, 12, 13, 14]) {
    const env = new Env(make);
    const rand = rng(seed);
    const slots = 2;
    const working = new Set<string>();
    let max = 0;
    const enter = (id: string) => {
      working.add(id);
      max = Math.max(max, working.size);
    };
    const pacer = new Pacer();
    const kid = worker("kid", async function* (ctx) {
      const steps = (ctx.input as { steps: number }).steps;
      enter(ctx.run.id);
      try {
        for (let i = 0; i < steps; i++) await pacer.next(ctx.signal);
      } finally {
        working.delete(ctx.run.id);
      }
      yield { type: "result", summary: "kid" };
    });
    const coord = worker("coord", async function* (ctx) {
      enter(ctx.run.id);
      const kids: string[] = [];
      try {
        for (let i = 0; i < 3; i++) {
          const r = await ctx.spawnSubagent({ key: `kid-${i}`, worker: "kid", goal: "k", input: { steps: Math.floor(rand() * 3) }, budget: { limitCents: 1 } });
          if (!r.ok) throw r.error;
          kids.push(r.value.id);
        }
        for (let round = 0; round < 4; round++) {
          const pick = kids.filter(() => rand() < 0.7);
          if (pick.length === 0) pick.push(kids[0]!);
          // A finished subagent first, then a pending one: the order that let a coordinator work slotless.
          pick.sort(() => rand() - 0.5);
          working.delete(ctx.run.id);
          await Promise.race(pick.map((k) => ctx.awaitSubagent(k)));
          // The other waits may still be pending, so it may hold no slot: the
          // step it yields is applied once it has one, and it works after that.
          yield { type: "progress", note: `round ${round}` };
          enter(ctx.run.id);
          await pacer.next(ctx.signal);
        }
        working.delete(ctx.run.id);
        for (const k of kids) await ctx.awaitSubagent(k);
        yield { type: "progress", note: "all in" };
        enter(ctx.run.id);
      } finally {
        working.delete(ctx.run.id);
      }
      yield { type: "result", summary: "coord" };
    });
    const s = await env.open([kid, coord], { machines: [{ id: "hub", maxConcurrent: slots }] });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 100 } }));
      if (r.ok) ids.push(r.value.id);
    }
    for (let i = 0; i < 200 && max <= slots; i++) {
      pacer.release(1);
      await settle(5);
    }
    if (max > slots) violations.push(`seed ${seed}: ${max} runs worked at once on a machine with ${slots} slots`);
    else if (!(await untilDone(s.runtime, ids, () => pacer.release(5)))) violations.push(`seed ${seed}: the coordinators did not finish`);
    await env.dispose(violations);
  }
  return violations;
}

/** The step that crosses the envelope is kept, then budget-exceeded; a subagent gets no more than what is left. */
export async function checkBudget(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const pacer = new Pacer();
  let tooMuch: string | undefined;
  const coord = worker("coord", async function* (ctx) {
    const r = await ctx.spawnSubagent({ key: "big", worker: "count", goal: "too big", budget: { limitCents: 51 } });
    tooMuch = r.ok ? "ok" : r.error.code;
    yield { type: "result", summary: "tried" };
  });
  const s = await env.open([counter("count", pacer).worker, coord]);
  const run = await s.runtime.spawn(spawnReq("count", { input: { total: 5, centsPerStep: 6 }, budget: { limitCents: 10 } }));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  pacer.release(5);
  await settle(30);
  const v = await view(s.runtime, run.value.id);
  if (v?.run.status !== "failed" || v.error?.code !== "budget-exceeded") violations.push(`a run past its envelope ended ${v?.run.status} (${v?.error?.code ?? "no error"}), not failed with budget-exceeded`);
  if (v?.spentCents !== 12) violations.push(`the run that crossed its 10-cent envelope on its second 6-cent step shows ${v?.spentCents} spent, not 12`);
  const c = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 50 } }));
  if (c.ok) await untilDone(s.runtime, [c.value.id]);
  if (tooMuch !== "budget-exceeded") violations.push(`a subagent asking for more than its coordinator has got ${tooMuch ?? "nothing"}, not budget-exceeded`);
  return env.dispose(violations);
}

/** Late spend from an abandoned call is charged; the day it uses up holds new runs back. */
export async function checkDailyCapLateSpend(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const paid = paidCalls("llm");
  const s = await env.open([paid.worker, counter("count", new Pacer()).worker], { dailyBackgroundCents: 50 });
  const a = await s.runtime.spawn(spawnReq("llm", { input: { centsPerCall: 30 }, budget: { limitCents: 1000 } }));
  if (!a.ok) return env.dispose([`spawn failed: ${a.error.code}`]);
  await settle();
  paid.finishCall(); // first call: 30 cents, reported on time
  await settle();
  if (paid.inFlight !== 1) violations.push("the paid worker did not start its second call");
  await s.runtime.pause(a.value.id); // abandoned with the second call in flight
  paid.finishCall(); // ...which still cost 30 cents
  await settle(30);
  const va = await view(s.runtime, a.value.id);
  if (va?.spentCents !== 60) violations.push(`a run whose abandoned call cost 30 cents after its pause shows ${va?.spentCents} spent, not 60`);
  const b = await s.runtime.spawn(spawnReq("count"));
  await settle();
  if (b.ok) {
    const vb = await view(s.runtime, b.value.id);
    if (vb?.run.status !== "queued") violations.push(`with the day's 50 cents used up (60 spent), a new run is ${vb?.run.status}, not queued`);
  } else if (b.error.code !== "budget-exceeded") {
    violations.push(`with the day's budget used up, spawn failed with ${b.error.code}`);
  }
  return env.dispose(violations);
}

/** A parked run waits for the owner; the answer resumes it; answering a run that is not parked conflicts. */
export async function checkParkAnswer(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  let answers = -1;
  const asker = worker("asker", async function* (ctx) {
    if (ctx.answers.length === 0) {
      yield { type: "checkpoint", state: { asked: true } };
      yield { type: "park", question: "Which folder?" };
      return;
    }
    answers = ctx.answers.length;
    yield { type: "result", summary: `using ${ctx.answers[0]!.answer}` };
  });
  const s = await env.open([asker]);
  const got: AgentHandoffPayload[] = [];
  s.runtime.onHandoff(SESSION, ["personal"], (p) => {
    got.push(p);
  });
  const run = await s.runtime.spawn(spawnReq("asker"));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  await settle(20);
  const v = await view(s.runtime, run.value.id);
  if (v?.run.status !== "parked") violations.push(`a worker that parked left its run ${v?.run.status}`);
  if (!got.some((g) => g.runId === run.value.id && g.kind === "parked")) violations.push("the spawner got no parked handoff");
  const ans = await s.runtime.answer(run.value.id, "photos");
  if (!ans.ok) violations.push(`answering a parked run failed (${ans.error.code})`);
  await untilDone(s.runtime, [run.value.id]);
  const done = await view(s.runtime, run.value.id);
  if (done?.run.status !== "succeeded" || answers !== 1) violations.push(`after the answer the run ended ${done?.run.status} having seen ${answers} answer(s)`);
  const again = await s.runtime.answer(run.value.id, "again");
  if (again.ok || again.error.code !== "conflict") violations.push("answering a run that is not parked did not conflict");
  return env.dispose(violations);
}

/** stop cancels a run and its live subagents, and is fine on a finished run; pause and resume conflict where they must. */
export async function checkStop(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const pacer = new Pacer();
  let childId: string | undefined;
  const coord = worker("coord", async function* (ctx) {
    const c = await ctx.spawnSubagent({ key: "c", worker: "count", goal: "child", input: { total: 100 }, budget: { limitCents: 200 } });
    if (!c.ok) throw c.error;
    childId = c.value.id;
    await ctx.awaitSubagent(c.value.id);
    yield { type: "result", summary: "done" };
  });
  const s = await env.open([counter("count", pacer).worker, coord]);
  const run = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 500 } }));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  pacer.release(1);
  await settle(20);
  if (!childId) return env.dispose(["the coordinator did not spawn its subagent"]);
  const stopped = await s.runtime.stop(run.value.id);
  if (!stopped.ok || stopped.value.status !== "cancelled") violations.push("stop did not cancel the run");
  await settle();
  const child = await view(s.runtime, childId);
  if (child?.run.status !== "cancelled") violations.push(`stopping a coordinator left its subagent ${child?.run.status}`);
  const twice = await s.runtime.stop(run.value.id);
  if (!twice.ok || twice.value.status !== "cancelled") violations.push("stop on a finished run was not ok and unchanged");
  const p = await s.runtime.pause(run.value.id);
  if (p.ok || p.error.code !== "conflict") violations.push("pausing a finished run did not conflict");
  const r = await s.runtime.resume(run.value.id);
  if (r.ok || r.error.code !== "conflict") violations.push("resuming a run not paused by the owner did not conflict");
  const missing = await s.runtime.stop("run-does-not-exist");
  if (missing.ok || missing.error.code !== "not-found") violations.push("stop on an unknown run was not not-found");
  return env.dispose(violations);
}

/** Only a non-subagent spawns, only subagents; a child never gets a wider tier or namespace than its spawner. */
export async function checkAuthority(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const seen: Record<string, string> = {};
  let childRun: { approvalTier: number; namespace: string } | undefined;
  const grandchild = worker("nester", async function* (ctx) {
    const r = await ctx.spawnSubagent({ worker: "count", goal: "grandchild", budget: { limitCents: 1 } });
    seen["nested"] = r.ok ? "ok" : r.error.code;
    yield { type: "result", summary: "done" };
  });
  const coord = worker("coord", async function* (ctx) {
    const wide = await ctx.spawnSubagent({ worker: "count", goal: "wide", approvalTier: 3, budget: { limitCents: 1 } });
    seen["tier"] = wide.ok ? "ok" : wide.error.code;
    const outside = await ctx.spawnSubagent({ worker: "count", goal: "outside", namespace: "client", budget: { limitCents: 1 } });
    seen["namespace"] = outside.ok ? "ok" : outside.error.code;
    const child = await ctx.spawnSubagent({ key: "n", worker: "nester", goal: "child", budget: { limitCents: 10 } });
    if (!child.ok) throw child.error;
    childRun = { approvalTier: child.value.approvalTier, namespace: child.value.namespace };
    await ctx.awaitSubagent(child.value.id);
    yield { type: "result", summary: "done" };
  });
  const s = await env.open([counter("count", new Pacer()).worker, grandchild, coord]);
  const run = await s.runtime.spawn(spawnReq("coord", { authority: { approvalTier: 2, namespaces: ["personal"] }, budget: { limitCents: 100 } }));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  await untilDone(s.runtime, [run.value.id]);
  if (seen["tier"] !== "permission-denied") violations.push(`a subagent at a wider tier got ${seen["tier"]}, not permission-denied`);
  if (seen["namespace"] !== "permission-denied") violations.push(`a subagent outside its coordinator's namespace got ${seen["namespace"]}, not permission-denied`);
  if (seen["nested"] !== "permission-denied") violations.push(`a subagent spawning got ${seen["nested"]}, not permission-denied`);
  if (childRun?.approvalTier !== 2 || childRun.namespace !== "personal") violations.push(`a subagent did not inherit its coordinator's tier and namespace (${JSON.stringify(childRun)})`);
  const fromRun = await s.runtime.spawn({ ...spawnReq("count"), spawnedBy: { kind: "run", ref: run.value.id } });
  if (fromRun.ok || fromRun.error.code !== "permission-denied") violations.push("a run spawning a non-subagent was not permission-denied");
  const wider = await s.runtime.spawn(spawnReq("count", { approvalTier: 3 }));
  if (wider.ok || wider.error.code !== "permission-denied") violations.push("a spawn at a tier above the spawner's was not permission-denied");
  return env.dispose(violations);
}

/** At least once: to a later subscriber, again on the live subscription after its handler threw, and after a restart. */
export async function checkHandoffs(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const workers = () => [counter("count", new Pacer()).worker];
  const s1 = await env.open(workers());
  const a = await s1.runtime.spawn(spawnReq("count"));
  if (!a.ok) return env.dispose([`spawn failed: ${a.error.code}`]);
  await s1.runtime.stop(a.value.id); // finished with nobody subscribed
  await settle();
  const late: AgentHandoffPayload[] = [];
  const sub = s1.runtime.onHandoff(SESSION, ["personal"], (p) => {
    late.push(p);
  });
  await settle();
  if (!late.some((p) => p.runId === a.value.id && p.kind === "finished")) violations.push("a handoff issued before anyone subscribed never reached the later subscriber");
  if (sub.ok) sub.value.unsubscribe();

  // A handler that throws once gets the handoff again on the same subscription.
  let calls = 0;
  const flaky = s1.runtime.onHandoff(SESSION, ["personal"], () => {
    calls++;
    if (calls === 1) throw new Error("not now");
  });
  const b = await s1.runtime.spawn(spawnReq("count"));
  if (!b.ok) return env.dispose([`spawn failed: ${b.error.code}`]);
  await s1.runtime.stop(b.value.id);
  await settle();
  await env.pass(10 * 60_000, 15_000);
  if (calls < 2) violations.push("a handoff whose handler threw was not delivered again on the live subscription (within 10 minutes)");
  if (flaky.ok) flaky.value.unsubscribe();

  // Not taken before a restart: handed over after it.
  const c = await s1.runtime.spawn(spawnReq("count"));
  if (!c.ok) return env.dispose([`spawn failed: ${c.error.code}`]);
  await s1.runtime.stop(c.value.id);
  await settle();
  await env.close(s1);
  const s2 = await env.open(workers());
  const after: AgentHandoffPayload[] = [];
  s2.runtime.onHandoff(SESSION, ["personal"], (p) => {
    after.push(p);
  });
  await settle();
  if (!after.some((p) => p.runId === c.value.id)) violations.push("a handoff not taken before a restart was not handed over after it");
  if (after.some((p) => p.runId === a.value.id)) violations.push("a handoff already taken was handed over again after a restart");
  return env.dispose(violations);
}

/** A runtime opened over the same files resumes from the last checkpoint; spend is neither lost nor doubled. */
export async function checkResume(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const pacer = new Pacer();
  const c1 = counter("count", pacer);
  const s1 = await env.open([c1.worker]);
  const run = await s1.runtime.spawn(spawnReq("count", { input: { total: 5, centsPerStep: 2 } }));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  pacer.release(2);
  await settle(20);
  await env.close(s1);
  const pacer2 = new Pacer();
  const c2 = counter("count", pacer2);
  const s2 = await env.open([c2.worker]);
  await untilDone(s2.runtime, [run.value.id], () => pacer2.release(1));
  const v = await view(s2.runtime, run.value.id);
  if (c2.starts[0]?.from !== 2) violations.push(`after a restart the worker started from ${c2.starts[0]?.from ?? "nowhere"}, not its checkpoint 2`);
  if (v?.run.status !== "succeeded" || v.spentCents !== 10) violations.push(`the resumed run ended ${v?.run.status} with ${v?.spentCents} spent, not succeeded with 10`);
  return env.dispose(violations);
}

/** Live work preempts background runs on its machine and gives them back; unknown machines are refused. */
export async function checkInteractive(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const pacer = new Pacer();
  const s = await env.open([counter("count", pacer).worker]);
  const run = await s.runtime.spawn(spawnReq("count", { input: { total: 3 } }));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  await settle();
  const lease = s.runtime.beginInteractive({ machine: "hub" });
  if (!lease.ok) return env.dispose([`beginInteractive failed (${lease.error.code})`]);
  const v = await view(s.runtime, run.value.id);
  if (v?.run.status !== "paused" || v.run.pauseReason !== "preempted") violations.push(`live work left a background run on its machine ${v?.run.status}`);
  lease.value.end();
  await untilDone(s.runtime, [run.value.id], () => pacer.release(1));
  if ((await view(s.runtime, run.value.id))?.run.status !== "succeeded") violations.push("a preempted run did not finish after the live work ended");
  const bad = s.runtime.beginInteractive({ machine: "nowhere" });
  if (bad.ok || bad.error.code !== "invalid-input") violations.push("live work on an unknown machine was not refused with invalid-input");
  return env.dispose(violations);
}

/** Finished runs older than the retention window are deleted. */
export async function checkRetention(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const s = await env.open([counter("count", new Pacer()).worker], { retainFinishedMs: 2 * DAY });
  const run = await s.runtime.spawn(spawnReq("count"));
  if (!run.ok) return env.dispose([`spawn failed: ${run.error.code}`]);
  await s.runtime.stop(run.value.id);
  await env.pass(DAY, 3600_000);
  if (!(await view(s.runtime, run.value.id))) violations.push("a finished run was deleted inside its retention window");
  await env.pass(2 * DAY, 3600_000);
  const gone = await s.runtime.get(run.value.id);
  if (gone.ok || gone.error.code !== "not-found") violations.push("a finished run past its retention window is still there");
  const listed = await s.runtime.list();
  if (listed.ok && listed.value.some((x) => x.run.id === run.value.id)) violations.push("list() still shows a run past its retention window");
  return env.dispose(violations);
}

/** Every directory under (and including) dir. */
function directories(dir: string): string[] {
  return [dir, ...readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(e.parentPath, e.name))];
}

/**
 * No run is running without a worker call at work or a subagent wait, after
 * any pump: while the data directory cannot be written, and after it can be
 * again. A call of worker.run() counts as at work from its first pull until
 * its iterable ends (a coordinator inside awaitSubagent is still in its call).
 */
export async function checkNoStrandedRuns(make: MakeRuntime): Promise<string[]> {
  // Root ignores directory permissions: the disk cannot be made to fail this way.
  if (process.getuid?.() === 0) return [];
  const violations = new Set<string>();
  const env = new Env(make);
  const calls = new Map<string, number>();
  const enter = (id: string) => calls.set(id, (calls.get(id) ?? 0) + 1);
  const leave = (id: string) => calls.set(id, (calls.get(id) ?? 1) - 1);
  const pacer = new Pacer();
  /** Cents each run's worker reported (each pulled step's spend), redone steps included. */
  const reported = new Map<string, number>();
  const count = worker("count", async function* (ctx) {
    enter(ctx.run.id);
    try {
      const total = (ctx.input as { total: number }).total;
      let done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
      while (done < total) {
        await pacer.next(ctx.signal);
        done++;
        reported.set(ctx.run.id, (reported.get(ctx.run.id) ?? 0) + 1);
        yield { type: "checkpoint", state: { done }, spentCents: 1 };
      }
      yield { type: "result", summary: "counted" };
    } finally {
      leave(ctx.run.id);
    }
  });
  const coord = worker("coord", async function* (ctx) {
    enter(ctx.run.id);
    try {
      const kid = await ctx.spawnSubagent({ key: "kid", worker: "count", goal: "kid", input: { total: 2 }, budget: { limitCents: 10 } });
      if (!kid.ok) throw kid.error;
      const out = await ctx.awaitSubagent(kid.value.id);
      if (!out.ok) throw out.error;
      yield { type: "result", summary: "coordinated", spentCents: 1 };
    } finally {
      leave(ctx.run.id);
    }
  });
  const dirs = () => directories(env.dir);
  const setWritable = (yes: boolean) => {
    for (const d of dirs()) chmodSync(d, yes ? 0o700 : 0o500);
  };
  const s = await env.open([count, coord]);
  const inspect = async (when: string) => {
    await settle(5);
    const all = await s.runtime.list();
    if (!all.ok) {
      violations.add(`list() failed ${when} (${all.error.code})`);
      return;
    }
    for (const v of all.value) {
      if (v.run.status === "running" && !((calls.get(v.run.id) ?? 0) > 0)) violations.add(`${when}: a run (${v.run.goal}) is running with no worker call at work and no subagent wait`);
    }
  };
  const pump = async (when: string, rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      env.clock.advance(15_000);
      s.tick();
      await inspect(when);
    }
  };
  const done: string[] = [];
  try {
    const a = await s.runtime.spawn(spawnReq("count", { goal: "a", input: { total: 3 } }));
    const b = await s.runtime.spawn(spawnReq("count", { goal: "b", input: { total: 3 } }));
    const c = await s.runtime.spawn(spawnReq("coord", { goal: "c" }));
    if (!a.ok || !b.ok || !c.ok) return env.dispose(["spawn failed"]);
    done.push(a.value.id, b.value.id, c.value.id);
    pacer.release(1);
    await inspect("before the disk failed");

    setWritable(false);
    pacer.release(3); // steps whose records cannot be written
    await inspect("with the disk read-only, after steps");
    for (const [what, call] of [["stop", () => s.runtime.stop(b.value.id)], ["pause", () => s.runtime.pause(a.value.id)]] as const) {
      try {
        const r = await call();
        if (r.ok && r.value.status === "running") violations.add(`${what}() with the disk read-only answered ok but left the run running`);
      } catch {
        violations.add(`${what}() threw with the disk read-only instead of returning a Result`);
      }
    }
    await pump("with the disk read-only, after a pump", 4);
    if ((await s.runtime.health()).status === "healthy") violations.add("health() said healthy while the runtime could not write");

    setWritable(true);
    await pump("after the disk came back", 4);
    // Whatever the owner pause did, let the run go on.
    const va = await view(s.runtime, a.value.id);
    if (va?.run.status === "paused") await s.runtime.resume(a.value.id);
    if (!(await untilDone(s.runtime, done, () => pacer.release(5)))) violations.add("the runs did not finish after the disk came back");
    await inspect("after the runs finished");
    for (const id of [a.value.id, b.value.id]) {
      const v = await view(s.runtime, id);
      if (v?.run.status !== "succeeded" && v?.run.status !== "cancelled") violations.add(`run ${v?.run.goal} ended ${v?.run.status}, not succeeded or cancelled`);
      // Every cent reported is charged once: a step redone after a failed write was paid for twice.
      if (v?.spentCents !== reported.get(id)) violations.add(`run ${v?.run.goal} shows ${v?.spentCents} spent; its worker reported ${reported.get(id)}`);
    }
    await pump("at the end", 1);
    if ((await s.runtime.health()).status !== "healthy") violations.add("health() did not come back to healthy once the disk could be written and every run was recovered");
  } finally {
    setWritable(true);
  }
  return env.dispose([...violations]);
}

/**
 * One run, one call of worker.run() at a time: a run paused and resumed at
 * once, preempted by live work that ends at once, or resumed long after its
 * abandoned call's drain time, starts no new call until the old one has
 * ended. The worker's paid calls ignore the abort (a request already sent),
 * so the old call ends only when the test finishes its call. Every cent of
 * both calls is charged.
 */
export async function checkOneCallPerRun(make: MakeRuntime): Promise<string[]> {
  const violations = new Set<string>();
  const scenarios: Array<[string, (rt: AgentRuntimePort, id: string) => Promise<void>]> = [
    ["paused and resumed at once", async (rt, id) => {
      await rt.pause(id);
      await rt.resume(id);
    }],
    ["preempted by live work that ended at once", async (rt) => {
      const lease = rt.beginInteractive({ machine: "hub" });
      if (lease.ok) lease.value.end();
    }],
    ["resumed after its abandoned call's drain time", async (rt, id) => {
      await rt.pause(id);
      await new Promise((r) => setTimeout(r, 250)); // real time: past any drain bound the suite configures
      await rt.resume(id);
    }],
  ];
  for (const [label, act] of scenarios) {
    const env = new Env(make);
    const paid = paidCalls("paid");
    const live = new Map<string, number>();
    let max = 0;
    const counted: AgentWorker = {
      ...paid.worker,
      run: (ctx) => (async function* () {
        const id = ctx.run.id;
        live.set(id, (live.get(id) ?? 0) + 1);
        max = Math.max(max, live.get(id)!);
        try {
          yield* paid.worker.run(ctx);
        } finally {
          live.set(id, live.get(id)! - 1);
        }
      })(),
    };
    const s = await env.open([counted]);
    const a = await s.runtime.spawn(spawnReq("paid", { input: { centsPerCall: 30 }, budget: { limitCents: 1000 } }));
    if (!a.ok) {
      violations.add(`spawn failed: ${a.error.code}`);
      await env.dispose([]);
      continue;
    }
    await settle();
    await act(s.runtime, a.value.id);
    for (let i = 0; i < 5; i++) {
      s.tick();
      await settle(5);
    }
    if (max > 1) violations.add(`a run ${label} had ${max} calls of run() at work at once`);
    paid.finishCall(); // the old call's request ends; it stops
    for (let i = 0; i < 5; i++) {
      s.tick();
      await settle(5);
    }
    const v = await view(s.runtime, a.value.id);
    if (v?.run.status !== "running") violations.add(`a run ${label} is ${v?.run.status} once its old call ended, not running again`);
    paid.finishCall();
    await settle(10);
    if (max > 1) violations.add(`a run ${label} had ${max} calls of run() at work at once`);
    const after = await view(s.runtime, a.value.id);
    if (after?.spentCents !== 60) violations.add(`a run ${label} shows ${after?.spentCents} spent; its calls cost 60`);
    await s.runtime.stop(a.value.id);
    while (paid.finishCall()) await settle(5);
    await env.dispose([]);
  }
  return [...violations];
}

/**
 * A coordinator spawns two subagents and waits on both at once
 * (Promise.all). Its wait holds no slot, so the subagents get one: on a
 * one-slot machine, on one seat shared by the coordinator and its
 * subagents, and after a restart in the middle of the fan-out (one subagent
 * finished, one still to go).
 */
export async function checkFanOut(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const scenarios: Array<{ label: string; extra: Partial<RuntimeConfig>; requires?: WorkerRequirements; restart?: boolean }> = [
    { label: "on a one-slot machine", extra: { machines: [{ id: "hub", maxConcurrent: 1 }] } },
    { label: "on one shared seat", extra: { seats: [{ id: "seat-1", provider: "acme", machine: "hub", maxConcurrent: 1 }] }, requires: { seat: {} } },
    { label: "after a restart in the middle of the fan-out", extra: { machines: [{ id: "hub", maxConcurrent: 1 }] }, restart: true },
  ];
  for (const sc of scenarios) {
    const env = new Env(make);
    const workers = (pacer: Pacer): AgentWorker[] => [
      counter("sub", pacer, sc.requires).worker,
      worker("coord", async function* (ctx) {
        const a = await ctx.spawnSubagent({ key: "a", worker: "sub", goal: "a", input: { total: 1 }, budget: { limitCents: 10 } });
        const b = await ctx.spawnSubagent({ key: "b", worker: "sub", goal: "b", input: { total: 2 }, budget: { limitCents: 10 } });
        if (!a.ok || !b.ok) throw new Error("spawn failed");
        const outs = await Promise.all([ctx.awaitSubagent(a.value.id), ctx.awaitSubagent(b.value.id)]);
        yield { type: "result", summary: `${outs.filter((o) => o.ok && o.value.status === "succeeded").length} succeeded` };
      }, sc.requires),
    ];
    let pacer = new Pacer();
    let s = await env.open(workers(pacer), sc.extra);
    const run = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 100 } }));
    if (!run.ok) {
      violations.push(`${sc.label}: spawn failed: ${run.error.code}`);
      await env.dispose([]);
      continue;
    }
    if (sc.restart) {
      // Until subagent a has finished; b (two steps) is still at work or queued.
      for (let i = 0; i < 50; i++) {
        const done = await s.runtime.list({ statuses: ["succeeded"] });
        if (done.ok && done.value.length > 0) break;
        pacer.release(1);
        await settle(5);
      }
      await env.close(s);
      pacer = new Pacer();
      s = await env.open(workers(pacer), sc.extra);
    }
    const p = pacer;
    if (!(await untilDone(s.runtime, [run.value.id], () => p.release(1)))) {
      const all = await s.runtime.list();
      const doing = all.ok ? all.value.map((v) => `${v.run.goal}: ${v.run.status} (${v.doing})`).join("; ") : "";
      violations.push(`${sc.label}: a coordinator waiting on two subagents with Promise.all did not finish (${doing})`);
    } else {
      const v = await view(s.runtime, run.value.id);
      if (v?.run.status !== "succeeded" || v.run.summary !== "2 succeeded") violations.push(`${sc.label}: the coordinator ended ${v?.run.status} (${v?.run.summary ?? "no summary"}), not succeeded with both subagents`);
    }
    await env.dispose(violations);
  }
  return violations;
}

/**
 * A coordinator that races its waits (Promise.race) and then works on a
 * seat: it does that work inside ctx.withSlot(), which runs it only once it
 * holds its slot again, so a one-slot seat shared by the coordinator and its
 * subagents never has two calls in flight; and the run finishes. The worker
 * makes its seat calls itself (the runtime cannot see them), which is why
 * the port has withSlot() at all.
 */
export async function checkRaceThenWork(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  let inFlight = 0;
  let max = 0;
  const gates: Array<() => void> = [];
  const seatCall = async () => {
    inFlight++;
    max = Math.max(max, inFlight);
    try {
      await new Promise<void>((r) => gates.push(r));
    } finally {
      inFlight--;
    }
  };
  const sub = worker("sub", async function* (ctx) {
    const calls = (ctx.input as { calls: number }).calls;
    for (let i = 0; i < calls; i++) await seatCall();
    yield { type: "result", summary: "sub", spentCents: 1 };
  }, { seat: {} });
  const coord = worker("coord", async function* (ctx) {
    const a = await ctx.spawnSubagent({ key: "a", worker: "sub", goal: "a", input: { calls: 1 }, budget: { limitCents: 10 } });
    const b = await ctx.spawnSubagent({ key: "b", worker: "sub", goal: "b", input: { calls: 3 }, budget: { limitCents: 10 } });
    if (!a.ok || !b.ok) throw new Error("spawn failed");
    const pa = ctx.awaitSubagent(a.value.id);
    const pb = ctx.awaitSubagent(b.value.id);
    await Promise.race([pa, pb]);
    await ctx.withSlot(seatCall); // works on the first outcome, b still at work
    yield { type: "progress", note: "first handled", spentCents: 1 };
    await pb;
    await pa;
    yield { type: "result", summary: "both" };
  }, { seat: {} });
  try {
    const s = await env.open([sub, coord], { seats: [{ id: "seat-1", provider: "acme", machine: "hub", maxConcurrent: 1 }] });
    const run = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 100 } }));
    if (!run.ok) throw new Error(`spawn failed: ${run.error.code}`);
    const done = await untilDone(s.runtime, [run.value.id], () => {
      gates.shift()?.();
    });
    if (max > 1) violations.push(`${max} seat calls were in flight at once on a seat with one slot, after a coordinator's Promise.race`);
    const v = await view(s.runtime, run.value.id);
    if (!done || v?.run.status !== "succeeded") violations.push(`the coordinator that raced its waits ended ${v?.run.status ?? "unknown"} (${v?.doing ?? ""}), not succeeded`);
  } catch (e) {
    violations.push(String(e));
  }
  return env.dispose(violations);
}

/**
 * A correct worker never fails for spend it earned holding its own slot
 * (the ninth review's A1 and A2): with no wait pending it may work without
 * withSlot(), and report that spend after it gave the slot up, in the step
 * after a Promise.race (A1) or right after an awaitSubagent it has not
 * awaited yet (A2). The run succeeds and the spend is charged once.
 */
export async function checkSpendBeforeWait(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const scenarios: Array<{ label: string; coord: AgentWorker; cents: number }> = [
    {
      label: "A1: plan, spawn, race, then a checkpoint with the planning spend",
      cents: 3,
      coord: worker("coord", async function* (ctx) {
        const cost = await Promise.resolve(3); // a model call with the slot, no wait pending
        const a = await ctx.spawnSubagent({ key: "a", worker: "sub", goal: "a", budget: { limitCents: 5 } });
        const b = await ctx.spawnSubagent({ key: "b", worker: "sub", goal: "b", budget: { limitCents: 5 } });
        if (!a.ok || !b.ok) throw new Error("spawn failed");
        const pa = ctx.awaitSubagent(a.value.id);
        const pb = ctx.awaitSubagent(b.value.id);
        await Promise.race([pa, pb]);
        yield { type: "checkpoint", state: { planned: true }, spentCents: cost };
        await Promise.all([pa, pb]);
        yield { type: "result", summary: "done" };
      }),
    },
    {
      label: "A2: spawn, awaitSubagent not awaited yet, then the planning spend",
      cents: 2,
      coord: worker("coord", async function* (ctx) {
        const a = await ctx.spawnSubagent({ key: "a", worker: "sub", goal: "a", budget: { limitCents: 5 } });
        if (!a.ok) throw new Error("spawn failed");
        const pa = ctx.awaitSubagent(a.value.id);
        yield { type: "spend", spentCents: 2 };
        await pa;
        yield { type: "result", summary: "done" };
      }),
    },
  ];
  for (const sc of scenarios) {
    const env = new Env(make);
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    try {
      const s = await env.open([sub, sc.coord], { machines: [{ id: "hub", maxConcurrent: 3 }] });
      const run = await s.runtime.spawn(spawnReq("coord"));
      if (!run.ok) throw new Error(`spawn failed: ${run.error.code}`);
      await settle();
      let n = 0;
      const done = await untilDone(s.runtime, [run.value.id], () => {
        // One subagent first (the race), a few pumps later the rest.
        n++;
        if (n === 1) pacer.release(1);
        if (n === 4) pacer.release(5);
        env.clock.advance(1000);
        s.tick();
      });
      const v = await view(s.runtime, run.value.id);
      if (!done || v?.run.status !== "succeeded") violations.push(`${sc.label}: a correct worker ended ${v?.run.status ?? "unknown"} (${v?.error?.code ?? v?.doing ?? ""}), not succeeded`);
      else if (v.spentCents !== sc.cents) violations.push(`${sc.label}: ${v.spentCents} charged, not ${sc.cents}`);
    } catch (e) {
      violations.push(`${sc.label}: ${String(e)}`);
    }
    await env.dispose(violations);
  }
  return violations;
}

/**
 * Promise.race, work inside withSlot(), then wait again (the eighth review's
 * deadlock): the coordinator awaits the ORIGINAL pending promise, or
 * Promise.all over all of its waits, after a free local step done with its
 * slot. The slot went back when the callback settled, so the subagent still
 * to go gets it and the run finishes: on a one-slot machine, on one seat
 * shared by the coordinator and its subagents, and after a restart in the
 * middle (its second subagent still at work; it is re-run and races
 * again).
 */
export async function checkRaceThenWait(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const scenarios: Array<{ label: string; extra: Partial<RuntimeConfig>; then: "original" | "all"; requires?: WorkerRequirements; restart?: boolean }> = [
    { label: "one-slot machine, then the original promise", extra: { machines: [{ id: "hub", maxConcurrent: 1 }] }, then: "original" },
    { label: "one-slot machine, then Promise.all", extra: { machines: [{ id: "hub", maxConcurrent: 1 }] }, then: "all" },
    { label: "one shared seat, then the original promise", extra: { seats: [{ id: "seat-1", provider: "acme", machine: "hub", maxConcurrent: 1 }] }, then: "original", requires: { seat: {} } },
    { label: "a restart in the middle, then the original promise", extra: { machines: [{ id: "hub", maxConcurrent: 1 }] }, then: "original", restart: true },
  ];
  for (const sc of scenarios) {
    const env = new Env(make);
    let handled = false;
    let restarted = false;
    let bStarted = false;
    // Subagents that finish at once: the coordinator's withSlot() call then
    // competes with the second subagent for the one slot, the order the
    // review's repro hit. In the restart scenario b does not finish before
    // the restart, so the restart always comes in the middle.
    const workers = (): AgentWorker[] => [
      worker("sub", async function* (ctx) {
        if (sc.restart && !restarted && ctx.run.goal === "b") {
          bStarted = true;
          await new Promise((r) => ctx.signal.addEventListener("abort", r, { once: true }));
          return;
        }
        yield { type: "result", summary: "sub", spentCents: 1 };
      }, sc.requires),
      worker("coord", async function* (ctx) {
        const a = await ctx.spawnSubagent({ key: "a", worker: "sub", goal: "a", budget: { limitCents: 10 } });
        const b = await ctx.spawnSubagent({ key: "b", worker: "sub", goal: "b", budget: { limitCents: 10 } });
        if (!a.ok || !b.ok) throw new Error("spawn failed");
        const pa = ctx.awaitSubagent(a.value.id);
        const pb = ctx.awaitSubagent(b.value.id);
        if (ctx.checkpoint === undefined) {
          await Promise.race([pa, pb]);
          await ctx.withSlot(async () => {
            await new Promise((r) => setTimeout(r, 1)); // a local step, nothing spent
            handled = true;
          });
          // Applied once b is in too (a slotless step waits for that).
          yield { type: "checkpoint", state: { first: "handled" } };
        }
        const outs = sc.then === "all" ? await Promise.all([pa, pb]) : [await pb, await pa];
        yield { type: "result", summary: `${outs.filter((o) => o.ok && o.value.status === "succeeded").length} succeeded` };
      }, sc.requires),
    ];
    let s = await env.open(workers(), sc.extra);
    const run = await s.runtime.spawn(spawnReq("coord", { budget: { limitCents: 100 } }));
    if (!run.ok) {
      violations.push(`${sc.label}: spawn failed: ${run.error.code}`);
      await env.dispose([]);
      continue;
    }
    if (sc.restart) {
      // Until the first outcome is in (b at work, or the coordinator's
      // withSlot() work done): the restart comes before its last wait ends.
      for (let i = 0; i < 50 && !handled && !bStarted; i++) await settle(5);
      await env.close(s);
      restarted = true;
      s = await env.open(workers(), sc.extra);
    }
    const subject = s;
    if (!(await untilDone(s.runtime, [run.value.id], () => subject.tick()))) {
      const all = await s.runtime.list();
      const doing = all.ok ? all.value.map((v) => `${v.run.goal}: ${v.run.status} (${v.doing})`).join("; ") : "";
      violations.push(`${sc.label}: a coordinator that raced, worked and waited again did not finish (${doing})`);
    } else {
      const v = await view(s.runtime, run.value.id);
      if (v?.run.status !== "succeeded" || v.run.summary !== "2 succeeded") violations.push(`${sc.label}: the coordinator ended ${v?.run.status} (${v?.run.summary ?? v?.error?.code ?? "no summary"}), not succeeded with both subagents`);
    }
    await env.dispose(violations);
  }
  return violations;
}

/**
 * A finished run's workspace is released after its last call of
 * worker.run() has really ended (at least once; with no crash in between,
 * one release() call is expected, and release() is idempotent anyway): for a run that succeeded, failed, was
 * stopped (its paid call still at work for a while) or was stopped at its
 * budget. A release that fails degrades health and is retried, also by the
 * next runtime opened over the same files; retention deletes a run only
 * after its workspace was released.
 */
export async function checkWorkspaceRelease(make: MakeRuntime): Promise<string[]> {
  const violations: string[] = [];
  const env = new Env(make);
  const ws = new FakeWorkspaces();
  const pacer = new Pacer();
  const paid = paidCalls("paid", { workspace: true });
  const failing = worker("failing", async function* () {
    yield { type: "fail", error: new Error("boom") as never };
  }, { workspace: true });
  const workers = () => [counter("count", pacer, { workspace: true }).worker, paid.worker, failing];
  let s = await env.open(workers(), { workspaces: ws, retainFinishedMs: 2 * DAY });
  const released = (id: string) => ws.released.filter((r) => r === `ws-${id}`).length;
  const spawn = async (w: string, extra: Record<string, unknown> = {}) => {
    const r = await s.runtime.spawn(spawnReq(w, extra));
    if (!r.ok) throw new Error(`spawn failed: ${r.error.code}`);
    await settle(5);
    return r.value.id;
  };
  try {
    const ok = await spawn("count", { input: { total: 1 } });
    const failed = await spawn("failing");
    const budget = await spawn("count", { input: { total: 5, centsPerStep: 6 }, budget: { limitCents: 10 } });
    await untilDone(s.runtime, [ok, failed, budget], () => pacer.release(1));
    for (const [label, id] of [["succeeded", ok], ["failed", failed], ["stopped at its budget", budget]] as const) {
      if (released(id) !== 1) violations.push(`a run that ${label} had its workspace released ${released(id)} time(s), not once`);
    }

    // Stopped with a paid call at work: released only when that call ends.
    const stopped = await spawn("paid", { budget: { limitCents: 1000 } });
    await s.runtime.stop(stopped);
    await new Promise((r) => setTimeout(r, 250)); // real time: past any drain bound the suite configures
    s.tick();
    await settle(5);
    if (released(stopped) !== 0) violations.push("a stopped run's workspace was released while its abandoned call was still at work");
    paid.finishCall();
    await settle(10);
    if (released(stopped) !== 1) violations.push(`a stopped run's workspace was released ${released(stopped)} time(s) once its call ended, not once`);

    // A release that fails: health degraded, retried, and done after a restart.
    ws.releaseDown = true;
    const late = await spawn("count", { input: { total: 1 } });
    await untilDone(s.runtime, [late], () => pacer.release(1));
    if ((await s.runtime.health()).status === "healthy") violations.push("health() said healthy while a workspace release was failing");
    const calls = ws.releaseCalls;
    await env.pass(60_000, 15_000);
    if (ws.releaseCalls <= calls) violations.push("a workspace release that failed was not retried");
    await env.close(s);
    ws.releaseDown = false;
    s = await env.open(workers(), { workspaces: ws, retainFinishedMs: 2 * DAY });
    await env.pass(60_000, 15_000);
    if (released(late) !== 1) violations.push(`a workspace release a restart cut short was done ${released(late)} time(s) after it, not once`);
    if ((await s.runtime.health()).status !== "healthy") violations.push("health() did not come back once the workspace release went through");

    // Retention: a run whose release keeps failing is not deleted.
    ws.releaseDown = true;
    const held = await spawn("count", { input: { total: 1 } });
    await untilDone(s.runtime, [held], () => pacer.release(1));
    await env.pass(3 * DAY, 3600_000);
    if (!(await view(s.runtime, held))) violations.push("retention deleted a run whose workspace was never released");
    ws.releaseDown = false;
    await env.pass(2 * 3600_000, 3600_000);
    if (released(held) !== 1) violations.push("a run past its retention window was not released before it was deleted");
    if (await view(s.runtime, held)) violations.push("a run past its retention window was not deleted once its workspace was released");
  } catch (e) {
    violations.push(String(e));
  }
  return env.dispose(violations);
}

export function agentRuntimeContract(name: string, make: MakeRuntime): void {
  describe(`agent runtime contract: ${name}`, () => {
    it("never more working runs than slots, also when coordinators race their waits", async () => expect(await checkSlots(make)).toEqual([]));
    it("budget envelopes: the crossing step is kept, then budget-exceeded; subagents get what is left", async () => expect(await checkBudget(make)).toEqual([]));
    it("the daily cap counts spend reported after a pause", async () => expect(await checkDailyCapLateSpend(make)).toEqual([]));
    it("park and answer", async () => expect(await checkParkAnswer(make)).toEqual([]));
    it("stop, with subagents; pause and resume conflicts", async () => expect(await checkStop(make)).toEqual([]));
    it("nesting is capped and authority is inherited", async () => expect(await checkAuthority(make)).toEqual([]));
    it("handoffs at least once", async () => expect(await checkHandoffs(make)).toEqual([]));
    it("checkpoint and resume over the same files", async () => expect(await checkResume(make)).toEqual([]));
    it("interactive work preempts", async () => expect(await checkInteractive(make)).toEqual([]));
    it("retention", async () => expect(await checkRetention(make)).toEqual([]));
    it("no run is left running without a worker, also when writes fail", async () => expect(await checkNoStrandedRuns(make)).toEqual([]));
    it("one run never has two calls of run() at work", async () => expect(await checkOneCallPerRun(make)).toEqual([]));
    it("a coordinator waiting on several subagents at once never deadlocks on its own slot", async () => expect(await checkFanOut(make)).toEqual([]));
    it("a coordinator that races its waits works only once it has its slot back (withSlot)", async () => expect(await checkRaceThenWork(make)).toEqual([]));
    it("a coordinator that races, works and waits again never deadlocks on its own slot", async () => expect(await checkRaceThenWait(make)).toEqual([]));
    it("a correct worker never fails for spend earned with its own slot, reported after it gave the slot up", async () => expect(await checkSpendBeforeWait(make)).toEqual([]));
    it("a finished run's workspace is released once its last call has ended", async () => expect(await checkWorkspaceRelease(make)).toEqual([]));
  });
}
