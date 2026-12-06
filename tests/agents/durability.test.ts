// What the runtime keeps across crashes, what it logs and what it forgets
// (PR #6 review, findings 7, 8 and 9):
// - handoffs are delivered at least once: one not yet taken by an onHandoff
//   handler is handed over again when a handler for it subscribes, also after
//   a crash, and also for runs that finished while the runtime was opening;
// - spend is written once, in the run record: the day's background spend and
//   a coordinator's share of its subagents' spend are rebuilt from the run
//   records, so a crash between two writes cannot lose or double it;
// - finished runs older than the retention window are deleted with their files;
// - the log carries run ids, statuses and codes, never owner text.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentHandoffPayload } from "@nova/contracts/events/base-events";
import { NovaUpstreamError } from "@nova/contracts/errors/errors";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, harness, Pacer, SESSION, settle, spawnReq, worker, type Harness } from "./support.ts";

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
const DAY = 24 * 3600_000;

function collect(rt: AgentRuntime, fail = false): AgentHandoffPayload[] {
  const got: AgentHandoffPayload[] = [];
  must(rt.onHandoff(SESSION, ["personal"], (p) => {
    got.push(p);
    if (fail) throw new Error("the session could not take it");
  }));
  return got;
}

describe("handoffs are delivered at least once", () => {
  it("a crash after the final save but before delivery: the next runtime hands it over when the session subscribes", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt1 = await open(h, { workers: [counter("count", pacer).worker] });
    const got1: AgentHandoffPayload[] = [];
    const sub = must(rt1.onHandoff(SESSION, ["personal"], (p) => { got1.push(p); }));
    const run = must(await rt1.spawn(spawnReq("count")));
    must(await rt1.stop(run.id)); // final state saved...
    sub.unsubscribe(); // ...and the process dies before the event reaches the session
    await settle();
    await rt1.close();
    expect(got1).toEqual([]);

    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const got2 = collect(rt2);
    await settle();
    expect(got2).toEqual([{ runId: run.id, to: SESSION, kind: "finished", status: "cancelled", spentCents: 0 }]);
    await rt2.close();

    // Taken once: not handed over again.
    const rt3 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const got3 = collect(rt3);
    await settle();
    expect(got3).toEqual([]);
  });

  it("a run that finishes while the runtime opens is handed over to a handler that subscribes after open()", async () => {
    h = harness();
    const pacer = new Pacer();
    // No housekeeping tick in this runtime's life: the time cap is first checked at the next open.
    const rt1 = await open(h, { workers: [counter("count", pacer).worker], tickMs: 3600_000 });
    const run = must(await rt1.spawn(spawnReq("count", { budget: { limitCents: 10, maxDurationSeconds: 60 } })));
    await settle();
    h.clock.advance(61_000); // running for 61 s ...
    pacer.release(1); // ... and a step records that
    await settle();
    await rt1.close();
    h.clock.advance(120_000); // the hub is down: that time does not count, the 61 s do
    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    expect(must(await rt2.get(run.id)).run.status).toBe("failed"); // timed out during open()
    const got = collect(rt2);
    await settle();
    expect(got).toEqual([{ runId: run.id, to: SESSION, kind: "finished", status: "failed", spentCents: 1, error: { code: "timeout", retryable: true } }]);
  });

  it("a handler that throws has not taken the handoff: it comes again on the next subscription", async () => {
    h = harness();
    const asker = worker("asker", async function* () {
      yield { type: "park", question: "Which one?" };
    });
    const rt1 = await open(h, { workers: [asker] });
    const failed = collect(rt1, true);
    const run = must(await rt1.spawn(spawnReq("asker")));
    await settle();
    expect(failed).toHaveLength(1);
    await rt1.close();
    const rt2 = await open(h, { workers: [asker] });
    const got = collect(rt2);
    await settle();
    expect(got).toEqual([{ runId: run.id, to: SESSION, kind: "parked", spentCents: 0 }]);
  });

  it("a delivered handoff is not repeated, and an answered question's handoff is not replayed", async () => {
    h = harness();
    const asker = worker("asker", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "park", question: "Which one?" };
        return;
      }
      yield { type: "result", summary: "ok" };
    });
    const rt1 = await open(h, { workers: [asker] });
    const run = must(await rt1.spawn(spawnReq("asker")));
    await settle(); // parked, nobody listening
    must(await rt1.answer(run.id, "that one"));
    const got1 = collect(rt1);
    await settle();
    expect(got1).toEqual([{ runId: run.id, to: SESSION, kind: "finished", status: "succeeded", spentCents: 0 }]);
    await rt1.close();
    const rt2 = await open(h, { workers: [asker] });
    const got2 = collect(rt2);
    await settle();
    expect(got2).toEqual([]);
  });
});

describe("spend is written once, in the run record", () => {
  it("the day's background spend is rebuilt from the run records after a restart", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 5 } });
    const pacer = new Pacer();
    const rt1 = await open(h, { workers: [counter("count", pacer).worker] });
    must(await rt1.spawn(spawnReq("count", { input: { total: 1, centsPerStep: 5 } })));
    pacer.release(1);
    await settle();
    await rt1.close();
    expect(existsSync(join(h.dir, "pacing.json"))).toBe(false); // no second file to fall out of step with
    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const next = must(await rt2.spawn(spawnReq("count")));
    expect(next.status).toBe("queued");
    expect(must(await rt2.get(next.id)).doing).toMatch(/daily background budget/);
    h.clock.advance(DAY);
    await settle();
    expect(must(await rt2.get(next.id)).run.status).toBe("running");
  });

  it("a crash between a subagent's final save and its coordinator's: the coordinator's share is replayed once at open", async () => {
    h = harness();
    const pacer = new Pacer();
    let childId = "";
    const coord = worker("coord", async function* (ctx) {
      const child = must(await ctx.spawnSubagent({ key: "child", worker: "count", goal: "child", input: { total: 2 }, budget: { limitCents: 10 } }));
      childId = child.id;
      must(await ctx.awaitSubagent(child.id));
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "done" };
    });
    const rt1 = await open(h, { workers: [counter("count", pacer).worker, coord] });
    const parent = must(await rt1.spawn(spawnReq("coord", { budget: { limitCents: 50 } })));
    await settle();
    pacer.release(2);
    await settle();
    expect(must(await rt1.get(parent.id)).spentCents).toBe(2);
    must(await rt1.pause(parent.id)); // so the reopened runtimes do not run it again
    const firstChild = childId;
    await rt1.close();

    // Put the coordinator's file back to before the child's spend reached it.
    const path = join(h.dir, "runs", `${parent.id}.json`);
    const file = JSON.parse(readFileSync(path, "utf8")) as { run: { budget: { spentCents: number } }; childSpend?: Record<string, number> };
    file.run.budget.spentCents = 0;
    delete file.childSpend;
    writeFileSync(path, JSON.stringify(file));

    for (let i = 0; i < 2; i++) {
      const rt = await open(h, { workers: [counter("count", new Pacer()).worker, coord] });
      expect(must(await rt.get(parent.id)).spentCents).toBe(2);
      expect(must(await rt.get(firstChild)).spentCents).toBe(2);
      await rt.close();
    }
  });
});

describe("retention", () => {
  it("deletes finished runs older than the window with their run and checkpoint files; keeps newer and unfinished ones", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker], retainFinishedMs: 3 * DAY });
    const old = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    pacer.release(1);
    await settle();
    expect(must(await rt.get(old.id)).run.status).toBe("succeeded");
    h.clock.advance(2 * DAY);
    const recent = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    const unfinished = must(await rt.spawn(spawnReq("count", { input: { total: 5 } })));
    pacer.release(1);
    await settle();
    h.clock.advance(1.5 * DAY);
    rt.tick();
    expect((await rt.get(old.id)).ok).toBe(false);
    expect(existsSync(join(h.dir, "runs", `${old.id}.json`))).toBe(false);
    expect(existsSync(join(h.dir, "checkpoints", `${old.id}.json`))).toBe(false);
    expect(must(await rt.get(recent.id)).run.status).toBe("succeeded");
    expect(must(await rt.get(unfinished.id)).run.status).toBe("running");
    expect(h.log.some((l) => l.includes(`deleted ${old.id}`))).toBe(true);
  });

  it("refuses a window shorter than two days (the day's spend is rebuilt from run records)", async () => {
    h = harness();
    await expect(h.open({ retainFinishedMs: DAY })).rejects.toThrow(/retainFinishedMs/);
  });
});

describe("the log carries ids, statuses and codes, never owner text", () => {
  it("no goal, progress note, question, answer, summary or error message reaches the log", async () => {
    h = harness();
    const secret = "TOPSECRET";
    const asker = worker("asker", async function* (ctx) {
      yield { type: "progress", note: `${secret} note` };
      if (ctx.answers.length === 0) {
        yield { type: "park", question: `${secret} question?` };
        return;
      }
      yield { type: "result", summary: `${secret} summary` };
    });
    const breaker = worker("breaker", async function* () {
      yield { type: "fail", error: new NovaUpstreamError(`${secret} error`, { service: "x", summary: `${secret} cause` }) };
    });
    const thrower = worker("thrower", async function* () {
      yield { type: "spend", spentCents: 1 };
      throw new Error(`${secret} thrown`);
    });
    const rt = await open(h, { workers: [asker, breaker, thrower] });
    const a = must(await rt.spawn(spawnReq("asker", { goal: `${secret} goal a` })));
    must(await rt.spawn(spawnReq("breaker", { goal: `${secret} goal b` })));
    must(await rt.spawn(spawnReq("thrower", { goal: `${secret} goal c` })));
    await settle();
    must(await rt.answer(a.id, `${secret} answer`));
    await settle();
    await rt.close();
    writeFileSync(join(h.dir, "runs", "run-broken.json"), `{ "${secret}": `);
    await open(h, { workers: [asker, breaker, thrower] });
    expect(h.log.length).toBeGreaterThan(5);
    expect(h.log.filter((l) => l.includes(secret))).toEqual([]);
  });
});
