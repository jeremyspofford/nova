// Limits are enforced, not advisory (PR #6 review, findings 1, 2 and 6):
// - spend a superseded worker call reports after its run was paused,
//   preempted, paced, migrated or stopped is still charged to the run and
//   the day, and a limit it crosses stops or pauses the run;
// - the step whose own spend crosses a limit is kept (result delivered,
//   checkpoint saved) and the limit applies from the next step;
// - a coordinator never does model work without its slot.

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { NovaRateLimitedError } from "@nova/contracts/errors/errors";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, harness, Pacer, paidCalls, settle, spawnReq, worker, type Harness } from "./support.ts";

let h: Harness | undefined;
const opened: AgentRuntime[] = [];
async function open(hh: Harness, extra: Parameters<Harness["open"]>[0] = {}): Promise<AgentRuntime> {
  const rt = await hh.open(extra);
  opened.push(rt);
  return rt;
}
afterEach(async () => {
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("spend from a superseded worker call is always charged", () => {
  it("preempted: the call in flight is charged, and the budget it crosses stops the run (the reviewer's repro, gated)", async () => {
    h = harness();
    const p = paidCalls("llm");
    const rt = await open(h, { workers: [p.worker] });
    const run = must(await rt.spawn(spawnReq("llm", { budget: { limitCents: 100 } })));
    for (let i = 0; i < 6; i++) {
      await settle();
      const lease = must(rt.beginInteractive({ machine: "hub" })); // the owner types in chat on this machine
      p.finishCall(); // the paid call that was in flight returns anyway
      await settle();
      lease.end();
    }
    await settle();
    const v = await view(rt, run.id);
    expect(p.state.finished).toBe(4); // 30, 60, 90, 120: the fourth crossed 100 and the run stopped
    expect(v.spentCents).toBe(120); // every paid call recorded
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
  });

  it("preempted: the reviewer's real-time repro (a worker that ignores abort entirely)", async () => {
    h = harness();
    let yields = 0;
    const w = worker("llm", async function* () {
      for (;;) {
        await sleep(40); // a paid model call in flight
        yields++;
        yield { type: "spend", spentCents: 30 };
      }
    });
    const rt = await open(h, { workers: [w], abortDrainMs: 200 });
    const run = must(await rt.spawn(spawnReq("llm", { budget: { limitCents: 100 } })));
    for (let i = 0; i < 6; i++) {
      await sleep(20);
      const lease = must(rt.beginInteractive({ machine: "hub" }));
      await sleep(5);
      lease.end();
    }
    await sleep(300); // every superseded call has drained
    await settle();
    const v = await view(rt, run.id);
    expect(yields).toBeGreaterThan(3);
    expect(v.spentCents).toBe(30 * yields); // nothing spent goes unrecorded
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
    expect(h.log.some((l) => l.includes("late spend"))).toBe(true);
  });

  it("paused by the owner: the call in flight is charged; the run stays paused", async () => {
    h = harness();
    const p = paidCalls("llm");
    const rt = await open(h, { workers: [p.worker] });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    must(await rt.pause(run.id));
    p.finishCall();
    await settle();
    const v = await view(rt, run.id);
    expect(v.spentCents).toBe(30);
    expect(v.run.status).toBe("paused");
    expect(v.run.pauseReason).toBe("owner");
    expect(p.state.started).toBe(1); // no new call was started after the abort
  });

  it("paused by the owner past its budget: late spend that crosses the envelope fails the paused run", async () => {
    h = harness();
    const p = paidCalls("llm");
    const rt = await open(h, { workers: [p.worker] });
    const run = must(await rt.spawn(spawnReq("llm", { budget: { limitCents: 20 } })));
    await settle();
    must(await rt.pause(run.id));
    p.finishCall();
    await settle();
    const v = await view(rt, run.id);
    expect(v.spentCents).toBe(30);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
  });

  it("stopped: the call in flight is charged to the cancelled run", async () => {
    h = harness();
    const p = paidCalls("llm");
    const rt = await open(h, { workers: [p.worker] });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    must(await rt.stop(run.id));
    p.finishCall();
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("cancelled");
    expect(v.spentCents).toBe(30);
  });

  it("stopped subagent: its late spend rolls up to the coordinator too", async () => {
    h = harness();
    const p = paidCalls("llm");
    let childId = "";
    const coord = worker("coord", async function* (ctx) {
      const child = must(await ctx.spawnSubagent({ key: "child", worker: "llm", goal: "child", budget: { limitCents: 50 } }));
      childId = child.id;
      const out = must(await ctx.awaitSubagent(child.id));
      yield { type: "result", summary: out.status };
    });
    const rt = await open(h, { workers: [p.worker, coord] });
    const parent = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await settle();
    must(await rt.stop(childId));
    await settle();
    expect((await view(rt, parent.id)).run.status).toBe("succeeded");
    p.finishCall(); // the child's call returns after it was stopped
    await settle();
    expect((await view(rt, childId)).spentCents).toBe(30);
    expect((await view(rt, parent.id)).spentCents).toBe(30);
  });

  it("paced: a call in flight when the day's cap is reached is charged to the run and the day", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 50 } });
    const p = paidCalls("llm");
    const rt = await open(h, { workers: [p.worker] });
    const a = must(await rt.spawn(spawnReq("llm")));
    const b = must(await rt.spawn(spawnReq("llm")));
    await settle();
    p.finishCall(); // a: 30
    await settle();
    p.finishCall(); // b: 30 -> 60 >= 50, both pause; a's second call is in flight
    await settle();
    expect((await view(rt, a.id)).run.pauseReason).toBe("paced");
    p.finishCall(); // a's call in flight returns
    await settle();
    const va = await view(rt, a.id);
    expect(va.spentCents).toBe(60);
    expect(va.run.status).toBe("paused");
    expect(va.run.pauseReason).toBe("paced");
    // The day counts it: 90 spent, so the next day starts at zero but today stays used up.
    const c = must(await rt.spawn(spawnReq("llm")));
    expect(c.status).toBe("queued");
  });

  it("migrated: the spend on the usage-limit step and before it stays charged across the seat move", async () => {
    h = harness();
    const llm = worker("llm", async function* (ctx) {
      if (ctx.seat?.id === "claude-a") {
        yield { type: "spend", spentCents: 5 };
        yield { type: "fail", error: new NovaRateLimitedError("usage limit", 60_000), spentCents: 3 };
        return;
      }
      yield { type: "result", summary: "done", spentCents: 2 };
    }, { seat: {} });
    const rt = await open(h, {
      workers: [llm],
      seats: [{ id: "claude-a", provider: "anthropic", machine: "hub" }, { id: "claude-b", provider: "anthropic", machine: "hub" }],
    });
    const run = must(await rt.spawn(spawnReq("llm", { seat: "claude-a" })));
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("succeeded");
    expect(v.run.seat).toBe("claude-b");
    expect(v.spentCents).toBe(10);
  });
});

describe("the step that crosses a limit is kept; the limit applies to the next step", () => {
  it("a result whose spend reaches the daily cap succeeds with its summary, is charged once and never repeats (the reviewer's repro)", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 10 } });
    let calls = 0;
    const one = worker("one", async function* () {
      calls++;
      yield { type: "result", summary: "expensive answer", spentCents: 10 };
    });
    const rt = await open(h, { workers: [one] });
    const run = must(await rt.spawn(spawnReq("one", { budget: { limitCents: 100 } })));
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("succeeded");
    expect(v.run.summary).toBe("expensive answer");
    expect(v.spentCents).toBe(10);
    h.clock.advance(24 * 3600_000);
    await settle();
    expect(calls).toBe(1);
    expect((await view(rt, run.id)).spentCents).toBe(10);
  });

  it("a checkpoint whose spend reaches the daily cap is saved before the run pauses, and the next day resumes from it", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 8 } });
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [c.worker] });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 3, centsPerStep: 5 } })));
    pacer.release(2); // 5, then 10: the second step crosses 8
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("paused");
    expect(v.run.pauseReason).toBe("paced");
    expect(v.run.checkpointRef).toBe(`checkpoints/${run.id}.2.json`);
    h.clock.advance(24 * 3600_000);
    pacer.release(1);
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("succeeded");
    expect(c.starts.map((s) => s.from)).toEqual([0, 2]);
    expect((await view(rt, run.id)).spentCents).toBe(15);
  });

  it("a checkpoint that crosses the run's envelope is saved, then the run stops with budget-exceeded", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 5, centsPerStep: 6 }, budget: { limitCents: 10 } })));
    pacer.release(5);
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
    expect(v.run.checkpointRef).toBe(`checkpoints/${run.id}.2.json`);
    expect(v.spentCents).toBe(12);
  });
});

describe("a coordinator never works without its slot", () => {
  it("racing two awaitSubagent calls: the step after the first outcome waits until no wait is pending and the coordinator has a slot back", async () => {
    h = harness();
    const pacer = new Pacer();
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ key: "a", worker: "count", goal: "a", input: { total: 1 }, budget: { limitCents: 10 } }));
      const b = must(await ctx.spawnSubagent({ key: "b", worker: "count", goal: "b", input: { total: 3 }, budget: { limitCents: 10 } }));
      const first = await Promise.race([ctx.awaitSubagent(a.id), ctx.awaitSubagent(b.id)]);
      yield { type: "progress", note: `first back: ${must(first).runId === a.id ? "a" : "b"}` };
      await pacer.next(ctx.signal);
      const second = must(await ctx.awaitSubagent(b.id));
      yield { type: "result", summary: `both back, b ${second.status}` };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coord], machines: [{ id: "hub", maxConcurrent: 2 }] });
    const parent = must(await rt.spawn(spawnReq("coord")));
    await settle();
    // The coordinator waits without a slot; a and b hold both.
    const other = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    expect(other.status).toBe("queued");
    pacer.release(1); // a finishes (first in line for a token)
    await settle();
    // a's outcome is handed over while b's wait is pending, without a slot
    // (review 5), so the other run takes a's slot; the coordinator's step
    // waits until b is back and a slot is free (review 8: the Activity line
    // says it waits on b first).
    expect((await view(rt, parent.id)).doing).toBe("waiting for 1 subagent(s) before its next step");
    expect((await view(rt, parent.id)).run.progress).toBeUndefined();
    expect((await view(rt, other.id)).run.status).toBe("running");
    pacer.release(20);
    await settle(60);
    expect((await view(rt, parent.id)).run.summary).toBe("both back, b succeeded");
    expect((await view(rt, other.id)).run.status).toBe("succeeded");
  });
});
