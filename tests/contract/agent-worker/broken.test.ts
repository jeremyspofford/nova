// The agent-worker contract suite catches broken workers: each worker here
// breaks one obligation on purpose, and the matching check must say so.

import { describe, expect, it } from "vitest";
import { NovaRateLimitedError } from "@nova/contracts/errors/errors";
import type { WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import { worker } from "../../agents/support.ts";
import { checkAbort, checkFinishes, checkUsageLimit, type WorkerSubject } from "./suite.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const subject = (run: (ctx: WorkContext) => AsyncGenerator<WorkStep>, extra: Partial<WorkerSubject> = {}): WorkerSubject => ({
  worker: worker("broken", run),
  finishing: {},
  long: {},
  abortBoundMs: 200,
  finishBoundMs: 500,
  ...extra,
});

describe("the agent worker contract suite fails broken workers", () => {
  it("a worker that ignores abort and keeps making paid calls (the PR #6 review repro)", async () => {
    const s = subject(async function* () {
      for (;;) {
        await sleep(20);
        yield { type: "spend", spentCents: 30 };
      }
    });
    expect(await checkAbort(s)).toEqual([expect.stringMatching(/kept going after its abort/)]);
  });

  it("a worker whose call in flight does not end on abort", async () => {
    const s = subject(async function* () {
      await sleep(1000);
      yield { type: "result", summary: "late" };
    });
    expect(await checkAbort(s)).toEqual([expect.stringMatching(/call in flight did not end within 200 ms/)]);
  });

  it("a worker that does more than a final spend after abort", async () => {
    const s = subject(async function* () {
      await sleep(20);
      yield { type: "spend", spentCents: 1 };
      yield { type: "checkpoint", state: { more: true } };
    });
    expect(await checkAbort(s)).toEqual([expect.stringMatching(/only a final spend step may come/)]);
  });

  it("a worker that ends without a result", async () => {
    const s = subject(async function* () {
      yield { type: "progress", note: "working" };
    });
    expect(await checkFinishes(s)).toEqual([expect.stringMatching(/ended without a result or fail step/)]);
  });

  it("a worker that sends two results", async () => {
    const s = subject(async function* () {
      yield { type: "result", summary: "one" };
      yield { type: "result", summary: "two" };
    });
    expect(await checkFinishes(s)).toEqual([expect.stringMatching(/came after the run's result/)]);
  });

  it("a worker that reports fractional or negative spend", async () => {
    const s = subject(async function* () {
      yield { type: "spend", spentCents: 0.5 };
      yield { type: "result", summary: "done", spentCents: -1 };
    });
    expect(await checkFinishes(s)).toHaveLength(2);
  });

  it("a seat worker whose usage limit carries no retryAfterMs", async () => {
    const s: WorkerSubject = {
      worker: worker("vague", async function* () {
        yield { type: "fail", error: new NovaRateLimitedError("busy") };
      }, { seat: {} }),
      finishing: {}, long: {}, usageLimit: {},
    };
    expect(await checkUsageLimit(s)).toEqual([expect.stringMatching(/no retryAfterMs/)]);
  });

  it("a seat worker that reports its usage limit as a plain error", async () => {
    const s: WorkerSubject = {
      worker: worker("plain", async function* () {
        throw new Error("429");
      }, { seat: {} }),
      finishing: {}, long: {}, usageLimit: {},
    };
    expect(await checkUsageLimit(s)).toEqual([expect.stringMatching(/not rate-limited/)]);
  });

  it("a seat worker with no usage-limit scenario", async () => {
    const s: WorkerSubject = { worker: worker("seat", async function* () { yield { type: "result", summary: "x" }; }, { seat: {} }), finishing: {}, long: {} };
    expect(await checkUsageLimit(s)).toEqual([expect.stringMatching(/no usageLimit scenario/)]);
  });

  it("a worker that leaves a withSlot() callback running after its result (it would hold a slot)", async () => {
    const s: WorkerSubject = {
      worker: worker("leaky", async function* (ctx) {
        void ctx.withSlot(() => sleep(1000));
        yield { type: "result", summary: "done" };
      }),
      finishing: {}, long: {}, finishBoundMs: 500,
    };
    expect(await checkFinishes(s)).toEqual([expect.stringMatching(/1 withSlot\(\) callback\(s\) were still running when the run ended/)]);
  });

  it("a worker that goes on working through withSlot() after its abort", async () => {
    const s = subject(async function* (ctx) {
      await sleep(20);
      await ctx.withSlot(() => sleep(1));
      yield { type: "result", summary: "late" };
    });
    expect(await checkAbort(s)).toEqual([expect.stringMatching(/called withSlot\(\) 1 time\(s\) after its abort/)]);
  });
});
