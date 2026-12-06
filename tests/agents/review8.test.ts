// Eighth PR #6 review: the slot a coordinator works with while subagent waits
// are pending is scoped (ctx.withSlot(fn)), not held from a resumeWork() call
// up to some later event. The reviewer's probes (P1-P3) and fuzz test, ported:
// - P3 (blocking): Promise.race, work, then `await` on the ORIGINAL pending
//   promise held the only slot forever (also with Promise.all after the race
//   and on a shared seat). Now the slot goes back when the callback settles.
// - P1 (finding 3): spend earned with the slot and reported after a later
//   awaitSubagent no longer fails the run.
// - P2: the Activity line says it waits for a free slot when its last
//   outcome is ready and another run holds the slot.
// - A coordinator that does keep its slot while its subagents need it (it
//   waits on one inside withSlot) is reported: health degraded with the code
//   coordinator-stall, and its Activity line says so.
// - Fuzz: coordinators racing / fanning out / waiting in turn, shared seats,
//   random pause, resume, live work and restarts: never more calls than a
//   seat or machine allows, one call per run, every run settles, spend exact.

import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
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
async function drive(rt: AgentRuntime, rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 2));
    await settle(10);
    h!.clock.advance(1000);
    rt.tick();
  }
}

describe("P3 (blocking): awaiting the original pending promise after work never holds the slot", () => {
  const sub = worker("sub", async function* () {
    yield { type: "result", summary: "ok", spentCents: 1 };
  });
  const pattern = (then: "pb" | "all") =>
    worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([pa, pb]);
      await ctx.withSlot(() => new Promise((r) => setTimeout(r, 1))); // a local step, no spend
      const second = then === "pb" ? [await pb] : await Promise.all([pa, pb]);
      yield { type: "result", summary: `done ${second.every((o) => o.ok)}` };
    });

  it.each(["pb", "all"] as const)("one-slot machine, then await %s: succeeds, health healthy", async (then) => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const rt = await open(h, { workers: [sub, pattern(then)] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(2);
    expect((await rt.health()).status).toBe("healthy");
  });

  it("one shared seat (coordinator and subagents): succeeds", async () => {
    h = harness({ seats: [{ id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 }] });
    const seatSub = worker("sub", async function* () {
      yield { type: "result", summary: "ok", spentCents: 1 };
    }, { seat: {} });
    const coord = pattern("pb");
    const rt = await open(h, { workers: [seatSub, { ...coord, requires: { seat: {} } }] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
  });
});

describe("P1 / finding 3: spend earned with the slot, reported after the next awaitSubagent", () => {
  it("is charged and the run succeeds", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const sub = worker("sub", async function* () {
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const ids: string[] = [];
      for (const k of ["a", "b", "c"]) ids.push(must(await ctx.spawnSubagent({ worker: "sub", goal: k, budget: { limitCents: 5 }, key: k })).id);
      const ps = ids.map((id) => ctx.awaitSubagent(id));
      await Promise.race(ps);
      await ctx.withSlot(async () => {}); // a model call costing 4, made with the slot
      await Promise.race([ps[1]!, ps[2]!]);
      yield { type: "progress", note: "summarised", spentCents: 4 };
      await Promise.all(ps);
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(4);
  });

  it("work done inside withSlot before any wait (it runs at once) may be reported after the waits started", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      await ctx.withSlot(async () => {}); // planned with the slot (cost 3), no wait pending yet
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      yield { type: "progress", note: "planned", spentCents: 3 };
      await Promise.all([pa, pb]);
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    pacer.release(5);
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3);
  });

  // Review 9: the run held its slot after "fanned out" until awaitSubagent
  // gave it up, so this spend may have been earned with it (A1/A2 in
  // review9.test.ts have the same shape and are correct workers). The
  // runtime cannot tell them apart: charged, the run goes on.
  it("spend reported after a race, the slot held since the last step: charged, the run goes on (review 9)", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 3 }] });
    const pacer = new Pacer();
    const sub = worker("sub", async function* (ctx) {
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 5 }, key: "b" }));
      yield { type: "progress", note: "fanned out" };
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([ctx.awaitSubagent(a.id), pb]);
      yield { type: "progress", note: "worked without the slot", spentCents: 2 };
      await pb;
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    await settle();
    pacer.release(1);
    await drive(rt);
    pacer.release(5);
    await drive(rt);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(2);
  });
});

describe("P2: the Activity line when the last outcome is ready but the slot is taken", () => {
  it("says it waits for a free slot, then finishes", async () => {
    const hogPacer = new Pacer();
    const subPacer = new Pacer();
    h = harness({ machines: [{ id: "hub", maxConcurrent: 2 }], seats: [{ id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 }, { id: "s2", provider: "q", machine: "hub", maxConcurrent: 1 }] });
    const sub = worker("sub", async function* (ctx) {
      await subPacer.next(ctx.signal);
      yield { type: "result", summary: "ok" };
    }, { seat: { providers: ["q"] } });
    const hog = worker("hog", async function* (ctx) {
      await hogPacer.next(ctx.signal);
      yield { type: "result", summary: "hog" };
    }, { seat: { providers: ["p"] } });
    const coord = worker("coord", async function* (ctx) {
      yield { type: "progress", note: "planning the work" };
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      await ctx.awaitSubagent(a.id);
      yield { type: "result", summary: "done" };
    }, { seat: { providers: ["p"] } });
    const rt = await open(h, { workers: [sub, hog, coord] });
    const c = must(await rt.spawn(spawnReq("coord")));
    await settle();
    // The coordinator waits on a without a slot: the hog takes seat s1.
    const hogRun = must(await rt.spawn(spawnReq("hog")));
    await settle();
    expect(must(await rt.get(hogRun.id)).run.status).toBe("running");
    expect(must(await rt.get(c.id)).doing).toBe("waiting for 1 subagent(s)");
    subPacer.release(1); // a finishes: its outcome is ready, seat s1 is not
    await settle(40);
    expect(must(await rt.get(c.id)).doing).toBe("waiting for a free slot to continue");
    hogPacer.release(1);
    await settle(40);
    expect(must(await rt.get(c.id)).run.status).toBe("succeeded");
  });
});

describe("a coordinator that keeps its slot while its subagents need it is reported, not silent", () => {
  it("health degraded (coordinator-stall) after the bound, the Activity line says so, and it clears", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }], stallAfterMs: 60_000 });
    let unstick!: () => void;
    const unstuck = new Promise<void>((r) => (unstick = r));
    const sub = worker("sub", async function* () {
      yield { type: "result", summary: "ok" };
    });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 5 }, key: "a" }));
      // A worker bug: waiting on a subagent inside withSlot keeps the slot it
      // needs. Seen when awaitSubagent is called inside the callback (review 9).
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
});

// ---------------------------------------------------------------- fuzz (the reviewer's, ported)

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const MACHINE_CAP = 2;
const SEATS = [
  { id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 },
  { id: "s2", provider: "p", machine: "hub", maxConcurrent: 1 },
];

function tracker() {
  const t = {
    seat: new Map<string, number>(),
    machine: 0,
    run: new Map<string, number>(),
    violations: [] as string[],
    reported: new Map<string, number>(),
    async call(ctx: WorkContext, ms: number): Promise<void> {
      const seat = ctx.seat?.id ?? "none";
      const id = ctx.run.id;
      t.seat.set(seat, (t.seat.get(seat) ?? 0) + 1);
      t.machine++;
      t.run.set(id, (t.run.get(id) ?? 0) + 1);
      const cap = SEATS.find((s) => s.id === seat)?.maxConcurrent ?? 99;
      if (t.seat.get(seat)! > cap) t.violations.push(`seat ${seat} ${t.seat.get(seat)} > ${cap} (${id} ${ctx.run.kind})`);
      if (t.machine > MACHINE_CAP) t.violations.push(`machine ${t.machine} > ${MACHINE_CAP} (${id})`);
      if (t.run.get(id)! > 1) t.violations.push(`run ${id} has ${t.run.get(id)} calls`);
      try {
        // Not abortable: an HTTP request already sent keeps going.
        await new Promise((r) => setTimeout(r, ms));
      } finally {
        t.seat.set(seat, t.seat.get(seat)! - 1);
        t.machine--;
        t.run.set(id, t.run.get(id)! - 1);
      }
    },
    report(id: string, c: number) {
      t.reported.set(id, (t.reported.get(id) ?? 0) + c);
    },
  };
  return t;
}

function fuzzWorkers(t: ReturnType<typeof tracker>, rand: () => number) {
  const sub = worker("sub", async function* (ctx): AsyncGenerator<WorkStep> {
    const calls = (ctx.input as { calls: number }).calls;
    let done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
    while (done < calls) {
      if (ctx.signal.aborted) return;
      await t.call(ctx, 1 + Math.floor(rand() * 4));
      done++;
      t.report(ctx.run.id, 1);
      if (ctx.signal.aborted) {
        yield { type: "spend", spentCents: 1 };
        return;
      }
      yield { type: "checkpoint", state: { done }, spentCents: 1 };
    }
    yield { type: "result", summary: "sub done" };
  }, { seat: {} });

  const coord = worker("coord", async function* (ctx): AsyncGenerator<WorkStep> {
    const input = ctx.input as { n: number; mode: "race" | "all" | "seq" };
    const cp = (ctx.checkpoint ?? { handled: [] as string[] }) as { handled: string[] };
    const handled = new Set(cp.handled);
    const ids: string[] = [];
    for (let i = 0; i < input.n; i++) {
      const r = await ctx.spawnSubagent({ worker: "sub", goal: `g${i}`, input: { calls: 1 + (i % 3) }, budget: { limitCents: 20 }, key: `k${i}` });
      if (!r.ok) {
        if (ctx.signal.aborted) return;
        yield { type: "fail", error: r.error };
        return;
      }
      ids.push(r.value.id);
    }
    // Machine or seat work: always inside withSlot (it holds the slot already when no wait is pending).
    const work = () =>
      ctx.withSlot(async () => {
        await t.call(ctx, 1 + Math.floor(rand() * 4));
        t.report(ctx.run.id, 2);
      });
    const todo = ids.filter((id) => !handled.has(id));
    try {
      if (input.mode === "all") {
        const outs = await Promise.all(todo.map((id) => ctx.awaitSubagent(id)));
        if (ctx.signal.aborted || outs.some((o) => !o.ok)) return;
        await work();
        if (ctx.signal.aborted) {
          yield { type: "spend", spentCents: 2 };
          return;
        }
        yield { type: "checkpoint", state: { handled: ids }, spentCents: 2 };
      } else if (input.mode === "seq") {
        for (const id of todo) {
          const o = await ctx.awaitSubagent(id);
          if (ctx.signal.aborted || !o.ok) return;
          await work();
          handled.add(id);
          if (ctx.signal.aborted) {
            yield { type: "spend", spentCents: 2 };
            return;
          }
          yield { type: "checkpoint", state: { handled: [...handled] }, spentCents: 2 };
        }
      } else {
        const pending = new Map(todo.map((id) => [id, ctx.awaitSubagent(id).then((o) => ({ id, o }))]));
        while (pending.size > 0) {
          const { id, o } = await Promise.race(pending.values());
          pending.delete(id);
          if (ctx.signal.aborted || !o.ok) return;
          await work();
          handled.add(id);
          if (ctx.signal.aborted) {
            yield { type: "spend", spentCents: 2 };
            return;
          }
          // Reported while slotless when other waits are pending: earned with the slot, so charged.
          yield { type: "checkpoint", state: { handled: [...handled] }, spentCents: 2 };
        }
      }
    } catch (e) {
      // withSlot refuses once the run stopped being worked (its signal is aborted).
      if (ctx.signal.aborted) {
        yield { type: "spend", spentCents: 0 };
        return;
      }
      throw e;
    }
    yield { type: "result", summary: "coord done" };
  }, { seat: {} });
  return [sub, coord];
}

describe("review 8 fuzz", () => {
  for (let seed = 1; seed <= Number(process.env["FUZZ_SEEDS"] ?? 6); seed++) {
    it(`seed ${seed}`, async () => {
      const rand = rng(seed);
      const t = tracker();
      const hh = harness({ machines: [{ id: "hub", maxConcurrent: MACHINE_CAP }], seats: SEATS, abortDrainMs: 2000 });
      let rt: AgentRuntime = await hh.open({ workers: fuzzWorkers(t, rand) });
      const coords: string[] = [];
      const modes = ["race", "all", "seq"] as const;
      for (let i = 0; i < 3; i++) {
        const r = await rt.spawn(spawnReq("coord", { input: { n: 2 + (i % 2), mode: modes[(seed + i) % 3] }, budget: { limitCents: 500 } }));
        if (!r.ok) throw r.error;
        coords.push(r.value.id);
      }
      let lease: { end(): void } | undefined;
      for (let i = 0; i < 200; i++) {
        await new Promise((r) => setTimeout(r, 1 + Math.floor(rand() * 3)));
        await settle(5);
        hh.clock.advance(1000);
        const x = rand();
        const list = await rt.list({});
        const all = list.ok ? list.value : [];
        const pick = all[Math.floor(rand() * all.length)];
        if (i < 120 && x < 0.05 && pick) await rt.pause(pick.run.id);
        else if (x < 0.15 && pick && pick.run.status === "paused") await rt.resume(pick.run.id);
        else if (i < 120 && x < 0.18 && !lease) {
          const l = rt.beginInteractive({ seat: rand() < 0.5 ? "s1" : "s2" });
          if (l.ok) lease = l.value;
        } else if (x < 0.25 && lease) {
          lease.end();
          lease = undefined;
        } else if (i < 120 && x < 0.28) {
          await rt.close();
          rt = await hh.open({ workers: fuzzWorkers(t, rand) });
        }
        if (i >= 120) {
          lease?.end();
          lease = undefined;
          for (const v of all) if (v.run.status === "paused" && v.run.pauseReason === "owner") await rt.resume(v.run.id);
        }
      }
      await new Promise((r) => setTimeout(r, 50));
      await settle(20);
      const final = await rt.list({});
      const views = final.ok ? final.value : [];
      const unfinished = views.filter((v) => !["succeeded", "failed", "cancelled"].includes(v.run.status)).map((v) => `${v.run.kind} ${v.run.status} ${v.doing}`);
      const failed = views.filter((v) => v.run.status === "failed").map((v) => `${v.run.kind} ${JSON.stringify(v.error)}`);
      // Spend: each coordinator's record = its own + its subagents' reported spend.
      const spendIssues: string[] = [];
      for (const c of coords) {
        const v = views.find((x) => x.run.id === c)!;
        const kids = views.filter((x) => x.run.kind === "subagent" && (x.run as { parentRunId?: string }).parentRunId === c);
        const expected = (t.reported.get(c) ?? 0) + kids.reduce((a, k) => a + (t.reported.get(k.run.id) ?? 0), 0);
        if (v.spentCents !== expected) spendIssues.push(`${c} recorded ${v.spentCents} reported ${expected}`);
      }
      await rt.close();
      rmSync(hh.dir, { recursive: true, force: true });
      expect({ violations: t.violations, unfinished, failed, spendIssues, rejected: hh.bus.rejected }).toEqual({ violations: [], unfinished: [], failed: [], spendIssues: [], rejected: [] });
    }, 60_000);
  }
});
