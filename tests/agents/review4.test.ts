// Fourth PR #6 review: a run never has two calls of worker.run() at work at
// once (also after the drain timeout), a worker's raw exception text never
// reaches the run record, a slotless coordinator's spend counts toward its
// caps when it is reported, and a queued run's seat/machine change only when
// its start is written.

import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorker, WorkStep, WorkerRequirements } from "@nova/contracts/ports/agent-worker.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, fakeSeatWorker, FakeWorkspaces, harness, Pacer, paidCalls, settle, spawnReq, worker, type Harness } from "./support.ts";

let h: Harness | undefined;
const opened: AgentRuntime[] = [];
async function open(hh: Harness, extra: Parameters<Harness["open"]>[0] = {}): Promise<AgentRuntime> {
  const rt = await hh.open(extra);
  opened.push(rt);
  return rt;
}
afterEach(async () => {
  if (h) chmodSync(join(h.dir, "runs"), 0o700);
  for (const rt of opened.splice(0)) await rt.close();
  if (h) expect(h.bus.rejected).toEqual([]);
  if (h) rmSync(h.dir, { recursive: true, force: true });
  h = undefined;
});

const must = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw r.error;
  return r.value;
};
const view = async (rt: AgentRuntime, id: string) => must(await rt.get(id));
const asRoot = process.getuid?.() === 0;
const realWait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wraps a worker and counts, per run, the calls of run() whose body has not ended. */
function tracked(inner: AgentWorker) {
  const live = new Map<string, number>();
  let max = 0;
  const w: AgentWorker = {
    ...inner,
    run: (ctx) => (async function* (): AsyncGenerator<WorkStep> {
      const id = ctx.run.id;
      live.set(id, (live.get(id) ?? 0) + 1);
      max = Math.max(max, live.get(id)!);
      try {
        yield* inner.run(ctx);
      } finally {
        live.set(id, live.get(id)! - 1);
      }
    })(),
  };
  return { worker: w, get max() { return max; }, live: (id: string) => live.get(id) ?? 0 };
}

/**
 * A worker that ignores its abort signal: every step is a paid call (10
 * cents) that only the test finishes, and it starts the next call whatever
 * the signal says. It ends only when the runtime calls return().
 */
function stubborn(id: string, requires?: WorkerRequirements) {
  const pending: Array<() => void> = [];
  const w = worker(id, async function* () {
    for (;;) {
      await new Promise<void>((r) => pending.push(r));
      yield { type: "spend", spentCents: 10 };
    }
  }, requires);
  return { worker: w, get inFlight() { return pending.length; }, finishCall: () => pending.shift()?.() !== undefined };
}

describe("one run, one call of worker.run() at a time (blocking finding)", () => {
  it("pause then resume at once on a 4-slot machine: the new call waits for the old one (the reviewer's repro)", async () => {
    h = harness();
    const pc = paidCalls("paid", { workspace: true });
    const t = tracked(pc.worker);
    const rt = await open(h, { workers: [t.worker], workspaces: new FakeWorkspaces(), abortDrainMs: 5000 });
    const run = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    expect(pc.inFlight).toBe(1);
    must(await rt.pause(run.id));
    must(await rt.resume(run.id));
    await settle();
    expect(pc.inFlight).toBe(1);
    expect(t.live(run.id)).toBe(1);
    const waiting = await view(rt, run.id);
    expect(waiting.run.status).toBe("queued");
    expect(waiting.doing).toMatch(/previous call/);

    pc.finishCall(); // the old call's paid request ends: 30 cents, then it stops
    await settle();
    expect(t.live(run.id)).toBe(1); // the new call
    expect((await view(rt, run.id)).run.status).toBe("running");
    pc.finishCall();
    await settle();
    expect(t.max).toBe(1);
    expect((await view(rt, run.id)).spentCents).toBe(60);
  });

  it("a preemption lease ended at once: the new call waits for the old one", async () => {
    h = harness();
    const pc = paidCalls("paid");
    const t = tracked(pc.worker);
    const rt = await open(h, { workers: [t.worker], abortDrainMs: 5000 });
    const run = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    must(rt.beginInteractive({ machine: "hub" })).end();
    await settle();
    expect(pc.inFlight).toBe(1);
    expect((await view(rt, run.id)).run.status).toBe("queued");
    pc.finishCall();
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("running");
    pc.finishCall();
    await settle();
    expect(t.max).toBe(1);
    expect((await view(rt, run.id)).spentCents).toBe(60);
  });

  it.skipIf(asRoot)("a step that could not be recorded: the re-queued run waits for its abandoned call", async () => {
    h = harness();
    const s = stubborn("stubborn");
    const t = tracked(s.worker);
    const rt = await open(h, { workers: [t.worker], abortDrainMs: 30 });
    const run = must(await rt.spawn(spawnReq("stubborn", { budget: { limitCents: 1000 } })));
    await settle();
    chmodSync(join(h.dir, "runs"), 0o500);
    s.finishCall(); // its record cannot be written: the call is abandoned, the run re-queued
    await settle();
    chmodSync(join(h.dir, "runs"), 0o700);
    await realWait(80); // past the drain time: the abandoned call is still at work
    rt.tick();
    await settle();
    expect(t.live(run.id)).toBe(1);
    expect((await view(rt, run.id)).run.status).toBe("queued");
    s.finishCall(); // the abandoned call's last request ends; return() ends it
    await settle();
    rt.tick();
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("running");
    expect(t.max).toBe(1);
    expect((await view(rt, run.id)).spentCents).toBe(20);
  });

  it("past the drain timeout the slot is given back, but the run itself still waits for its old call", async () => {
    h = harness();
    const pc = paidCalls("paid");
    const t = tracked(pc.worker);
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [t.worker, c.worker], machines: [{ id: "hub", maxConcurrent: 1 }], abortDrainMs: 30 });
    const run = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    must(await rt.pause(run.id));
    await realWait(80);
    must(await rt.resume(run.id));
    rt.tick();
    await settle();
    expect(t.live(run.id)).toBe(1);
    expect((await view(rt, run.id)).run.status).toBe("queued");
    // The machine slot is free again (documented): another run may use it.
    const other = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    await settle();
    expect((await view(rt, other.id)).run.status).toBe("running");
    pacer.release(5);
    await settle();
    expect((await view(rt, other.id)).run.status).toBe("succeeded");
    pc.finishCall(); // the old call ends
    await settle();
    rt.tick();
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("running");
    pc.finishCall();
    await settle();
    expect(t.max).toBe(1);
    expect((await view(rt, run.id)).spentCents).toBe(60);
  });
});

describe("a worker's exception text never reaches the run record", () => {
  it("a thrown Error keeps its class only, never its message", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "progress", note: "starting" };
      throw new Error("ENOENT: no such file /home/someone/secret/plan.md");
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("upstream-error");
    expect(JSON.stringify(v)).not.toMatch(/home|secret|ENOENT/);
    expect(v.error?.details).toEqual({ cause: { service: "agent-worker", summary: "Error" } });
  });

  it("a thrown non-Error is recorded by its type only", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "progress", note: "starting" };
      throw "a string with /home/someone/secret";
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = await view(rt, run.id);
    expect(JSON.stringify(v)).not.toMatch(/home|secret/);
    expect(v.error?.details).toEqual({ cause: { service: "agent-worker", summary: "string" } });
  });
});

describe("a slotless coordinator's spend counts toward its caps when reported", () => {
  const coordinator = (cents: number) =>
    worker("coord", async function* (ctx) {
      const kid = must(await ctx.spawnSubagent({ worker: "count", goal: "kid", input: { total: 5 }, budget: { limitCents: 10 } }));
      void ctx.awaitSubagent(kid.id); // gives its slot up, does not wait
      yield { type: "spend", spentCents: cents };
      yield { type: "result", summary: "done" };
    });

  it("the run's envelope: it fails with budget-exceeded while its subagent still holds the only slot", async () => {
    h = harness();
    const rt = await open(h, { workers: [coordinator(95), counter("count", new Pacer()).worker], machines: [{ id: "hub", maxConcurrent: 1 }] });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await settle();
    const v = await view(rt, run.id);
    expect(v.spentCents).toBe(95);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
  });

  it("the day's cap: it pauses for the day while slotless", async () => {
    h = harness();
    const rt = await open(h, { workers: [coordinator(60), counter("count", new Pacer()).worker], machines: [{ id: "hub", maxConcurrent: 1 }], pacing: { dailyBackgroundCents: 50 } });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 1000 } })));
    await settle();
    const v = await view(rt, run.id);
    expect(v.spentCents).toBe(60);
    expect(v.run.status).toBe("paused");
    expect(v.run.pauseReason).toBe("paced");
  });
});

describe.skipIf(asRoot)("a queued run's seat and machine change only with its start write", () => {
  it("a start whose write fails leaves the run without the seat it was about to take", async () => {
    h = harness();
    const rt = await open(h, {
      workers: [fakeSeatWorker()],
      seats: [{ id: "claude-a", provider: "anthropic", machine: "hub" }],
    });
    const lease = must(rt.beginInteractive({ machine: "hub" }));
    const run = must(await rt.spawn(spawnReq("fake-seat")));
    await settle();
    expect((await view(rt, run.id)).run.seat).toBeUndefined();
    chmodSync(join(h.dir, "runs"), 0o500);
    lease.end(); // the pump picks claude-a, and the start write fails
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("queued");
    expect(v.run.seat).toBeUndefined();
    chmodSync(join(h.dir, "runs"), 0o700);
    rt.tick();
    for (let i = 0; i < 50 && (await view(rt, run.id)).run.status !== "succeeded"; i++) await realWait(5);
    const done = await view(rt, run.id);
    expect(done.run.status).toBe("succeeded");
    expect(done.run.seat).toBe("claude-a");
  });
});
