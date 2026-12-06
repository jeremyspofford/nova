// Crash injection (second PR #6 review, findings 3 and 4). Every file the
// runtime writes lands with one rename (run-files.ts writeJsonAtomic). This
// file wraps node:fs renameSync so that after EVERY rename into the data
// directory the whole directory is copied: each copy is exactly what a
// SIGKILL right after that write would leave on disk. Then a fresh runtime
// is opened over each copy and the work run to the end, and the books must
// balance: no spend lost, none doubled, no subagent spawned twice.

import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorker } from "@nova/contracts/ports/agent-worker.port";
import { AgentRuntime } from "@nova/core/agents/runtime";
import { validateRun } from "@nova/shared/run-validator";
import { CheckedBus, counter, FakeClock, harness, Pacer, settle, spawnReq, worker } from "./support.ts";
import { validateEvent } from "@nova/shared/event-validator";

const hook: { dir?: string | undefined; snaps: string[]; base?: string | undefined } = { snaps: [] };

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const renameSync = (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
    real.renameSync(from, to);
    if (hook.dir && hook.base && String(to).startsWith(hook.dir)) {
      const snap = join(hook.base, `snap-${String(hook.snaps.length).padStart(4, "0")}`);
      real.cpSync(hook.dir, snap, { recursive: true });
      hook.snaps.push(snap);
    }
  };
  return { ...real, renameSync, default: { ...real, renameSync } };
});

const must = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw r.error;
  return r.value;
};

afterEach(() => {
  if (hook.base) rmSync(hook.base, { recursive: true, force: true });
  hook.dir = undefined;
  hook.base = undefined;
  hook.snaps = [];
});

/** Opens a runtime over a crash copy, runs everything to the end, returns the runs. */
async function recover(dir: string, workers: AgentWorker[], release: Pacer) {
  const bus = new CheckedBus({ validate: validateEvent, onHandlerError: () => {} });
  const rt = await AgentRuntime.open({
    dataDir: dir, bus, workers, machines: [{ id: "hub", maxConcurrent: 8 }], clock: new FakeClock(), validateRun,
    pacing: { dailyBackgroundCents: 1_000_000 },
  });
  release.release(10_000);
  for (let i = 0; i < 50; i++) {
    await settle(10);
    const all = must(await rt.list());
    if (all.every((v) => ["succeeded", "failed", "cancelled"].includes(v.run.status))) break;
  }
  const runs = must(await rt.list());
  await rt.close();
  expect(bus.rejected).toEqual([]);
  return runs;
}

describe("a crash after any write loses no spend and doubles none (finding 3)", () => {
  it("a counting worker: every crash point recovers to exactly its total spend", async () => {
    const h = harness();
    hook.base = mkdtempSync(join(tmpdir(), "nova-crash-"));
    hook.dir = h.dir;
    const pacer = new Pacer();
    const rt = await h.open({ workers: [counter("count", pacer).worker], pacing: { dailyBackgroundCents: 1_000_000 } });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 5, centsPerStep: 3 }, budget: { limitCents: 100 } })));
    pacer.release(5);
    await settle(50);
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    await rt.close();
    hook.dir = undefined;
    const snaps = [...hook.snaps];
    expect(snaps.length).toBeGreaterThan(10);

    for (const snap of snaps) {
      const p = new Pacer();
      const runs = await recover(snap, [counter("count", p).worker], p);
      if (runs.length === 0) continue; // crashed before the spawn was recorded
      expect(runs.map((v) => [v.run.status, v.spentCents]), snap).toEqual([["succeeded", 15]]);
    }
    rmSync(h.dir, { recursive: true, force: true });
  });
});

describe("a coordinator's subagents are not spawned twice across a crash (finding 4)", () => {
  it("keyed spawns: every crash point recovers to the same three subagents, each charged once", async () => {
    const h = harness();
    hook.base = mkdtempSync(join(tmpdir(), "nova-crash-"));
    hook.dir = h.dir;
    const coordWorker = (): AgentWorker =>
      worker("coord", async function* (ctx) {
        const cp = (ctx.checkpoint ?? {}) as { kids?: string[] };
        let kids = cp.kids;
        if (!kids) {
          kids = [];
          for (let i = 0; i < 3; i++) {
            kids.push(must(await ctx.spawnSubagent({ key: `part-${i}`, worker: "count", goal: `part ${i}`, input: { total: 2, centsPerStep: 2 }, budget: { limitCents: 10 } })).id);
          }
          yield { type: "checkpoint", state: { kids } };
        }
        for (const k of kids) must(await ctx.awaitSubagent(k));
        yield { type: "result", summary: "all parts done", spentCents: 1 };
      });
    const pacer = new Pacer();
    const rt = await h.open({ workers: [counter("count", pacer).worker, coordWorker()], pacing: { dailyBackgroundCents: 1_000_000 } });
    const run = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 100 } })));
    for (let i = 0; i < 10; i++) {
      pacer.release(1);
      await settle(10);
    }
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
    await rt.close();
    hook.dir = undefined;
    const snaps = [...hook.snaps];

    for (const snap of snaps) {
      const p = new Pacer();
      const runs = await recover(snap, [counter("count", p).worker, coordWorker()], p);
      if (runs.length === 0) continue;
      const subs = runs.filter((v) => v.run.kind === "subagent");
      const coord = runs.find((v) => v.run.kind === "worker")!;
      expect(subs.length, snap).toBe(3);
      expect(subs.map((v) => [v.run.status, v.spentCents]), snap).toEqual([["succeeded", 4], ["succeeded", 4], ["succeeded", 4]]);
      expect([coord.run.status, coord.spentCents], snap).toEqual(["succeeded", 13]);
    }
    expect(readdirSync(hook.base!).length).toBe(snaps.length);
    rmSync(h.dir, { recursive: true, force: true });
  });
});
