// Ninth PR #6 review. The reviewer's repros (A1, A2, B), ported, and a test
// per finding:
// - Finding 1 (blocking): spend for work a coordinator did holding its own
//   slot, before any wait started, is earned also when it is reported after
//   the run gave the slot up (A1: plan, spawn, race, then a checkpoint with
//   the spend; A2: spawn, awaitSubagent not awaited, then the spend). The
//   run counts any slot held since its previous step.
// - Finding 2 (blocking): coordinator-stall is reported only for what the
//   runtime can see: awaitSubagent called inside a withSlot() callback on a
//   subagent still at work, which waits for a slot the coordinator holds.
//   A long withSlot() call after a race (B) is plain work: health stays
//   healthy and the Activity line says it works while a subagent waits.
// - Finding 4: a run's withSlot() callbacks run one at a time (one slot, one
//   unit of concurrency); a nested call runs at once on the same slot.
// - Finding 5: a subagent's blocked-by list names every seat it waits on,
//   so its own coordinator holding one of them is seen as a stall also when
//   another seat it could use is busy with an unrelated run.
// (Finding 3, resetting the earned-spend flag at every new call, has no
// observable effect under finding 1's rule: every call starts holding its
// slot. It is covered by the code, not by a test.)

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { RunOutcome } from "@nova/contracts/ports/agent-runtime.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import type { Result } from "@nova/contracts/errors/result";
import { harness, Pacer, settle, spawnReq, worker, type Harness } from "./support.ts";

let h: Harness | undefined;
const opened: AgentRuntime[] = [];
afterEach(async () => {
  for (const rt of opened.splice(0)) await rt.close();
  if (h) expect(h.bus.rejected).toEqual([]);
  if (h) rmSync(h.dir, { recursive: true, force: true });
  h = undefined;
});
async function open(hh: Harness, extra: Parameters<Harness["open"]>[0] = {}): Promise<AgentRuntime> {
  const rt = await hh.open(extra);
  opened.push(rt);
  return rt;
}
const must = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw r.error;
  return r.value;
};

/** Moves real and fake time so the pump runs, as the reviewer's probe did. */
async function drive(rt: AgentRuntime, rounds = 20, stepMs = 1000): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 2));
    await settle(10);
    h!.clock.advance(stepMs);
    rt.tick();
  }
}

describe("finding 1: spend earned holding the run's own slot, reported after it gave the slot up", () => {
  it("A1: plan, spawn, race, then a checkpoint carrying the planning spend: succeeds, charged", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const cost = await Promise.resolve(3); // a model call with the slot, no wait pending (withSlot not required)
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([pa, pb]);
      yield { type: "checkpoint", state: { planned: true }, spentCents: cost };
      await Promise.all([pa, pb]);
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    pacer.release(1);
    await drive(rt, 5);
    pacer.release(5);
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3);
  });

  it("A2: spawn, awaitSubagent (not awaited), then the planning spend: succeeds, charged", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const pa = ctx.awaitSubagent(a.id);
      yield { type: "spend", spentCents: 2 }; // the planning call, made before the wait started
      await pa;
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    pacer.release(5);
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(2);
  });

  it("a resumed call (pause, then resume) that plans, waits and reports the spend: succeeds", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const pacer = new Pacer();
    const gate = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      if (ctx.checkpoint === undefined) {
        yield { type: "checkpoint", state: { at: 1 } };
        await gate.next(ctx.signal); // paused here
      }
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const pa = ctx.awaitSubagent(a.id);
      yield { type: "spend", spentCents: 2 };
      await pa;
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt, 3);
    must(await rt.pause(run.id));
    await drive(rt, 3);
    must(await rt.resume(run.id));
    await drive(rt, 3);
    pacer.release(5);
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(2);
  });
});

describe("finding 2: coordinator-stall only for an awaitSubagent called inside withSlot", () => {
  it("B: a long withSlot() call after a race, a subagent queued: healthy, not 'stalled', then succeeds", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const long = new Pacer();
    const sub = worker("sub", async function* () {
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([pa, pb]);
      await ctx.withSlot(() => long.next(ctx.signal)); // a long model call, nothing awaited inside
      await Promise.all([pa, pb]);
      yield { type: "result", summary: "done", spentCents: 1 };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    for (let i = 0; i < 15; i++) {
      await settle(10);
      h.clock.advance(60_000);
      rt.tick();
    }
    const health = await rt.health();
    expect(health.status).toBe("healthy");
    const v = must(await rt.get(run.id));
    expect(v.doing).not.toMatch(/stall/);
    expect(v.doing).toBe("working; 1 subagent(s) wait for a slot");
    expect(h.log.filter((l) => l.includes("stall"))).toEqual([]);
    long.release(1);
    await drive(rt, 10);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect((await rt.health()).status).toBe("healthy");
  });

  it("awaitSubagent called inside withSlot on a subagent that waits for that slot: degraded after the bound, then clears", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }], stallAfterMs: 60_000 });
    let unstick!: () => void;
    const unstuck = new Promise<void>((r) => (unstick = r));
    const sub = worker("sub", async function* () {
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      // A worker bug: waiting on a subagent inside withSlot keeps the slot it needs.
      await ctx.withSlot(() => Promise.race([ctx.awaitSubagent(a.id), unstuck]));
      await ctx.awaitSubagent(a.id);
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    h.clock.advance(30_000);
    rt.tick();
    await settle();
    expect((await rt.health()).status).toBe("healthy");
    h.clock.advance(31_000);
    rt.tick();
    await settle();
    const health = await rt.health();
    expect(health.status).toBe("degraded");
    expect(health.message).toMatch(/coordinator-stall/);
    expect(must(await rt.get(run.id)).doing).toMatch(/^stalled: holding its slot while 1 of its subagent\(s\) wait for it/);
    expect(h.log.some((l) => l.includes("coordinator-stall"))).toBe(true);
    unstick();
    await drive(rt, 5);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect((await rt.health()).status).toBe("healthy");
  });

  it("awaitSubagent called inside withSlot on a subagent that is running elsewhere is no stall", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 2 }], stallAfterMs: 60_000 });
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      await ctx.withSlot(() => ctx.awaitSubagent(a.id));
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt, 5, 60_000);
    expect((await rt.health()).status).toBe("healthy");
    pacer.release(1);
    await drive(rt, 5);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
  });
});

describe("finding 4: a run's withSlot() callbacks run one at a time", () => {
  function tracked() {
    const gates: Array<() => void> = [];
    const t = {
      inFlight: 0,
      max: 0,
      async call(): Promise<void> {
        t.inFlight++;
        t.max = Math.max(t.max, t.inFlight);
        try {
          await new Promise<void>((r) => gates.push(r));
        } finally {
          t.inFlight--;
        }
      },
      finishOne: () => gates.shift()?.(),
    };
    return t;
  }

  it("two concurrent callbacks on a one-slot seat never make two calls at once, with or without waits pending", async () => {
    h = harness({ seats: [{ id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 }] });
    const seat = tracked();
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      await Promise.all([ctx.withSlot(seat.call), ctx.withSlot(seat.call)]); // no wait pending
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([pa, pb]);
      await Promise.all([ctx.withSlot(seat.call), ctx.withSlot(seat.call)]); // a wait pending
      await Promise.all([pa, pb]);
      yield { type: "result", summary: "done", spentCents: 4 };
    }, { seat: {} });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    for (let i = 0; i < 40; i++) {
      await settle(10);
      seat.finishOne();
      if (i === 10) pacer.release(1);
      if (i === 20) pacer.release(1);
      rt.tick();
    }
    const v = must(await rt.get(run.id));
    expect(seat.max).toBe(1);
    expect(v.run.status).toBe("succeeded");
  });

  it("a nested withSlot() runs at once on the same slot (no deadlock)", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const coord = worker("coord", async function* (ctx) {
      const n = await ctx.withSlot(() => ctx.withSlot(async () => 5));
      yield { type: "result", summary: `got ${n}` };
    });
    const rt = await open(h, { workers: [coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt, 5);
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.run.status === "succeeded" && v.run.summary).toBe("got 5");
  });

  it("a callback waiting its turn when the run is paused is refused (conflict) without running", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const gate = new Pacer();
    let secondRan = false;
    let refused: unknown;
    const coord = worker("coord", async function* (ctx) {
      const first = ctx.withSlot(() => gate.next(ctx.signal)).catch(() => {});
      const second = ctx.withSlot(async () => {
        secondRan = true;
      }).catch((e: unknown) => {
        refused = e;
      });
      await Promise.all([first, second]);
      yield { type: "spend", spentCents: 0 };
    });
    const rt = await open(h, { workers: [coord], abortDrainMs: 10 });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt, 3);
    must(await rt.pause(run.id));
    await drive(rt, 3);
    expect(secondRan).toBe(false);
    expect((refused as { code?: string } | undefined)?.code).toBe("conflict");
  });
});

describe("finding 5: the stall check sees every seat a subagent waits on", () => {
  it("its coordinator holds one seat, an unrelated run the other: still a stall", async () => {
    h = harness({
      machines: [{ id: "hub", maxConcurrent: 8 }],
      seats: [
        { id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 },
        { id: "s2", provider: "p", machine: "hub", maxConcurrent: 1 },
      ],
      stallAfterMs: 60_000,
    });
    const hogGate = new Pacer();
    let unstick!: () => void;
    const unstuck = new Promise<void>((r) => (unstick = r));
    const hog = worker("hog", async function* (ctx) {
      await hogGate.next(ctx.signal);
      yield { type: "result", summary: "hog" };
    }, { seat: {} });
    const sub = worker("sub", async function* () {
      yield { type: "result", summary: "ok" };
    }, { seat: {} });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      let out: Result<RunOutcome> | void = undefined;
      out = await ctx.withSlot(() => Promise.race([ctx.awaitSubagent(a.id), unstuck]));
      void out;
      await ctx.awaitSubagent(a.id);
      yield { type: "result", summary: "done" };
    }, { seat: {} });
    const rt = await open(h, { workers: [hog, sub, coord] });
    const hogRun = must(await rt.spawn(spawnReq("hog")));
    await settle();
    expect(must(await rt.get(hogRun.id)).run.seat).toBe("s1");
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    expect(must(await rt.get(run.id)).run.seat).toBe("s2");
    await drive(rt, 3, 30_000);
    const health = await rt.health();
    expect(health.status).toBe("degraded");
    expect(health.message).toMatch(/coordinator-stall/);
    expect(must(await rt.get(run.id)).doing).toMatch(/^stalled: holding its slot while 1 of its subagent\(s\) wait for it/);
    unstick();
    hogGate.release(1);
    await drive(rt, 5);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect((await rt.health()).status).toBe("healthy");
  });
});
