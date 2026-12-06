// Fifth PR #6 review: a coordinator fanning out with Promise.all never
// deadlocks on its own slot, a finished run's workspace is released (once
// its last call has ended, also after a crash, before retention deletes it),
// the runtime never writes a run record it would refuse to read, a checkpoint
// state that is not JSON fails the run (not the disk), a run failed by the
// runtime still ends its worker's call, late spend after close() is not
// written, and the dev demo worker's summary holds no absolute path.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { Run } from "@nova/contracts/schemas/run";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { countFilesWorker } from "@nova/core/hub/composition-root/count-files-worker.dev";
import { validateRun } from "@nova/shared/run-validator";
import { counter, FakeWorkspaces, harness, Pacer, paidCalls, settle, spawnReq, worker, type Harness } from "./support.ts";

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
const record = (hh: Harness, id: string) => JSON.parse(readFileSync(join(hh.dir, "runs", `${id}.json`), "utf8")) as { run: Run; workspaceReleased?: boolean };
const DAY = 24 * 3600_000;

describe("review 5: a coordinator fanning out with Promise.all", () => {
  const fanOut = () =>
    worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "sub", goal: "a", budget: { limitCents: 10 }, input: { total: 1 }, key: "a" }));
      const b = must(await ctx.spawnSubagent({ worker: "sub", goal: "b", budget: { limitCents: 10 }, input: { total: 1 }, key: "b" }));
      const outs = await Promise.all([ctx.awaitSubagent(a.id), ctx.awaitSubagent(b.id)]);
      yield { type: "result", summary: `got ${outs.filter((o) => o.ok).length}` };
    });

  it("finishes on a one-slot machine (the review repro)", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("sub", pacer).worker, fanOut()] });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    for (let i = 0; i < 10; i++) {
      pacer.release(1);
      await settle();
      h.clock.advance(31_000);
      await settle();
    }
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.run.summary).toBe("got 2");
  });

  it("finishes after a restart in the middle of the fan-out", async () => {
    h = harness({ machines: [{ id: "hub", maxConcurrent: 1 }] });
    const pacer = new Pacer();
    const rt1 = await h.open({ workers: [counter("sub", pacer).worker, fanOut()] });
    const run = must(await rt1.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    // a finishes, b is still to go.
    for (let i = 0; i < 20 && (must(await rt1.list({ statuses: ["succeeded"] })).length === 0); i++) {
      pacer.release(1);
      await settle();
    }
    expect(must(await rt1.list({ statuses: ["succeeded"] })).map((v) => v.run.goal)).toEqual(["a"]);
    await rt1.close();
    const pacer2 = new Pacer();
    const rt2 = await open(h, { workers: [counter("sub", pacer2).worker, fanOut()] });
    for (let i = 0; i < 10; i++) {
      pacer2.release(1);
      await settle();
      h.clock.advance(31_000);
      await settle();
    }
    expect(must(await rt2.get(run.id)).run.status).toBe("succeeded");
  });
});

describe("review 5: run records always fit the schema", () => {
  it("an empty progress note with a long goal leaves a record that is read back at restart", async () => {
    h = harness();
    const w = worker("p", async function* () {
      yield { type: "progress", note: "" };
      await new Promise(() => {});
    });
    // The worker never answers its abort: close() waits abortDrainMs for it.
    const rt = await h.open({ workers: [w], abortDrainMs: 20 });
    const run = must(await rt.spawn(spawnReq("p", { goal: "g".repeat(1500) })));
    await settle();
    expect(must(await rt.get(run.id)).run.progress).toBe("g".repeat(1024));
    await rt.close();
    const rt2 = await open(h, { workers: [w] });
    expect([...rt2.unreadable]).toEqual([]);
    expect((await rt2.get(run.id)).ok).toBe(true);
  });

  it("a record that fails the schema is never written: the run fails with invalid-input, the disk is not blamed, and the worker's call ends", async () => {
    // A validator stricter than the schema stands in for a runtime bug that
    // builds a record the schema refuses.
    const strict = (input: unknown) => ((input as Run).progress === "poison" ? err(new NovaInvalidInputError("poisoned")) : validateRun(input));
    h = harness({ validateRun: strict });
    let ended = 0;
    let starts = 0;
    const w = worker("p", async function* (ctx) {
      starts++;
      try {
        yield { type: "progress", note: "poison", spentCents: 2 };
        if (ctx.signal.aborted) return;
        await new Promise(() => {});
      } finally {
        ended++;
      }
    });
    const rt = await h.open({ workers: [w] });
    const run = must(await rt.spawn(spawnReq("p")));
    for (let i = 0; i < 4; i++) {
      await settle();
      h.clock.advance(31_000);
    }
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("invalid-input");
    expect(v.spentCents).toBe(2);
    expect(starts).toBe(1);
    expect(ended).toBe(1);
    expect((await rt.health()).status).toBe("healthy");
    expect(h.log.some((l) => l.includes("poison"))).toBe(false);
    await rt.close();
    const rt2 = await open(h, { workers: [w], validateRun });
    expect([...rt2.unreadable]).toEqual([]);
    expect(must(await rt2.get(run.id)).run.status).toBe("failed");
  });

  it("a checkpoint state that is not JSON fails the run with invalid-input, not the disk", async () => {
    h = harness();
    let starts = 0;
    const w = worker("bad", async function* () {
      starts++;
      const s: Record<string, unknown> = {};
      s.self = s;
      yield { type: "checkpoint", state: s as never, spentCents: 1 };
      await new Promise(() => {});
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("bad", { budget: { limitCents: 5 } })));
    for (let i = 0; i < 8; i++) {
      await settle();
      h.clock.advance(31_000);
      await settle();
    }
    const v = must(await rt.get(run.id));
    expect(starts).toBe(1);
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("invalid-input");
    expect(v.spentCents).toBe(1);
    expect((await rt.health()).status).toBe("healthy");
    expect(h.log.filter((l) => /health is degraded/.test(l))).toEqual([]);
  });
});

describe("review 5: workspaces are released", () => {
  it("a finished workspace run releases its workspace, before retention deletes it (the review repro)", async () => {
    const ws = new FakeWorkspaces();
    h = harness({ workspaces: ws });
    const pacer = new Pacer();
    const c = counter("cw", pacer, { workspace: true });
    const rt = await open(h, { workers: [c.worker] });
    const run = must(await rt.spawn(spawnReq("cw", { input: { total: 1 } })));
    await settle();
    pacer.release(1);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect(ws.released).toEqual([`ws-${run.id}`]);
    expect(record(h, run.id).workspaceReleased).toBe(true);
    h.clock.advance(31 * DAY);
    await settle();
    expect((await rt.get(run.id)).ok).toBe(false);
    expect(ws.released).toEqual([`ws-${run.id}`]);
  });

  it("a stopped run keeps its workspace until its abandoned call has really ended", async () => {
    const ws = new FakeWorkspaces();
    h = harness({ workspaces: ws });
    const paid = paidCalls("pw", { workspace: true });
    const rt = await open(h, { workers: [paid.worker], abortDrainMs: 10 });
    const run = must(await rt.spawn(spawnReq("pw")));
    await settle();
    expect(paid.inFlight).toBe(1);
    must(await rt.stop(run.id));
    await new Promise((r) => setTimeout(r, 30)); // past the drain time
    rt.tick();
    await settle();
    expect(ws.released).toEqual([]);
    paid.finishCall();
    await settle();
    expect(ws.released).toEqual([`ws-${run.id}`]);
    expect(must(await rt.get(run.id)).spentCents).toBe(30);
  });

  it("a release that fails degrades health and is retried; retention waits for it", async () => {
    const ws = new FakeWorkspaces();
    ws.releaseDown = true;
    h = harness({ workspaces: ws });
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("cw", pacer, { workspace: true }).worker] });
    const run = must(await rt.spawn(spawnReq("cw", { input: { total: 1 } })));
    await settle();
    pacer.release(1);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    expect(ws.releaseCalls).toBe(1);
    expect((await rt.health()).status).toBe("degraded");
    h.clock.advance(31 * DAY);
    await settle();
    expect(ws.releaseCalls).toBeGreaterThan(1);
    expect((await rt.get(run.id)).ok).toBe(true); // not deleted while its workspace is held
    ws.releaseDown = false;
    rt.tick();
    await settle();
    expect(ws.released).toEqual([`ws-${run.id}`]);
    rt.tick();
    await settle();
    expect((await rt.get(run.id)).ok).toBe(false);
    expect((await rt.health()).status).toBe("healthy");
  });

  it("a release a crash cut short is done at the next open", async () => {
    const ws = new FakeWorkspaces();
    ws.releaseDown = true;
    h = harness({ workspaces: ws });
    const pacer = new Pacer();
    const rt1 = await h.open({ workers: [counter("cw", pacer, { workspace: true }).worker] });
    const run = must(await rt1.spawn(spawnReq("cw", { input: { total: 1 } })));
    await settle();
    pacer.release(1);
    await settle();
    await rt1.close();
    expect(ws.released).toEqual([]);
    ws.releaseDown = false;
    const rt2 = await open(h, { workers: [counter("cw", new Pacer(), { workspace: true }).worker] });
    await settle();
    expect(ws.released).toEqual([`ws-${run.id}`]);
    expect(record(h, run.id).workspaceReleased).toBe(true);
    expect((await rt2.health()).status).toBe("healthy");
  });
});

describe("review 5: after close()", () => {
  it("late spend from an abandoned call is not written once close() has returned", async () => {
    h = harness();
    const paid = paidCalls("llm");
    const rt = await h.open({ workers: [paid.worker], abortDrainMs: 10 });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    must(await rt.pause(run.id)); // abandoned with its call in flight
    await rt.close();
    paid.finishCall(); // ...which reports 30 cents after close()
    await settle();
    expect(record(h, run.id).run.budget.spentCents).toBe(0);
    expect(h.log.some((l) => l.includes(run.id) && l.includes("after-close"))).toBe(true);
  });
});

describe("review 5: the dev demo worker", () => {
  it("puts no absolute path in its summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nova-count-files-"));
    try {
      writeFileSync(join(dir, "a.txt"), "alpha");
      const ctx = { input: { dir, stepMs: 1 }, signal: new AbortController().signal, answers: [] } as unknown as WorkContext;
      const steps: WorkStep[] = [];
      for await (const s of countFilesWorker.run(ctx)) steps.push(s);
      const last = steps.at(-1)!;
      expect(last.type).toBe("result");
      for (const s of steps) expect(JSON.stringify(s)).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
