// Sixth PR #6 review: close() waits (bounded by abortDrainMs) for every call
// it aborted and every workspace request in flight, so the final spend of a
// run that was mid-step is written; nothing is written once close() has
// returned; a workspace provider's or worker's error text never reaches the
// run record (code and a fixed summary only); a workspace request carries no
// owner text; a run holding a workspace stays on its machine.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NovaInvalidInputError, NovaPermissionDeniedError, NovaRateLimitedError, NovaUnavailableError, NovaUpstreamError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { WorkspaceLease, WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import type { Run } from "@nova/contracts/schemas/run";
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
  for (const rt of opened.splice(0)) await rt.close();
  if (h) expect(h.bus.rejected).toEqual([]);
  if (h) rmSync(h.dir, { recursive: true, force: true });
  h = undefined;
});
const must = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw r.error;
  return r.value;
};
const record = (hh: Harness, id: string) => JSON.parse(readFileSync(join(hh.dir, "runs", `${id}.json`), "utf8")) as { run: Run; workspace?: WorkspaceLease; checkpointSeq?: number };
const realTime = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A provider whose first acquire waits for the test; later ones answer at once (idempotent per run). */
function slowFirstAcquire() {
  let resolveFirst: (() => void) | undefined;
  let n = 0;
  const leases = new Map<string, WorkspaceLease>();
  const released: string[] = [];
  const lease = (runId: string) => {
    let l = leases.get(runId);
    if (!l) leases.set(runId, (l = { ref: `ws-${runId}`, path: `/tmp/x/${runId}` }));
    return l;
  };
  const ws: WorkspaceProviderPort = {
    acquire: async (req) => {
      n++;
      if (n === 1) return new Promise<Result<WorkspaceLease>>((res) => { resolveFirst = () => res(ok(lease(req.runId))); });
      return ok(lease(req.runId));
    },
    release: async (ref) => {
      released.push(ref);
      return ok(undefined);
    },
    health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
  };
  return { ws, released, resolve: () => resolveFirst?.(), get pending() { return resolveFirst !== undefined; } };
}

describe("review 6: close() keeps the final spend of runs that are mid-step", () => {
  it("the final spend an aborted in-flight call reports promptly is written (the review repro)", async () => {
    h = harness({ seats: [{ id: "s1", provider: "p", machine: "hub" }] });
    const w = fakeSeatWorker();
    const rt = await h.open({ workers: [w], abortDrainMs: 2000 });
    const run = must(await rt.spawn(spawnReq(w.id, { input: { calls: 2, callMs: 60_000 } })));
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("running");
    await rt.close();
    expect(record(h, run.id).run.budget.spentCents).toBe(1);
    const rt2 = await open(h, { workers: [w] });
    expect(must(await rt2.get(run.id)).run.budget.spentCents).toBe(1);
    expect(h.log.some((l) => l.includes("after-close"))).toBe(false);
  });

  it("a late answer within abortDrainMs is charged before close() returns (a call that does not stop on abort)", async () => {
    h = harness();
    const paid = paidCalls("llm");
    const rt = await h.open({ workers: [paid.worker], abortDrainMs: 2000 });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    expect(paid.inFlight).toBe(1);
    setTimeout(() => paid.finishCall(), 30);
    await rt.close();
    expect(record(h, run.id).run.budget.spentCents).toBe(30);
  });

  it("spend reported in a second step after the abort is charged too", async () => {
    h = harness();
    const w = worker("two", async function* (ctx) {
      await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
      yield { type: "spend", spentCents: 1 };
      await realTime(20);
      yield { type: "spend", spentCents: 2 };
    });
    const rt = await h.open({ workers: [w], abortDrainMs: 2000 });
    const run = must(await rt.spawn(spawnReq("two")));
    await settle();
    await rt.close();
    expect(record(h, run.id).run.budget.spentCents).toBe(3);
  });

  it("close() is bounded: spend arriving after abortDrainMs is not written", async () => {
    h = harness();
    const paid = paidCalls("llm");
    const rt = await h.open({ workers: [paid.worker], abortDrainMs: 40 });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    const t0 = Date.now();
    await rt.close();
    expect(Date.now() - t0).toBeLessThan(1000);
    paid.finishCall();
    await settle();
    expect(record(h, run.id).run.budget.spentCents).toBe(0);
    expect(h.log.some((l) => l.includes(run.id) && l.includes("after-close"))).toBe(true);
  });
});

describe("review 6: a stale runtime never writes after close()", () => {
  it("a workspace request that answers after close() writes nothing (the review repro)", async () => {
    h = harness();
    const slow = slowFirstAcquire();
    const pacer = new Pacer();
    const c = counter("cnt", pacer, { workspace: true });
    const rt = await h.open({ workers: [c.worker], workspaces: slow.ws, abortDrainMs: 30 });
    const run = must(await rt.spawn(spawnReq("cnt", { input: { total: 3, centsPerStep: 5 } })));
    await settle();
    expect(slow.pending).toBe(true);
    await rt.close();
    const rt2 = await open(h, { workers: [c.worker], workspaces: slow.ws });
    await settle();
    pacer.release(2);
    await settle();
    const before = record(h, run.id);
    expect(before.run.budget.spentCents).toBe(10);
    slow.resolve(); // the old runtime's request answers now
    await settle();
    expect(record(h, run.id)).toEqual(before);
    // The run is still runnable: its lease is the next runtime's (acquire is idempotent per run), never released under it.
    expect(slow.released).toEqual([]);
    pacer.release(1);
    await settle();
    expect(must(await rt2.get(run.id)).run.status).toBe("succeeded");
  });

  it("close() waits for a workspace request in flight; a lease it returns in time is recorded", async () => {
    h = harness();
    const slow = slowFirstAcquire();
    const pacer = new Pacer();
    const c = counter("cnt", pacer, { workspace: true });
    const rt = await h.open({ workers: [c.worker], workspaces: slow.ws, abortDrainMs: 2000 });
    const run = must(await rt.spawn(spawnReq("cnt")));
    await settle();
    setTimeout(() => slow.resolve(), 30);
    await rt.close();
    expect(record(h, run.id).workspace).toEqual({ ref: `ws-${run.id}`, path: `/tmp/x/${run.id}` });
    expect(slow.released).toEqual([]);
  });

  it("a lease that answers after close() for a run that had finished is released (nobody else will)", async () => {
    h = harness();
    const slow = slowFirstAcquire();
    const pacer = new Pacer();
    const c = counter("cnt", pacer, { workspace: true });
    const rt = await h.open({ workers: [c.worker], workspaces: slow.ws, abortDrainMs: 20 });
    const run = must(await rt.spawn(spawnReq("cnt")));
    await settle();
    must(await rt.stop(run.id));
    await rt.close();
    const before = record(h, run.id);
    expect(before.run.status).toBe("cancelled");
    slow.resolve();
    await settle();
    expect(record(h, run.id)).toEqual(before);
    expect(slow.released).toEqual([`ws-${run.id}`]);
  });

  it("nothing at all is written after close(): no record, no checkpoint", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("cnt", pacer);
    const rt = await h.open({ workers: [c.worker], abortDrainMs: 10 });
    const run = must(await rt.spawn(spawnReq("cnt", { input: { total: 3 } })));
    await settle();
    await rt.close();
    const before = record(h, run.id);
    // Every public entry point after close() refuses or writes nothing.
    expect((await rt.pause(run.id)).ok).toBe(false);
    expect((await rt.stop(run.id)).ok).toBe(false);
    expect((await rt.spawn(spawnReq("cnt"))).ok).toBe(false);
    rt.tick();
    await settle();
    expect(record(h, run.id)).toEqual(before);
  });
});

describe("review 6: no provider or worker error text reaches the run record", () => {
  const SECRET = "owner-secret-goal /home/jeremy/private.txt";
  const leak = (v: unknown) => JSON.stringify(v).includes("owner-secret") || JSON.stringify(v).includes("private.txt");

  it("a workspace provider's error keeps its code and a fixed summary", async () => {
    h = harness();
    const ws: WorkspaceProviderPort = {
      acquire: async () => err(new NovaUnavailableError(`git failed: ${SECRET}`)),
      release: async () => ok(undefined),
      health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
    };
    const rt = await open(h, { workers: [worker("w", async function* () { yield { type: "result", summary: "x" }; }, { workspace: true })], workspaces: ws });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("unavailable");
    expect(v.error?.retryable).toBe(true);
    expect(leak(v)).toBe(false);
    expect(leak(record(h, run.id))).toBe(false);
    expect(leak(must(await rt.list()))).toBe(false);
  });

  it("a workspace provider's upstream error drops its summary and service", async () => {
    h = harness();
    const ws: WorkspaceProviderPort = {
      acquire: async () => err(new NovaUpstreamError(SECRET, { service: "git", status: 128, summary: SECRET })),
      release: async () => ok(undefined),
      health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
    };
    const rt = await open(h, { workers: [worker("w", async function* () { yield { type: "result", summary: "x" }; }, { workspace: true })], workspaces: ws });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.error?.code).toBe("upstream-error");
    expect(v.error?.details).toEqual({ cause: { service: "workspace-provider", status: 128 } });
    expect(leak(v)).toBe(false);
  });

  it("a NovaError a worker throws keeps its code, not its words", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "progress", note: "starting" };
      throw new NovaInvalidInputError(SECRET, [{ path: "/x", message: SECRET }]);
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("invalid-input");
    expect(leak(v)).toBe(false);
    expect(leak(record(h, run.id))).toBe(false);
  });

  it("a NovaError a worker yields as a fail step keeps its code and its fixed-set fields only", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "fail", error: new NovaPermissionDeniedError(SECRET, { reason: "namespace", namespace: "owner-secret" }) };
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.error?.code).toBe("permission-denied");
    expect(v.error?.details).toEqual({ reason: "namespace" });
    expect(leak(v)).toBe(false);
  });

  it("a worker's upstream error loses its own summary (not from a fixed set)", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "fail", error: new NovaUpstreamError(SECRET, { service: "anthropic", status: 529, summary: SECRET }) };
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.error?.details).toEqual({ cause: { service: "agent-worker", status: 529 } });
    expect(leak(v)).toBe(false);
  });

  it("a raw exception keeps its class name only (review 4)", async () => {
    h = harness();
    const w = worker("w", async function* () {
      yield { type: "progress", note: "x" };
      throw new TypeError(SECRET);
    });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.error?.details).toEqual({ cause: { service: "agent-worker", summary: "TypeError" } });
    expect(leak(v)).toBe(false);
  });

  it("a usage-limit error still rests the seat for the time it gave", async () => {
    h = harness({ seats: [{ id: "s1", provider: "p", machine: "hub" }] });
    const w = worker("w", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "fail", error: new NovaRateLimitedError(SECRET, 60_000) };
        return;
      }
      yield { type: "result", summary: "ok" };
    }, { seat: {} });
    const rt = await open(h, { workers: [w] });
    const run = must(await rt.spawn(spawnReq("w")));
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("parked");
    must(await rt.answer(run.id, "go"));
    h.clock.advance(59_000);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("queued");
    h.clock.advance(2_000);
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("succeeded");
  });
});

describe("review 6: workspace requests and machines", () => {
  it("a workspace request names the run, never the owner's goal", async () => {
    h = harness();
    const ws = new FakeWorkspaces();
    const rt = await open(h, { workers: [worker("w", async function* () { yield { type: "result", summary: "x" }; }, { workspace: true })], workspaces: ws });
    const run = must(await rt.spawn(spawnReq("w", { goal: "fix my secret project" })));
    await settle();
    expect(ws.requests.map((r) => r.purpose)).toEqual([`agent run ${run.id}`]);
  });

  it("a run holding a workspace stays on its machine: a usage limit moves it only to a seat on the same machine", async () => {
    h = harness();
    const seen: string[] = [];
    const llm = worker("llm", async function* (ctx) {
      seen.push(`${ctx.seat?.id}@${ctx.workspace?.ref}`);
      if (ctx.seat?.id === "a1") {
        yield { type: "fail", error: new NovaRateLimitedError("usage limit", 60_000) };
        return;
      }
      yield { type: "result", summary: `on ${ctx.seat?.id}` };
    }, { seat: {}, workspace: true });
    const ws = new FakeWorkspaces();
    const rt = await open(h, {
      workers: [llm],
      workspaces: ws,
      machines: [{ id: "hub", maxConcurrent: 4 }, { id: "dell", maxConcurrent: 4 }],
      seats: [
        { id: "a1", provider: "p", machine: "hub" },
        { id: "b1", provider: "p", machine: "dell" },
        { id: "a2", provider: "p", machine: "hub" },
      ],
    });
    const run = must(await rt.spawn(spawnReq("llm", { seat: "a1" })));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.run.summary).toBe("on a2");
    expect(v.run.machine).toBe("hub");
    expect(seen).toEqual([`a1@ws-${run.id}`, `a2@ws-${run.id}`]);
  });

  it("with no other seat on its machine it parks; answered, it waits for a seat on its machine, never one elsewhere", async () => {
    h = harness();
    const seen: string[] = [];
    const llm = worker("llm", async function* (ctx) {
      seen.push(ctx.seat!.id);
      if (ctx.answers.length === 0) {
        yield { type: "fail", error: new NovaRateLimitedError("usage limit", 60_000) };
        return;
      }
      yield { type: "result", summary: `on ${ctx.seat?.id}` };
    }, { seat: {}, workspace: true });
    const rt = await open(h, {
      workers: [llm],
      workspaces: new FakeWorkspaces(),
      machines: [{ id: "hub", maxConcurrent: 4 }, { id: "dell", maxConcurrent: 4 }],
      seats: [
        { id: "a1", provider: "p", machine: "hub" },
        { id: "b1", provider: "p", machine: "dell" },
      ],
    });
    const run = must(await rt.spawn(spawnReq("llm", { seat: "a1" })));
    await settle();
    expect(must(await rt.get(run.id)).run.status).toBe("parked");
    must(await rt.answer(run.id, "go on"));
    await settle();
    const waiting = must(await rt.get(run.id));
    expect(waiting.run.status).toBe("queued");
    h.clock.advance(61_000);
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.summary).toBe("on a1");
    expect(v.run.machine).toBe("hub");
    expect(seen).toEqual(["a1", "a1"]);
  });
});
