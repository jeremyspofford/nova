// The agent-runtime contract suite catches broken runtimes: each one here is
// the real runtime with one guarantee knocked out, the way a regression
// would, and the matching check must say so.

import { describe, expect, it } from "vitest";
import { ok } from "@nova/contracts/errors/result";
import type { AgentRuntimePort, HandoffHandler } from "@nova/contracts/ports/agent-runtime.port";
import type { AgentWorker, WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import { openCoreRuntime } from "./core-runtime.ts";
import { checkDailyCapLateSpend, checkHandoffs, checkNoStrandedRuns, checkOneCallPerRun, checkSlots, type MakeRuntime } from "./suite.ts";

/** Wraps every worker's run(); the runtime underneath is the real one. */
function withWorkers(wrap: (w: AgentWorker, rt: () => AgentRuntimePort) => AgentWorker): MakeRuntime {
  return async (c) => {
    let runtime: AgentRuntimePort | undefined;
    const rt = await openCoreRuntime(c, c.workers.map((w) => wrap(w, () => runtime!)));
    runtime = rt;
    return { runtime: rt, tick: () => rt.tick(), close: () => rt.close() };
  };
}

describe("the agent runtime contract suite fails broken runtimes", () => {
  it("a runtime that drops spend reported after a run was abandoned", async () => {
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => (async function* (): AsyncGenerator<WorkStep> {
        for await (const step of w.run(ctx)) if (!ctx.signal.aborted) yield step;
      })(),
    }));
    const v = await checkDailyCapLateSpend(make);
    expect(v).toContainEqual(expect.stringMatching(/shows 30 spent, not 60/));
    expect(v).toContainEqual(expect.stringMatching(/a new run is running, not queued/));
  });

  it("a runtime that hands over a finished subagent's outcome without taking the slot back (the second review repro)", async () => {
    const make = withWorkers((w, rt) => ({
      ...w,
      run: (ctx: WorkContext) =>
        w.run({
          ...ctx,
          spawnSubagent: ctx.spawnSubagent,
          awaitSubagent: async (id: string) => {
            const v = await rt().get(id);
            if (v.ok && ["succeeded", "failed", "cancelled"].includes(v.value.run.status)) {
              return ok({ runId: id, status: v.value.run.status as "succeeded", spentCents: v.value.spentCents });
            }
            return ctx.awaitSubagent(id);
          },
        }),
    }));
    expect(await checkSlots(make)).toContainEqual(expect.stringMatching(/runs worked at once on a machine with 2 slots/));
  });

  it("a runtime that marks a handoff taken even when the handler threw", async () => {
    const make: MakeRuntime = async (c) => {
      const rt = await openCoreRuntime(c);
      const port: AgentRuntimePort = {
        spawn: (r) => rt.spawn(r),
        get: (id) => rt.get(id),
        list: (f) => rt.list(f),
        pause: (id) => rt.pause(id),
        resume: (id) => rt.resume(id),
        stop: (id) => rt.stop(id),
        answer: (id, a) => rt.answer(id, a),
        beginInteractive: (s) => rt.beginInteractive(s),
        health: () => rt.health(),
        onHandoff: (to, namespaces, handler: HandoffHandler) =>
          rt.onHandoff(to, namespaces, async (p) => {
            try {
              await handler(p);
            } catch {
              // swallowed: the runtime thinks it was taken
            }
          }),
      };
      return { runtime: port, tick: () => rt.tick(), close: () => rt.close() };
    };
    expect(await checkHandoffs(make)).toContainEqual(expect.stringMatching(/was not delivered again on the live subscription/));
  });

  it("a runtime that loses a worker call and leaves its run running (the third review's stranded run)", async () => {
    // After its first step the call is dropped: the worker underneath is
    // ended, while the runtime keeps waiting on a step that never comes.
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => {
        const inner = w.run(ctx)[Symbol.asyncIterator]();
        let pulled = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<WorkStep>> {
                if (pulled++ < 1) return inner.next();
                await inner.return?.();
                return new Promise<IteratorResult<WorkStep>>(() => {});
              },
            };
          },
        };
      },
    }));
    expect(await checkNoStrandedRuns(make)).toContainEqual(expect.stringMatching(/is running with no worker call at work and no subagent wait/));
  });

  it("a runtime that takes an aborted call for ended while its worker is still at work (the fourth review's double call)", async () => {
    // Once the signal aborts, the call reports itself done at once, while
    // the worker underneath goes on with the request it already sent.
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => {
        const inner = w.run(ctx)[Symbol.asyncIterator]();
        const aborted = new Promise<IteratorResult<WorkStep>>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
        });
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => (ctx.signal.aborted ? Promise.resolve({ done: true as const, value: undefined }) : Promise.race([inner.next(), aborted])),
              return: async (): Promise<IteratorResult<WorkStep>> => ({ done: true, value: undefined }),
            };
          },
        };
      },
    }));
    expect(await checkOneCallPerRun(make)).toContainEqual(expect.stringMatching(/had 2 calls of run\(\) at work at once/));
  });
});
