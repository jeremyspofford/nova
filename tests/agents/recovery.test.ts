// Second PR #6 review: slots under racing waits, config drift at open,
// handoff retries on a live subscription, interactive lease expiry, failures
// that must not escape the runtime, unreadable checkpoints, the child index.

import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentHandoffPayload } from "@nova/contracts/events/base-events";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, fakeSeatWorker, FakeWorkspaces, harness, Pacer, SESSION, settle, spawnReq, worker, type Harness } from "./support.ts";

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

describe("finding 1: a coordinator never works without a slot", () => {
  it("racing a pending subagent against one that already finished (the review repro)", async () => {
    h = harness();
    const working = new Set<string>();
    let max = 0;
    const enter = (id: string) => {
      working.add(id);
      max = Math.max(max, working.size);
    };
    const gate = new Pacer();
    const coordGate = new Pacer();
    const busy = worker("busy", async function* (ctx) {
      enter(ctx.run.id);
      try {
        await gate.next(ctx.signal);
      } finally {
        working.delete(ctx.run.id);
      }
      yield { type: "result", summary: "done" };
    });
    const quick = worker("quick", async function* () {
      yield { type: "result", summary: "q" };
    });
    let winner = "";
    const coord = worker("coord", async function* (ctx) {
      enter(ctx.run.id);
      const b = must(await ctx.spawnSubagent({ worker: "quick", goal: "b", budget: { limitCents: 1 } }));
      working.delete(ctx.run.id);
      must(await ctx.awaitSubagent(b.id));
      enter(ctx.run.id);
      const a = must(await ctx.spawnSubagent({ worker: "busy", goal: "a", budget: { limitCents: 1 } }));
      working.delete(ctx.run.id);
      const first = must(await Promise.race([ctx.awaitSubagent(a.id), ctx.awaitSubagent(b.id)]));
      winner = first.runId === b.id ? "b" : "a";
      // a's wait is still pending, so the coordinator holds no slot: the step
      // it yields is applied (and it goes on working) only once it has one.
      yield { type: "progress", note: "back" };
      enter(ctx.run.id);
      try {
        await coordGate.next(ctx.signal);
      } finally {
        working.delete(ctx.run.id);
      }
      must(await ctx.awaitSubagent(a.id));
      yield { type: "result", summary: "ok" };
    });
    const rt = await open(h, { workers: [busy, quick, coord], machines: [{ id: "hub", maxConcurrent: 2 }] });
    const parent = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await settle(100);
    const session = must(await rt.spawn(spawnReq("busy")));
    await settle(200);
    expect(max).toBeLessThanOrEqual(2);
    // b's outcome came back while a's wait was still pending (review 5: a
    // coordinator holds no slot while any wait is pending), so a and the
    // session's worker hold the two slots and the coordinator's next step
    // waits (review 8: the Activity line says it waits on a first).
    expect(winner).toBe("b");
    expect(must(await rt.get(session.id)).run.status).toBe("running");
    expect(must(await rt.get(parent.id)).doing).toBe("waiting for 1 subagent(s) before its next step");
    gate.release(10);
    coordGate.release(1);
    await settle(200);
    expect(winner).toBe("b");
    expect(must(await rt.get(parent.id)).run.status).toBe("succeeded");
    expect(max).toBeLessThanOrEqual(2);
  });

  it("never more working runs than slots, over seeded random races of finished and pending subagents", async () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      h = harness();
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
        for (let i = 0; i < 3; i++) {
          kids.push(must(await ctx.spawnSubagent({ worker: "kid", goal: "k", input: { steps: Math.floor(rand() * 3) }, budget: { limitCents: 1 } })).id);
        }
        try {
          for (let round = 0; round < 4; round++) {
            const pick = kids.filter(() => rand() < 0.7);
            if (pick.length === 0) pick.push(kids[0]!);
            working.delete(ctx.run.id);
            await Promise.race(pick.map((k) => ctx.awaitSubagent(k)));
            // Other waits may be pending: it works only after its next step got a slot.
            yield { type: "progress", note: `round ${round}` };
            enter(ctx.run.id);
            await pacer.next(ctx.signal);
          }
          working.delete(ctx.run.id);
          for (const k of kids) must(await ctx.awaitSubagent(k));
          yield { type: "progress", note: "all in" };
          enter(ctx.run.id);
        } finally {
          working.delete(ctx.run.id);
        }
        yield { type: "result", summary: "coord" };
      });
      const rt = await open(h, { workers: [kid, coord], machines: [{ id: "hub", maxConcurrent: slots }] });
      const runs = [];
      for (let i = 0; i < 3; i++) runs.push(must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } }))));
      for (let i = 0; i < 200; i++) {
        pacer.release(1);
        await settle(5);
        expect(max, `seed ${seed}`).toBeLessThanOrEqual(slots);
      }
      await settle(50);
      for (const r of runs) expect(must(await rt.get(r.id)).run.status, `seed ${seed}`).toBe("succeeded");
      for (const rt0 of opened.splice(0)) await rt0.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });
});

describe("finding 2: config drift never stops open()", () => {
  it("a run on a seat that is no longer configured waits with a code, and runs when the seat is back", async () => {
    h = harness();
    const seats = [
      { id: "s1", provider: "anthropic", machine: "hub" },
      { id: "s2", provider: "anthropic", machine: "hub" },
    ];
    const rt1 = await open(h, { workers: [fakeSeatWorker()], seats });
    const run = must(await rt1.spawn(spawnReq("fake-seat", { seat: "s2", input: { calls: 50, callMs: 50 } })));
    await settle();
    expect(must(await rt1.get(run.id)).run.status).toBe("running");
    await rt1.close();

    const rt2 = await open(h, { workers: [fakeSeatWorker()], seats: [seats[0]!] });
    const v = must(await rt2.get(run.id));
    expect(v.run.status).toBe("queued");
    expect(v.waiting).toEqual({ code: "seat-unknown", seat: "s2" });
    expect((await rt2.health()).status).toBe("healthy");
    await rt2.close();

    const rt3 = await open(h, { workers: [fakeSeatWorker()], seats });
    await settle();
    const v3 = must(await rt3.get(run.id));
    expect(v3.run.status).toBe("running");
    expect(v3.waiting).toBeUndefined();
  });

  it("a run on a machine that is no longer configured waits with a code", async () => {
    h = harness();
    const pacer = new Pacer();
    const machines = [{ id: "hub", maxConcurrent: 2 }, { id: "mini", maxConcurrent: 2 }];
    const rt1 = await open(h, { workers: [counter("count", pacer).worker], machines });
    const run = must(await rt1.spawn(spawnReq("count", { machine: "mini" })));
    await settle();
    await rt1.close();

    const rt2 = await open(h, { workers: [counter("count", pacer).worker], machines: [machines[0]!] });
    const v = must(await rt2.get(run.id));
    expect(v.run.status).toBe("queued");
    expect(v.waiting).toEqual({ code: "machine-unknown", machine: "mini" });
    // The owner can still stop it.
    expect(must(await rt2.stop(run.id)).status).toBe("cancelled");
  });

  it("an owner-paused run on a removed seat resumes into a waiting state, not a crash", async () => {
    h = harness();
    const seats = [{ id: "s1", provider: "anthropic", machine: "hub" }, { id: "s2", provider: "anthropic", machine: "hub" }];
    const rt1 = await open(h, { workers: [fakeSeatWorker()], seats });
    const run = must(await rt1.spawn(spawnReq("fake-seat", { seat: "s2", input: { calls: 50, callMs: 50 } })));
    await settle();
    must(await rt1.pause(run.id));
    await rt1.close();
    const rt2 = await open(h, { workers: [fakeSeatWorker()], seats: [seats[0]!] });
    must(await rt2.resume(run.id));
    expect(must(await rt2.get(run.id)).waiting).toEqual({ code: "seat-unknown", seat: "s2" });
  });

  it("a queued run waiting for a slot says so with a code", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker], machines: [{ id: "hub", maxConcurrent: 1 }] });
    must(await rt.spawn(spawnReq("count")));
    const second = must(await rt.spawn(spawnReq("count")));
    expect(must(await rt.get(second.id)).waiting).toEqual({ code: "machine-full", machine: "hub" });
  });
});

describe("finding 6: a handoff whose handler throws is retried on the live subscription", () => {
  it("retries with backoff until the handler takes it", async () => {
    h = harness();
    const rt = await open(h, { workers: [counter("count", new Pacer()).worker], handoffRetry: { attempts: 5, baseMs: 1000 } });
    const got: AgentHandoffPayload[] = [];
    let failures = 2;
    must(rt.onHandoff(SESSION, ["personal"], (p) => {
      got.push(p);
      if (failures-- > 0) throw new Error("busy");
    }));
    const run = must(await rt.spawn(spawnReq("count")));
    must(await rt.stop(run.id));
    await settle();
    expect(got).toHaveLength(1);
    h.clock.advance(1000);
    await settle();
    expect(got).toHaveLength(2);
    h.clock.advance(2000);
    await settle();
    expect(got).toHaveLength(3);
    h.clock.advance(60_000);
    await settle();
    expect(got).toHaveLength(3); // taken: no more deliveries
    await rt.close();
    // Taken, so not owed after a restart either.
    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const again: AgentHandoffPayload[] = [];
    must(rt2.onHandoff(SESSION, ["personal"], (p) => { again.push(p); }));
    await settle();
    expect(again).toEqual([]);
  });

  it("gives up after the configured attempts and keeps it owed for the next subscriber", async () => {
    h = harness();
    const rt = await open(h, { workers: [counter("count", new Pacer()).worker], handoffRetry: { attempts: 3, baseMs: 1000 } });
    let calls = 0;
    must(rt.onHandoff(SESSION, ["personal"], () => {
      calls++;
      throw new Error("broken");
    }));
    const run = must(await rt.spawn(spawnReq("count")));
    must(await rt.stop(run.id));
    for (let i = 0; i < 10; i++) {
      h.clock.advance(10_000);
      await settle();
    }
    expect(calls).toBe(3);
    const got: AgentHandoffPayload[] = [];
    must(rt.onHandoff(SESSION, ["personal"], (p) => { got.push(p); }));
    await settle();
    expect(got.map((g) => g.runId)).toEqual([run.id]);
  });
});

describe("finding 7: interactive leases", () => {
  it("expire after the configured time unless renewed; preempted runs then resume", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker], interactiveLeaseMs: 60_000, tickMs: 5_000 });
    const run = must(await rt.spawn(spawnReq("count")));
    await settle();
    const lease = must(rt.beginInteractive({ machine: "hub" }));
    expect(must(await rt.get(run.id)).run.status).toBe("paused");
    h.clock.advance(50_000);
    expect(lease.renew()).toBe(true);
    h.clock.advance(50_000);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("paused");
    h.clock.advance(15_000);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("running");
    expect(lease.renew()).toBe(false);
  });

  it("refuses unknown machine and seat ids", async () => {
    h = harness();
    const rt = await open(h, { seats: [{ id: "s1", provider: "anthropic", machine: "hub" }] });
    const m = rt.beginInteractive({ machine: "nowhere" });
    expect(!m.ok && m.error.code).toBe("invalid-input");
    const s = rt.beginInteractive({ seat: "s9" });
    expect(!s.ok && s.error.code).toBe("invalid-input");
    expect(rt.beginInteractive({ seat: "s1" }).ok).toBe(true);
  });
});

describe("finding 8: failures inside the runtime do not escape it", () => {
  it("a workspace provider whose acquire throws: the run fails, its slot is freed", async () => {
    h = harness();
    const pacer = new Pacer();
    const throwing: WorkspaceProviderPort = {
      acquire: () => Promise.reject(new Error("the worktree host vanished")),
      release: async () => ({ ok: true, value: undefined }),
      health: new FakeWorkspaces().health,
    };
    const rt = await open(h, {
      workers: [counter("ws", pacer, { workspace: true }).worker, counter("count", pacer).worker],
      workspaces: throwing,
      machines: [{ id: "hub", maxConcurrent: 1 }],
    });
    const a = must(await rt.spawn(spawnReq("ws")));
    const b = must(await rt.spawn(spawnReq("count")));
    await settle();
    const va = must(await rt.get(a.id));
    expect(va.run.status).toBe("failed");
    expect(va.error?.code).toBe("upstream-error");
    expect(must(await rt.get(b.id)).run.status).toBe("running");
  });

  it("a write failure in the timer's housekeeping is reported in health, not thrown", async () => {
    h = harness();
    const pacer = new Pacer();
    // The clock fires every tick of the day below, each one real work (and,
    // past midnight, failed writes): a 1 s tick is 86,400 of them, seconds of
    // CPU that timed out on CI. The runtime's default is 30 s.
    const tickMs = 30_000;
    const rt = await open(h, { workers: [counter("count", pacer).worker], pacing: { dailyBackgroundCents: 1 }, tickMs });
    const run = must(await rt.spawn(spawnReq("count")));
    pacer.release(1);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("paused");
    // The data directory goes away under the runtime.
    const runs = join(h.dir, "runs");
    renameSync(runs, `${runs}.gone`);
    writeFileSync(runs, "not a directory");
    expect(() => h!.clock.advance(24 * 3600_000)).not.toThrow();
    const health = await rt.health();
    expect(health.status).toBe("degraded");
    rmSync(runs);
    renameSync(`${runs}.gone`, runs);
    h.clock.advance(tickMs);
    expect((await rt.health()).status).toBe("healthy");
  });

  it("a write failure while applying a step does not become an unhandled rejection", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    must(await rt.spawn(spawnReq("count")));
    await settle();
    const runs = join(h.dir, "runs");
    renameSync(runs, `${runs}.gone`);
    writeFileSync(runs, "not a directory");
    pacer.release(1);
    await settle(50);
    expect((await rt.health()).status).toBe("degraded");
    rmSync(runs);
    renameSync(`${runs}.gone`, runs);
  });
});

describe("finding 9: an unreadable checkpoint is said out loud", () => {
  it("parks the run with a reason instead of silently starting over; an answer restarts it from scratch", async () => {
    h = harness();
    const pacer = new Pacer();
    const c1 = counter("count", pacer);
    const rt1 = await open(h, { workers: [c1.worker] });
    const run = must(await rt1.spawn(spawnReq("count", { input: { total: 5 } })));
    pacer.release(2);
    await settle();
    await rt1.close();
    const cps = readdirSync(join(h.dir, "checkpoints")).filter((n) => n.startsWith(run.id));
    expect(cps.length).toBeGreaterThan(0);
    for (const n of cps) writeFileSync(join(h.dir, "checkpoints", n), "{ not json, owner secret");

    const c2 = counter("count", pacer);
    const rt2 = await open(h, { workers: [c2.worker] });
    await settle();
    const v = must(await rt2.get(run.id));
    expect(v.run.status).toBe("parked");
    expect(v.doing).toMatch(/checkpoint/);
    expect(c2.starts).toEqual([]);
    expect(h.log.join("\n")).toMatch(new RegExp(`${run.id}.*checkpoint`));
    expect(h.log.join("\n")).not.toMatch(/owner secret/);
    must(await rt2.answer(run.id, "start over"));
    await settle();
    expect(c2.starts).toEqual([{ runId: run.id, from: 0 }]);
  });
});

describe("finding 10: the child index forgets pruned coordinators", () => {
  it("deletes a pruned coordinator's entry", async () => {
    h = harness();
    const pacer = new Pacer();
    const coord = worker("coord", async function* (ctx) {
      const c = must(await ctx.spawnSubagent({ worker: "count", goal: "c", input: { total: 1 }, budget: { limitCents: 5 } }));
      must(await ctx.awaitSubagent(c.id));
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coord], retainFinishedMs: 2 * 24 * 3600_000 });
    must(await rt.spawn(spawnReq("coord")));
    pacer.release(1);
    await settle();
    expect(rt.indexedCoordinators).toBe(1);
    h.clock.advance(3 * 24 * 3600_000);
    rt.tick();
    expect(must(await rt.list()).length).toBe(0);
    expect(rt.indexedCoordinators).toBe(0);
  });
});

describe("finding 4: subagent keys", () => {
  it("a repeat spawn with the same key returns the first subagent; keys are per coordinator; a bad key is refused", async () => {
    h = harness();
    const pacer = new Pacer();
    const seen: Record<string, unknown> = {};
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ key: "part-1", worker: "count", goal: "a", input: { total: 1 }, budget: { limitCents: 10 } }));
      const again = must(await ctx.spawnSubagent({ key: "part-1", worker: "count", goal: "a again", input: { total: 1 }, budget: { limitCents: 10 } }));
      const bad = await ctx.spawnSubagent({ key: "not a key!", worker: "count", goal: "bad", budget: { limitCents: 1 } });
      seen[ctx.run.id] = { same: a.id === again.id, bad: bad.ok ? "ok" : bad.error.code, child: a.id };
      must(await ctx.awaitSubagent(a.id));
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coord] });
    const p1 = must(await rt.spawn(spawnReq("coord")));
    const p2 = must(await rt.spawn(spawnReq("coord")));
    pacer.release(5);
    await settle(50);
    const s1 = seen[p1.id] as { same: boolean; bad: string; child: string };
    const s2 = seen[p2.id] as { same: boolean; bad: string; child: string };
    expect(s1).toMatchObject({ same: true, bad: "invalid-input" });
    expect(s2.same).toBe(true);
    expect(s1.child).not.toBe(s2.child);
    expect(must(await rt.list()).filter((v) => v.run.kind === "subagent")).toHaveLength(2);
    expect(must(await rt.get(p1.id)).spentCents).toBe(1);
  });
});
