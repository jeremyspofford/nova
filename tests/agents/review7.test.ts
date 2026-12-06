// Seventh PR #6 review: a coordinator that races its waits (Promise.race)
// and then works does that work with its slot (review 8 replaced
// ctx.resumeWork() with the scoped ctx.withSlot(fn)), so a one-slot seat
// never has two calls in flight; spend reported after a race is charged
// (review 9: it cannot be told apart from spend earned before the wait); a coordinator stopped
// inside withSlot keeps its slot until its call has drained; close() waits
// for a workspace release in flight and records it; the Activity line says
// what the coordinator is really doing; a worker's error details are checked
// against the error schema, and ones that fail are dropped, not replaced by
// made-up values.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NovaBudgetExceededError, NovaPermissionDeniedError, type NovaErrorWire } from "@nova/contracts/errors/errors";
import { ok, type Result } from "@nova/contracts/errors/result";
import type { WorkContext } from "@nova/contracts/ports/agent-worker.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, FakeWorkspaces, harness, Pacer, settle, spawnReq, worker, type Harness } from "./support.ts";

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
const realTime = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A seat whose calls the test finishes one at a time; counts how many are in flight at once. */
function seatCalls() {
  const gates: Array<() => void> = [];
  const s = {
    inFlight: 0,
    max: 0,
    async call(): Promise<void> {
      s.inFlight++;
      s.max = Math.max(s.max, s.inFlight);
      try {
        await new Promise<void>((r) => gates.push(r));
      } finally {
        s.inFlight--;
      }
    },
    finishOne(): boolean {
      const g = gates.shift();
      g?.();
      return g !== undefined;
    },
  };
  return s;
}

const ONE_SEAT = { machines: [{ id: "hub", maxConcurrent: 4 }], seats: [{ id: "s1", provider: "p", machine: "hub", maxConcurrent: 1 }] };

describe("finding 1: Promise.race, then work, on a one-slot seat (the review repro)", () => {
  function setup(resume: boolean) {
    const seat = seatCalls();
    const sub = worker("sub", async function* (ctx) {
      const calls = (ctx.input as { calls: number }).calls;
      for (let i = 0; i < calls; i++) await seat.call();
      yield { type: "result", summary: "sub done", spentCents: 1 };
    }, { seat: {} });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", input: { calls: 1 }, budget: { limitCents: 10 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", input: { calls: 2 }, budget: { limitCents: 10 }, key: "b" }));
      const pa = ctx.awaitSubagent(a.id);
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([pa, pb]);
      // Process the first outcome with a model call on this seat.
      if (resume) await ctx.withSlot(() => seat.call());
      else await seat.call();
      yield { type: "progress", note: "summarised the first", spentCents: 1 };
      await pb;
      await pa;
      yield { type: "result", summary: "done" };
    }, { seat: {} });
    return { seat, workers: [sub, coord] };
  }

  async function drive(seat: ReturnType<typeof seatCalls>) {
    for (let i = 0; i < 30; i++) {
      await settle();
      seat.finishOne();
      await settle();
    }
  }

  it("working inside ctx.withSlot() (review 8; was resumeWork()): never two seat calls in flight, and the run succeeds", async () => {
    h = harness(ONE_SEAT);
    const { seat, workers } = setup(true);
    const rt = await open(h, { workers });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await drive(seat);
    const v = must(await rt.get(run.id));
    expect(seat.max).toBe(1);
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3);
  });

  // Review 9: the run held its slot between spawning and awaitSubagent, so
  // the spend may have been earned with it (the shape of a correct worker,
  // A1 in review9.test.ts): charged, the run goes on. Paid work done outside
  // withSlot after a race is a worker bug the runtime cannot tell apart
  // (a known limit in the port).
  it("working outside withSlot after a race: indistinguishable from spend earned before the wait, charged, the run goes on", async () => {
    h = harness(ONE_SEAT);
    const { seat, workers } = setup(false);
    const rt = await open(h, { workers });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await drive(seat);
    const v = must(await rt.get(run.id));
    expect(v.error).toBeUndefined();
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3);
  });

  it("a Promise.all fan-out on the same one-slot seat still finishes", async () => {
    h = harness(ONE_SEAT);
    const seat = seatCalls();
    const sub = worker("sub", async function* () {
      await seat.call();
      yield { type: "result", summary: "ok" };
    }, { seat: {} });
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 10 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 10 }, key: "b" }));
      await Promise.all([ctx.awaitSubagent(a.id), ctx.awaitSubagent(b.id)]);
      await ctx.withSlot(async () => {}); // holds the slot already: runs at once
      yield { type: "result", summary: "both" };
    }, { seat: {} });
    const rt = await open(h, { workers: [sub, coord] });
    const run = must(await rt.spawn(spawnReq("coord")));
    for (let i = 0; i < 10; i++) {
      await settle();
      seat.finishOne();
    }
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect(seat.max).toBe(1);
  });
});

describe("finding 1: a resumed coordinator that is stopped keeps its slot until its call has drained", () => {
  it("another run on the one-slot machine starts only after the abandoned call ends", async () => {
    let coordInFlight = false;
    let overlap = false;
    let release: (() => void) | undefined;
    const pacer = new Pacer();
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 10 }, input: { total: 5 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 10 }, input: { total: 1 }, key: "b" }));
      await Promise.race([ctx.awaitSubagent(a.id), ctx.awaitSubagent(b.id)]);
      // A model call that ignores the abort.
      await ctx.withSlot(async () => {
        coordInFlight = true;
        await new Promise<void>((r) => (release = r));
        coordInFlight = false;
      });
      yield { type: "spend", spentCents: 5 };
      yield { type: "result", summary: "x" };
    });
    const other = worker("other", async function* () {
      if (coordInFlight) overlap = true;
      yield { type: "result", summary: "other" };
    });
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const rt = await open(h, { workers: [coord, counter("sub", pacer).worker, other], abortDrainMs: 60_000 });
    const c = must(await rt.spawn(spawnReq("coord")));
    // a takes the slot first; b's single step after a's five.
    for (let i = 0; i < 10 && !coordInFlight; i++) {
      pacer.release(1);
      await settle();
    }
    expect(coordInFlight).toBe(true);
    expect(must(await rt.get(c.id)).run.status).toBe("running");
    must(await rt.stop(c.id));
    const before = must(await rt.get(c.id)).spentCents;
    const o = must(await rt.spawn(spawnReq("other")));
    await settle();
    expect(overlap).toBe(false);
    expect(must(await rt.get(o.id)).run.status).toBe("queued");
    release?.();
    await settle();
    expect(overlap).toBe(false);
    expect(must(await rt.get(o.id)).run.status).toBe("succeeded");
    expect(must(await rt.get(c.id)).spentCents - before).toBe(5);
  });
});

describe("finding 3: the Activity line says what the coordinator is doing", () => {
  it("waiting for its slot after a race, working once resumed, waiting on subagents while it waits", async () => {
    const pacer = new Pacer();
    let gate: (() => void) | undefined;
    let ctxRef: WorkContext | undefined;
    const coord = worker("coord", async function* (ctx) {
      ctxRef = ctx;
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 10 }, input: { total: 1 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 10 }, input: { total: 3 }, key: "b" }));
      yield { type: "progress", note: "fanned out" };
      const pb = ctx.awaitSubagent(b.id);
      await Promise.race([ctx.awaitSubagent(a.id), pb]);
      await ctx.withSlot(() => new Promise<void>((r) => (gate = r)));
      yield { type: "progress", note: "summarised a" };
      await ctx.awaitSubagent(b.id);
      yield { type: "result", summary: "done" };
    });
    h = harness({ machines: [{ id: "hub", maxConcurrent: 2 }] });
    const rt = await open(h, { workers: [coord, counter("sub", pacer).worker] });
    const c = must(await rt.spawn(spawnReq("coord")));
    await settle();
    // Waiting on both, slotless: a and b hold the two slots.
    expect(must(await rt.get(c.id)).doing).toBe("waiting for 2 subagent(s)");
    pacer.release(1); // a finishes; b still has work and holds a slot; a's slot is free
    await settle();
    // Inside withSlot with a's slot: it is working, not waiting.
    expect(gate).toBeDefined();
    expect(must(await rt.get(c.id)).doing).toBe("fanned out");
    void ctxRef;
    gate!();
    await settle();
    // The callback gave the slot up; its step is applied once b is in.
    expect(must(await rt.get(c.id)).doing).toBe("waiting for 1 subagent(s) before its next step");
    pacer.release(5);
    await settle();
    expect(must(await rt.get(c.id)).run.status).toBe("succeeded");
  });

  it("says it waits for a free slot while withSlot waits for one", async () => {
    const pacer = new Pacer();
    const coord = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 10 }, input: { total: 2 }, key: "a" }));
      const pa = ctx.awaitSubagent(a.id); // gives the slot up; a takes it
      await new Promise((r) => setImmediate(r));
      await ctx.withSlot(async () => {}); // a holds the only slot
      yield { type: "progress", note: "back" };
      must(await pa);
      yield { type: "result", summary: "done" };
    });
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const rt = await open(h, { workers: [coord, counter("sub", pacer).worker] });
    const c = must(await rt.spawn(spawnReq("coord")));
    await settle();
    expect(must(await rt.get(c.id)).doing).toBe("waiting for a free slot to continue");
    pacer.release(5);
    await settle();
    expect(must(await rt.get(c.id)).run.status).toBe("succeeded");
  });
});

describe("finding 2: close() waits for a workspace release in flight and records it", () => {
  it("the record says released once close() returns", async () => {
    const ws = new FakeWorkspaces();
    let finishRelease: (() => void) | undefined;
    const slow = {
      acquire: ws.acquire.bind(ws),
      health: ws.health,
      release: (ref: string): Promise<Result<void>> =>
        new Promise((resolve) => {
          finishRelease = () => resolve(ok(undefined));
          void ref;
        }),
    };
    const w = worker("ws", async function* () {
      yield { type: "result", summary: "done" };
    }, { workspace: true });
    h = harness();
    const rt = await open(h, { workers: [w], workspaces: slow, abortDrainMs: 2000 });
    const run = must(await rt.spawn(spawnReq("ws")));
    await settle();
    expect(finishRelease).toBeDefined();
    const closing = rt.close();
    setTimeout(() => finishRelease!(), 30);
    await closing;
    const rec = JSON.parse(readFileSync(join(h.dir, "runs", `${run.id}.json`), "utf8")) as { workspaceReleased?: boolean };
    expect(rec.workspaceReleased).toBe(true);
  });

  it("a release that outlives the bounded wait is left for the next open (at least once)", async () => {
    const ws = new FakeWorkspaces();
    let calls = 0;
    const slow = {
      acquire: ws.acquire.bind(ws),
      health: ws.health,
      release: async (ref: string): Promise<Result<void>> => {
        calls++;
        if (calls === 1) await realTime(200);
        return ws.release(ref);
      },
    };
    const w = worker("ws", async function* () {
      yield { type: "result", summary: "done" };
    }, { workspace: true });
    h = harness();
    const rt = await open(h, { workers: [w], workspaces: slow, abortDrainMs: 20 });
    const run = must(await rt.spawn(spawnReq("ws")));
    await settle();
    const t0 = Date.now();
    await rt.close();
    expect(Date.now() - t0).toBeLessThan(150);
    const read = () => (JSON.parse(readFileSync(join(h!.dir, "runs", `${run.id}.json`), "utf8")) as { workspaceReleased?: boolean }).workspaceReleased;
    expect(read()).toBeUndefined();
    await realTime(250);
    expect(read()).toBeUndefined(); // nothing is written after close()
    const rt2 = await open(h, { workers: [w], workspaces: slow });
    await settle();
    rt2.tick();
    await settle();
    expect(read()).toBe(true);
    expect(calls).toBe(2);
  });
});

describe("finding 4: a worker's error details are checked against the error schema", () => {
  /** A worker error whose wire form carries the given details unchecked. */
  function forged(base: NovaBudgetExceededError | NovaPermissionDeniedError, wire: NovaErrorWire) {
    Object.defineProperty(base, "toWire", { value: () => wire });
    return base;
  }

  it.each([
    ["budget-exceeded with a string limit and a negative spend", forged(new NovaBudgetExceededError("x", 1, 1), { code: "budget-exceeded", message: "m", retryable: false, details: { limitCents: "PIN 4921", spentCents: -3 } as never }), {}],
    ["budget-exceeded with one good value", forged(new NovaBudgetExceededError("x", 1, 1), { code: "budget-exceeded", message: "m", retryable: false, details: { limitCents: 500, spentCents: 1.5 } as never }), { limitCents: 500 }],
    ["permission-denied with a reason outside the enum and a tier out of range", forged(new NovaPermissionDeniedError("x", { reason: "namespace" }), { code: "permission-denied", message: "m", retryable: false, details: { reason: "PIN 4921", requiredTier: 9, heldTier: 1 } as never }), { heldTier: 1 }],
  ])("%s: only the values that fit are kept", async (_label, error, expected) => {
    const w = worker("w", async function* () {
      yield { type: "fail", error };
    });
    h = harness();
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.details ?? {}).toEqual(expected);
  });
});
