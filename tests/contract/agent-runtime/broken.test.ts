// The agent-runtime contract suite catches broken runtimes: each one here is
// the real runtime with one guarantee knocked out, the way a regression
// would, and the matching check must say so.

import { describe, expect, it } from "vitest";
import { NovaConflictError, NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok } from "@nova/contracts/errors/result";
import type { AgentRuntimePort, HandoffHandler } from "@nova/contracts/ports/agent-runtime.port";
import type { AgentWorker, WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import { openCoreRuntime } from "./core-runtime.ts";
import { checkDailyCapLateSpend, checkFanOut, checkRaceThenWait, checkRaceThenWork, checkHandoffs, checkNoStrandedRuns, checkOneCallPerRun, checkSlots, checkSpendBeforeWait, checkWorkspaceRelease, type MakeRuntime } from "./suite.ts";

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

  it("a runtime that goes on pulling a slotless coordinator's work without giving it a slot back", async () => {
    // The progress step a coordinator yields after a wait is swallowed: the
    // runtime never sees it, so the coordinator goes on working without
    // waiting for its slot.
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => (async function* (): AsyncGenerator<WorkStep> {
        for await (const step of w.run(ctx)) if (step.type !== "progress") yield step;
      })(),
    }));
    expect(await checkSlots(make)).toContainEqual(expect.stringMatching(/runs worked at once on a machine with 2 slots/));
  });

  it("a runtime that keeps a coordinator's slot while it waits on its subagents (the fifth review's deadlock)", async () => {
    // awaitSubagent polls the run instead of waiting through the runtime, so
    // the runtime never learns the coordinator is waiting and keeps its slot.
    const make = withWorkers((w, rt) => ({
      ...w,
      run: (ctx: WorkContext) =>
        w.run({
          ...ctx,
          awaitSubagent: async (id: string) => {
            for (;;) {
              const v = await rt().get(id);
              if (!v.ok) return v;
              if (["succeeded", "failed", "cancelled"].includes(v.value.run.status)) return ok({ runId: id, status: v.value.run.status as "succeeded", spentCents: v.value.spentCents });
              if (ctx.signal.aborted) return err(new NovaConflictError("no longer running"));
              await new Promise((r) => setTimeout(r, 1));
            }
          },
        }),
    }));
    const v = await checkFanOut(make);
    expect(v).toContainEqual(expect.stringMatching(/on a one-slot machine: a coordinator waiting on two subagents with Promise.all did not finish/));
    expect(v).toContainEqual(expect.stringMatching(/on one shared seat: a coordinator waiting on two subagents with Promise.all did not finish/));
    expect(await checkRaceThenWait(make)).toContainEqual(expect.stringMatching(/one-slot machine, then Promise.all: a coordinator that raced, worked and waited again did not finish/));
  });

  it("a runtime whose withSlot() does not wait for the slot (the seventh review's overlap)", async () => {
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => w.run({ ...ctx, withSlot: <T>(fn: () => Promise<T>) => fn() }),
    }));
    expect(await checkRaceThenWork(make)).toContainEqual(expect.stringMatching(/2 seat calls were in flight at once on a seat with one slot/));
  });

  it("a runtime that keeps the slot after a withSlot() callback settled (the eighth review's deadlock)", async () => {
    // Every callback leaves the slot held until the call is abandoned, the
    // way the seventh review's resumeWork() kept it up to some later event:
    // a coordinator that then awaits its original pending promise (or
    // Promise.all) holds the slot its subagent needs.
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) =>
        w.run({
          ...ctx,
          // A second callback queued behind the first is handed the slot when
          // it settles, and keeps it until the call is abandoned.
          withSlot: <T>(fn: () => Promise<T>) => {
            const r = ctx.withSlot(fn);
            void ctx.withSlot(() => new Promise<void>((done) => ctx.signal.addEventListener("abort", () => done(), { once: true }))).catch(() => {});
            return r;
          },
        }),
    }));
    const v = await checkRaceThenWait(make);
    expect(v).toContainEqual(expect.stringMatching(/one-slot machine, then the original promise: a coordinator that raced, worked and waited again did not finish/));
    expect(v).toContainEqual(expect.stringMatching(/one-slot machine, then Promise.all: a coordinator that raced, worked and waited again did not finish/));
    expect(v).toContainEqual(expect.stringMatching(/one shared seat, then the original promise: a coordinator that raced, worked and waited again did not finish/));
  });

  it("a runtime that judges spend unearned once the run gave its slot up (the ninth review's false failure)", async () => {
    // The eighth review's rule: spend reported after an awaitSubagent with no
    // withSlot() callback since the previous step fails the run, although
    // the run held its own slot (no wait pending) when it did the work.
    const make = withWorkers((w) => ({
      ...w,
      run: (ctx: WorkContext) => (async function* (): AsyncGenerator<WorkStep> {
        let gaveUp = false;
        let slotUsed = false;
        const inner = w.run({
          ...ctx,
          awaitSubagent: (id: string) => {
            gaveUp = true;
            return ctx.awaitSubagent(id);
          },
          withSlot: <T>(fn: () => Promise<T>) => {
            slotUsed = true;
            return ctx.withSlot(fn);
          },
        });
        for await (const step of inner) {
          if (gaveUp && !slotUsed && (step.spentCents ?? 0) > 0) {
            yield { type: "fail", spentCents: step.spentCents ?? 0, error: new NovaInvalidInputError("the worker reported spend while the run held no slot", [{ path: "/spentCents", message: "slotless" }]) };
            return;
          }
          slotUsed = false;
          yield step;
        }
      })(),
    }));
    const v = await checkSpendBeforeWait(make);
    expect(v).toContainEqual(expect.stringMatching(/A1: .*a correct worker ended failed \(invalid-input\), not succeeded/));
    expect(v).toContainEqual(expect.stringMatching(/A2: .*a correct worker ended failed \(invalid-input\), not succeeded/));
  });

  it("a runtime that loses a subagent's outcome across a restart", async () => {
    // Opened again over the same files, its awaitSubagent never answers for
    // a subagent that had finished before the restart.
    const opens = new Map<string, number>();
    const make: MakeRuntime = async (c) => {
      const n = (opens.get(c.dataDir) ?? 0) + 1;
      opens.set(c.dataDir, n);
      let runtime: AgentRuntimePort | undefined;
      const workers = c.workers.map((w): AgentWorker => ({
        ...w,
        run: (ctx: WorkContext) =>
          w.run({
            ...ctx,
            awaitSubagent: async (id: string) => {
              const v = await runtime!.get(id);
              if (n > 1 && v.ok && ["succeeded", "failed", "cancelled"].includes(v.value.run.status)) return new Promise<never>(() => {});
              return ctx.awaitSubagent(id);
            },
          }),
      }));
      const rt = await openCoreRuntime(c, workers);
      runtime = rt;
      return { runtime: rt, tick: () => rt.tick(), close: () => rt.close() };
    };
    const v = await checkRaceThenWait(make);
    expect(v).toEqual([expect.stringMatching(/a restart in the middle, then the original promise: a coordinator that raced, worked and waited again did not finish/)]);
  });

  it("a runtime that never releases a finished run's workspace", async () => {
    const make: MakeRuntime = async (c) => {
      const inner = c.workspaces;
      const workspaces: WorkspaceProviderPort | undefined = inner && {
        acquire: (r) => inner.acquire(r),
        release: async () => ok(undefined),
        health: () => inner.health(),
      };
      const rt = await openCoreRuntime({ ...c, ...(workspaces ? { workspaces } : {}) });
      return { runtime: rt, tick: () => rt.tick(), close: () => rt.close() };
    };
    const v = await checkWorkspaceRelease(make);
    expect(v).toContainEqual(expect.stringMatching(/a run that succeeded had its workspace released 0 time\(s\), not once/));
  });

  it("a runtime that releases a stopped run's workspace while its abandoned call is still at work", async () => {
    // Stopping a run releases its workspace at once, before the call ends.
    const make: MakeRuntime = async (c) => {
      const rt = await openCoreRuntime(c);
      const port: AgentRuntimePort = {
        spawn: (r) => rt.spawn(r),
        get: (id) => rt.get(id),
        list: (f) => rt.list(f),
        pause: (id) => rt.pause(id),
        resume: (id) => rt.resume(id),
        stop: async (id) => {
          const r = await rt.stop(id);
          if (r.ok) await c.workspaces?.release(`ws-${id}`);
          return r;
        },
        answer: (id, a) => rt.answer(id, a),
        beginInteractive: (s) => rt.beginInteractive(s),
        health: () => rt.health(),
        onHandoff: (to, namespaces, handler) => rt.onHandoff(to, namespaces, handler),
      };
      return { runtime: port, tick: () => rt.tick(), close: () => rt.close() };
    };
    const v = await checkWorkspaceRelease(make);
    expect(v).toContainEqual(expect.stringMatching(/released while its abandoned call was still at work/));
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
