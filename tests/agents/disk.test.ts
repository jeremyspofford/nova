// Third PR #6 review: a failed disk write never strands a run, every port
// method answers a disk failure with a Result, an abandoned call keeps its
// slot while it drains, handoffs are marked taken by sequence number, a
// coordinator never works a step without its slot, and maxDurationSeconds
// counts only running time.
//
// The disk failures are real: the runs/ directory is made read-only (the
// reviewer's repros), then writable again.

import { chmodSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentHandoffPayload } from "@nova/contracts/events/base-events";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, harness, Pacer, paidCalls, SESSION, settle, spawnReq, worker, type Harness } from "./support.ts";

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
const readOnly = (hh: Harness) => chmodSync(join(hh.dir, "runs"), 0o500);
const writable = (hh: Harness) => chmodSync(join(hh.dir, "runs"), 0o700);
/** Root ignores directory permissions, so a read-only directory fails nothing there. */
const asRoot = process.getuid?.() === 0;
const runFiles = (hh: Harness) => readdirSync(join(hh.dir, "runs")).filter((n) => n.endsWith(".json")).map((n) => readFileSync(join(hh.dir, "runs", n), "utf8"));

describe.skipIf(asRoot)("a failed disk write never strands a run (blocking finding)", () => {
  it("a record write failing mid-step: the run is recovered, resumes from its checkpoint and finishes; spend exact; health degraded until then (the reviewer's repro)", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [c.worker] });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 3 } })));
    await settle();
    pacer.release(1);
    await settle();
    expect((await view(rt, run.id)).spentCents).toBe(1);

    readOnly(h);
    pacer.release(1); // step 2's checkpoint file is written, its run record is not
    await settle();
    const during = await rt.health();
    expect(during.status).toBe("degraded");
    expect(during.message).toMatch(/EACCES/);
    // Not left "running" with no worker: the call was abandoned and the run
    // waits to be re-queued, which needs the disk.
    expect(pacer.waiting).toBe(0);
    rt.tick();
    await settle();
    expect((await rt.health()).status).toBe("degraded");

    writable(h);
    rt.tick();
    await settle();
    pacer.release(10);
    await settle();
    rt.tick();
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3); // three steps, each charged once
    expect(c.starts.map((s) => s.from)).toEqual([0, 2]); // resumed from the checkpoint step 2 wrote
    expect((await rt.health()).status).toBe("healthy");
    // The fault never reached the run record: no path, no message.
    for (const text of runFiles(h)) {
      expect(text).not.toContain(h.dir);
      expect(text).not.toContain("EACCES");
    }
    // Spend on disk is exact too.
    await rt.close();
    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    expect((await view(rt2, run.id)).spentCents).toBe(3);
  });

  it("stop() while the disk fails returns unavailable and changes nothing; the run keeps working and finishes (the reviewer's repro)", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [c.worker] });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 3 } })));
    await settle();
    readOnly(h);
    const s = await rt.stop(run.id);
    expect(s.ok).toBe(false);
    if (!s.ok) {
      expect(s.error.code).toBe("unavailable");
      expect(s.error.message).not.toContain(h.dir);
    }
    expect((await view(rt, run.id)).run.status).toBe("running");
    expect(pacer.waiting).toBe(1); // its worker is still there
    expect((await rt.health()).status).toBe("degraded");
    rt.tick();
    await settle();
    expect((await rt.health()).status).toBe("degraded");

    writable(h);
    rt.tick();
    await settle();
    expect((await rt.health()).status).toBe("healthy");
    pacer.release(10);
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(3);
    expect(c.starts).toHaveLength(1);
  });

  it("every port method answers a disk failure with a Result, never a throw", async () => {
    h = harness();
    const pacer = new Pacer();
    const asker = worker("asker", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "park", question: "Which?" };
        return;
      }
      yield { type: "result", summary: "ok" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, asker] });
    const running = must(await rt.spawn(spawnReq("count")));
    const parked = must(await rt.spawn(spawnReq("asker")));
    await settle();
    const paused = must(await rt.spawn(spawnReq("count")));
    must(await rt.pause(paused.id));
    readOnly(h);

    const codes: Record<string, string> = {};
    const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error!.code);
    codes["spawn"] = code(await rt.spawn(spawnReq("count")));
    codes["pause"] = code(await rt.pause(running.id));
    codes["resume"] = code(await rt.resume(paused.id));
    codes["answer"] = code(await rt.answer(parked.id, "that"));
    codes["stop"] = code(await rt.stop(running.id));
    expect(codes).toEqual({ spawn: "unavailable", pause: "unavailable", resume: "unavailable", answer: "unavailable", stop: "unavailable" });
    // Nothing changed: no run half-created, no state moved.
    expect(must(await rt.list())).toHaveLength(3);
    expect((await view(rt, running.id)).run.status).toBe("running");
    expect((await view(rt, paused.id)).run.status).toBe("paused");
    expect((await view(rt, parked.id)).run.status).toBe("parked");

    writable(h);
    rt.tick();
    must(await rt.answer(parked.id, "that"));
    must(await rt.stop(running.id));
    await settle();
    expect((await view(rt, parked.id)).run.status).toBe("succeeded");
    expect((await rt.health()).status).toBe("healthy");
  });

  it("live work while the disk fails: the lease is given at once, and the run is preempted once the disk is back", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const run = must(await rt.spawn(spawnReq("count")));
    await settle();
    readOnly(h);
    const lease = must(rt.beginInteractive({ machine: "hub" }));
    expect((await rt.health()).status).toBe("degraded");
    writable(h);
    rt.tick();
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("paused");
    expect(v.run.pauseReason).toBe("preempted");
    expect(pacer.waiting).toBe(0);
    lease.end();
    pacer.release(10);
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("succeeded");
  });

  it("a budget stop that cannot be written is retried by the pump: the run does not keep working past its envelope", async () => {
    h = harness();
    const paid = paidCalls("paid");
    const rt = await open(h, { workers: [paid.worker] });
    const run = must(await rt.spawn(spawnReq("paid", { input: { centsPerCall: 30 }, budget: { limitCents: 50 } })));
    await settle();
    paid.finishCall(); // 30 cents, recorded
    await settle();
    readOnly(h);
    paid.finishCall(); // 60 cents: past the envelope, and the write fails
    await settle();
    expect(paid.inFlight).toBe(0); // no third call while it should be stopped
    writable(h);
    rt.tick();
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
    expect(v.spentCents).toBe(60);
    expect((await rt.health()).status).toBe("healthy");
  });
});

describe("an abandoned call keeps its slot while it drains (finding 2)", () => {
  it("pause then resume on a one-run seat: never two calls of run() in flight at once (the reviewer's repro)", async () => {
    h = harness();
    const p = paidCalls("paid", { seat: {} });
    const rt = await open(h, { workers: [p.worker], seats: [{ id: "s1", provider: "x", machine: "hub", maxConcurrent: 1 }] });
    const run = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    expect(p.inFlight).toBe(1);
    must(await rt.pause(run.id));
    must(await rt.resume(run.id));
    await settle();
    expect(p.inFlight).toBe(1);
    // The run waits for its own abandoned call first (fourth review), the seat after.
    expect(must(await rt.get(run.id)).doing).toMatch(/previous call/);
    let maxInFlight = p.inFlight;
    for (let i = 0; i < 3; i++) {
      p.finishCall();
      await settle();
      maxInFlight = Math.max(maxInFlight, p.inFlight);
    }
    expect(maxInFlight).toBe(1);
    expect(p.state.started).toBe(4);
    expect((await view(rt, run.id)).spentCents).toBe(90);
    must(await rt.stop(run.id));
    p.finishCall();
    await settle();
  });

  it("the slot is held at most abortDrainMs when the abandoned call never ends (the run itself waits for its call)", async () => {
    h = harness();
    const p = paidCalls("paid", { seat: {} });
    const rt = await open(h, { workers: [p.worker], seats: [{ id: "s1", provider: "x", machine: "hub", maxConcurrent: 1 }], abortDrainMs: 30 });
    const run = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    must(await rt.pause(run.id));
    must(await rt.resume(run.id));
    await settle();
    expect(p.state.started).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    await settle();
    // The hung call gave the seat up after 30 ms: another run takes it. The
    // paused-and-resumed run does not: its own call has not ended.
    const other = must(await rt.spawn(spawnReq("paid", { budget: { limitCents: 1000 } })));
    await settle();
    expect(p.state.started).toBe(2);
    expect((await view(rt, other.id)).run.status).toBe("running");
    expect((await view(rt, run.id)).run.status).toBe("queued");
    must(await rt.stop(run.id));
    must(await rt.stop(other.id));
    while (p.finishCall()) await settle();
  });
});

describe("a handoff is taken by its sequence number, not its kind (finding 3)", () => {
  it("a slow handler finishing an older parked handoff does not mark the newer one taken", async () => {
    h = harness();
    const asker = worker("asker", async function* (ctx) {
      if (ctx.answers.length < 2) {
        yield { type: "park", question: `question ${ctx.answers.length + 1}` };
        return;
      }
      yield { type: "result", summary: "ok" };
    });
    const rt = await open(h, { workers: [asker], handoffRetry: { attempts: 1, baseMs: 1000 } });
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    const sub = must(rt.onHandoff(SESSION, ["personal"], async () => {
      calls++;
      if (calls === 1) return gate; // slow: takes the first parked handoff later
      throw new Error("not now"); // the second parked handoff is not taken
    }));
    const run = must(await rt.spawn(spawnReq("asker")));
    await settle();
    must(await rt.answer(run.id, "one"));
    await settle();
    expect((await view(rt, run.id)).run.parkedQuestion).toBe("question 2");
    expect(calls).toBe(1); // the bus hands a subscriber one event at a time
    releaseFirst();
    await settle();
    expect(calls).toBe(2);
    sub.unsubscribe();
    const later: AgentHandoffPayload[] = [];
    must(rt.onHandoff(SESSION, ["personal"], (p) => {
      later.push(p);
    }));
    await settle();
    expect(later).toEqual([{ runId: run.id, to: SESSION, kind: "parked", spentCents: 0 }]);
  });
});

describe("a coordinator never works a step without its slot (finding 4)", () => {
  it("a coordinator that calls awaitSubagent without awaiting it and keeps yielding waits for its slot before each step", async () => {
    h = harness();
    const pacer = new Pacer();
    let yielded = 0;
    let childId: string | undefined;
    const coord = worker("coord", async function* (ctx) {
      const c = await ctx.spawnSubagent({ key: "kid", worker: "count", goal: "kid", input: { total: 2 }, budget: { limitCents: 10 } });
      if (!c.ok) throw c.error;
      childId = c.value.id;
      const pending = ctx.awaitSubagent(c.value.id); // gives the slot up, not awaited
      for (let i = 1; i <= 3; i++) {
        yielded = i;
        yield { type: "progress", note: `p${i}` };
      }
      await pending;
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coord], machines: [{ id: "hub", maxConcurrent: 1 }] });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    await settle();
    expect(childId).toBeDefined();
    // The child has the only slot; the coordinator's first step waits for it.
    expect((await view(rt, childId!)).run.status).toBe("running");
    expect(yielded).toBe(1);
    expect((await view(rt, run.id)).run.progress).toBeUndefined();
    pacer.release(2);
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("succeeded");
    expect(yielded).toBe(3);
  });
});

describe("maxDurationSeconds counts only running time (finding 5)", () => {
  it("time queued, paused or parked does not count; time running does", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker], machines: [{ id: "hub", maxConcurrent: 1 }] });
    const blocker = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 5 }, budget: { limitCents: 100, maxDurationSeconds: 60 } })));
    await settle();
    // Queued for ten minutes behind the blocker.
    h.clock.advance(10 * 60_000);
    rt.tick();
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("queued");
    pacer.release(1);
    await settle();
    expect((await view(rt, blocker.id)).run.status).toBe("succeeded");
    expect((await view(rt, run.id)).run.status).toBe("running");
    // 40 s running, then paused for an hour.
    h.clock.advance(40_000);
    rt.tick();
    must(await rt.pause(run.id));
    h.clock.advance(3600_000);
    rt.tick();
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("paused");
    must(await rt.resume(run.id));
    await settle();
    expect((await view(rt, run.id)).run.status).toBe("running");
    // 15 s more: 55 s in all, still within.
    h.clock.advance(15_000);
    rt.tick();
    expect((await view(rt, run.id)).run.status).toBe("running");
    // 10 s more: 65 s running in all, past its minute.
    h.clock.advance(10_000);
    rt.tick();
    await settle();
    const v = await view(rt, run.id);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("timeout");
  });
});
