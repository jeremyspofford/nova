// The background-agent runtime (core/agents/runtime.ts) against spec 13 #48.
// One describe per acceptance bullet, plus a concurrency test.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NovaRateLimitedError } from "@nova/contracts/errors/errors";
import type { AgentHandoffPayload } from "@nova/contracts/events/base-events";
import type { RunOutcome } from "@nova/contracts/ports/agent-runtime.port";
import type { AgentRuntime } from "@nova/core/agents/runtime";
import { counter, FakeWorkspaces, harness, OWNER, Pacer, payloadOf, SESSION, settle, spawnReq, worker, type Harness } from "./support.ts";

let h: Harness;
const opened: AgentRuntime[] = [];
async function open(hh: Harness, extra: Parameters<Harness["open"]>[0] = {}): Promise<AgentRuntime> {
  const rt = await hh.open(extra);
  opened.push(rt);
  return rt;
}
afterEach(async () => {
  for (const rt of opened.splice(0)) await rt.close();
  // Every event any test made the runtime publish went through the real
  // validating bus; a refused one is never delivered, so check none was.
  if (h) expect(h.bus.rejected).toEqual([]);
  if (h) rmSync(h.dir, { recursive: true, force: true });
});

const status = async (rt: AgentRuntime, id: string) => {
  const r = await rt.get(id);
  if (!r.ok) throw r.error;
  return r.value.run.status;
};
const must = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw r.error;
  return r.value;
};

describe("spawn and forget: results hand off to the spawning session as an event", () => {
  it("delivers agent.handoff to the session without polling, plus spawned/finished lifecycle events", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [c.worker] });
    const handoffs: AgentHandoffPayload[] = [];
    must(rt.onHandoff(SESSION, ["personal"], (p) => { handoffs.push(p); }));
    const other: AgentHandoffPayload[] = [];
    must(rt.onHandoff({ kind: "session", ref: "another-chat" }, ["personal"], (p) => { other.push(p); }));

    const run = must(await rt.spawn(spawnReq("count", { input: { total: 2 } })));
    expect(run.status).toBe("running"); // spawn returned; the caller keeps going
    pacer.release(2);
    await settle();

    expect(handoffs).toHaveLength(1);
    // The handoff carries the outcome, not the words: the summary is on the run record.
    expect(handoffs[0]).toEqual({ runId: run.id, to: SESSION, kind: "finished", status: "succeeded", spentCents: 2 });
    expect(must(await rt.get(run.id)).run.summary).toBe("counted to 2");
    expect(other).toHaveLength(0);
    const types = h.events.filter((e) => e.correlationId === run.id).map((e) => e.type);
    expect(types[0]).toBe("agent.spawned");
    expect(types).toContain("agent.finished");
  });
});

describe("four kinds, one machinery", () => {
  it("runs a worker, a scheduled agent, the idle loop, and a subagent of a coordinator through the same runtime", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const coordinator = worker("coord", async function* (ctx) {
      const child = await ctx.spawnSubagent({ key: "child", worker: "count", goal: "child count", input: { total: 1 }, budget: { limitCents: 10 } });
      if (!child.ok) throw child.error;
      const out = await ctx.awaitSubagent(child.value.id);
      if (!out.ok) throw out.error;
      yield { type: "result", summary: `child said: ${out.value.result?.summary}` };
    });
    const rt = await open(h, { workers: [c.worker, coordinator] });
    const w = must(await rt.spawn(spawnReq("count", { kind: "worker" })));
    const s = must(await rt.spawn(spawnReq("count", { kind: "scheduled", spawnedBy: { kind: "schedule", ref: "nightly" } })));
    const i = must(await rt.spawn(spawnReq("count", { kind: "idle", spawnedBy: { kind: "proactive-loop", ref: "idle" } })));
    const k = must(await rt.spawn(spawnReq("coord")));
    pacer.release(100);
    await settle(60);
    for (const id of [w.id, s.id, i.id, k.id]) expect(await status(rt, id)).toBe("succeeded");
    const views = must(await rt.list());
    const sub = views.find((v) => v.run.kind === "subagent")!;
    expect(sub.run.parentRunId).toBe(k.id);
    expect(sub.run.spawnedBy).toEqual({ kind: "run", ref: k.id });
    // The subagent's spawn event names its coordinator (the event schema requires it).
    const subSpawned = h!.events.find((e) => e.type === "agent.spawned" && e.payload.runId === sub.run.id);
    expect(subSpawned && payloadOf(subSpawned)).toMatchObject({ kind: "subagent", parentRunId: k.id });
    expect(must(await rt.get(k.id)).result?.summary).toBe("child said: counted to 1");
    expect(new Set(views.map((v) => v.run.kind))).toEqual(new Set(["worker", "scheduled", "idle", "subagent"]));
  });
});

describe("coordinator pattern, nesting capped", () => {
  it("a subagent cannot spawn: hard error, from inside its work and through the API", async () => {
    h = harness();
    let innerError: string | undefined;
    const grandchildTry = worker("nester", async function* (ctx) {
      const r = await ctx.spawnSubagent({ worker: "nester", goal: "grandchild", budget: { limitCents: 1 } });
      innerError = r.ok ? "spawned!" : `${r.error.code}: ${r.error.message}`;
      yield { type: "result", summary: "tried" };
    });
    const coordinator = worker("coord", async function* (ctx) {
      const child = must(await ctx.spawnSubagent({ worker: "nester", goal: "child", budget: { limitCents: 10 } }));
      must(await ctx.awaitSubagent(child.id));
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [grandchildTry, coordinator] });
    must(await rt.spawn(spawnReq("coord")));
    await settle(60);
    expect(innerError).toMatch(/^permission-denied: a subagent cannot spawn/);
    const all = must(await rt.list());
    expect(all).toHaveLength(2); // coordinator + one subagent, no grandchild

    const sub = all.find((v) => v.run.kind === "subagent")!;
    const direct = await rt.spawn(spawnReq("nester", { kind: "subagent", spawnedBy: { kind: "run", ref: sub.run.id } }));
    expect(!direct.ok && direct.error.code).toBe("permission-denied");
  });

  it("a run may only spawn subagents, and a subagent needs a coordinator", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const parent = must(await rt.spawn(spawnReq("count")));
    const asWorker = await rt.spawn(spawnReq("count", { kind: "worker", spawnedBy: { kind: "run", ref: parent.id } }));
    expect(!asWorker.ok && asWorker.error.code).toBe("permission-denied");
    const orphan = await rt.spawn(spawnReq("count", { kind: "subagent" }));
    expect(!orphan.ok && orphan.error.code).toBe("invalid-input");
  });
});

describe("hard limits per spawn", () => {
  it("never runs more than a machine's maximum at once; the rest queue and start as slots free", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker], machines: [{ id: "hub", maxConcurrent: 2 }] });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(must(await rt.spawn(spawnReq("count", { input: { total: 1 } }))).id);
    const running = async () => (await Promise.all(ids.map((id) => status(rt, id)))).filter((s) => s === "running").length;
    expect(await running()).toBe(2);
    const waiting = must(await rt.get(ids[3]!));
    expect(waiting.doing).toMatch(/waiting for a free slot on hub \(max 2\)/);
    pacer.release(1);
    await settle();
    expect(await running()).toBe(2);
    pacer.release(10);
    await settle();
    for (const id of ids) expect(await status(rt, id)).toBe("succeeded");
  });

  it("a coordinator waiting on subagents gives up its slot, and takes it back before it continues", async () => {
    h = harness();
    const pacer = new Pacer();
    const coordinator = worker("coord", async function* (ctx) {
      const child = must(await ctx.spawnSubagent({ worker: "count", goal: "child", input: { total: 1 }, budget: { limitCents: 5 } }));
      must(await ctx.awaitSubagent(child.id));
      yield { type: "progress", note: "assembling" };
      await pacer.next(ctx.signal);
      yield { type: "result", summary: "assembled" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coordinator], machines: [{ id: "hub", maxConcurrent: 1 }] });
    const parent = must(await rt.spawn(spawnReq("coord")));
    await settle();
    const child = must(await rt.list({ statuses: ["running"] })).find((v) => v.run.kind === "subagent");
    expect(child).toBeDefined(); // only possible because the waiting coordinator freed the one slot
    pacer.release(1);
    await settle();
    expect(must(await rt.get(parent.id)).doing).toBe("assembling");
    const later = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    expect(later.status).toBe("queued"); // the coordinator holds the slot again
    pacer.release(5);
    await settle();
    expect(await status(rt, parent.id)).toBe("succeeded");
    expect(await status(rt, later.id)).toBe("succeeded");
  });

  it("limits per seat and per provider", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("llm", pacer, { seat: {} });
    const rt = await open(h, {
      workers: [c.worker],
      machines: [{ id: "hub", maxConcurrent: 10 }, { id: "dell", maxConcurrent: 10 }],
      seats: [
        { id: "claude-a", provider: "anthropic", machine: "hub", maxConcurrent: 2 },
        { id: "claude-b", provider: "anthropic", machine: "dell", maxConcurrent: 2 },
        { id: "codex-a", provider: "openai", machine: "dell", maxConcurrent: 1 },
      ],
      providerLimits: { anthropic: 3 },
    });
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(must(await rt.spawn(spawnReq("llm"))).id);
    const views = must(await rt.list({ statuses: ["running"] }));
    const bySeat = (s: string) => views.filter((v) => v.run.seat === s).length;
    expect(bySeat("claude-a") + bySeat("claude-b")).toBe(3); // provider cap, not 4
    expect(bySeat("claude-a")).toBeLessThanOrEqual(2);
    expect(bySeat("codex-a")).toBe(1);
    expect(views).toHaveLength(4);
    for (const v of views) expect(v.run.machine).toBe(v.run.seat === "claude-a" ? "hub" : "dell");
  });

  it("stops a run that spends past its envelope with budget-exceeded", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const run = must(await rt.spawn(spawnReq("count", { input: { total: 10, centsPerStep: 4 }, budget: { limitCents: 10 } })));
    pacer.release(10);
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("budget-exceeded");
    expect(v.spentCents).toBe(12); // the third step went past 10; spend is recorded as it happened
    const finished = h.events.find((e) => e.type === "agent.finished" && e.correlationId === run.id)!;
    expect(payloadOf(finished)["error"]).toEqual({ code: "budget-exceeded", retryable: false });
  });

  it("a subagent's budget comes out of what its coordinator has left; its spend rolls up", async () => {
    h = harness();
    const pacer = new Pacer();
    let second: string | undefined;
    const coordinator = worker("coord", async function* (ctx) {
      const a = must(await ctx.spawnSubagent({ worker: "count", goal: "a", input: { total: 2 }, budget: { limitCents: 30 } }));
      const b = await ctx.spawnSubagent({ worker: "count", goal: "b", budget: { limitCents: 25 } });
      second = b.ok ? "ok" : b.error.code;
      must(await ctx.awaitSubagent(a.id));
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coordinator] });
    const parent = must(await rt.spawn(spawnReq("coord", { budget: { limitCents: 50 } })));
    pacer.release(5);
    await settle(60);
    expect(second).toBe("budget-exceeded"); // 50 - 30 reserved = 20 left < 25
    const v = must(await rt.get(parent.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.spentCents).toBe(2);
  });
});

describe("background pacing: a daily background budget; interactive never paced", () => {
  it("defers new spawns past the cap, pauses running runs, and resumes them the next day", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 5, timeZone: "America/New_York" } });
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const a = must(await rt.spawn(spawnReq("count", { input: { total: 10, centsPerStep: 1 } })));
    pacer.release(5);
    await settle();
    const va = must(await rt.get(a.id));
    expect(va.run.status).toBe("paused");
    expect(va.run.pauseReason).toBe("paced");
    expect(va.spentCents).toBe(5);

    const b = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    expect(b.status).toBe("queued");
    expect(must(await rt.get(b.id)).doing).toMatch(/daily background budget of \$0\.05 is used up/);

    h.clock.advance(24 * 3600_000); // next day; the housekeeping tick notices
    await settle();
    expect(await status(rt, a.id)).toBe("running");
    expect(await status(rt, b.id)).toBe("running");
    pacer.release(4);
    await settle();
    expect(await status(rt, b.id)).toBe("succeeded");
  });

  it("refuse mode turns spawns away past the cap", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 1, overCap: "refuse" } });
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    pacer.release(1);
    await settle();
    const r = await rt.spawn(spawnReq("count"));
    expect(!r.ok && r.error.code).toBe("budget-exceeded");
  });

  it("interactive work is never refused, even with the background budget used up and every slot full", async () => {
    h = harness({ pacing: { dailyBackgroundCents: 0 }, machines: [{ id: "hub", maxConcurrent: 0 }] });
    const rt = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const lease = rt.beginInteractive({ machine: "hub" });
    expect(lease.ok).toBe(true);
    if (lease.ok) lease.value.end();
  });
});

describe("preemption: live owner work pauses background runs on that machine or seat", () => {
  it("pauses runs on the machine, leaves others alone, and resumes from the checkpoint when live work ends", async () => {
    h = harness();
    const pacer = new Pacer();
    const c = counter("count", pacer);
    const rt = await open(h, { workers: [c.worker], machines: [{ id: "hub", maxConcurrent: 4 }, { id: "dell", maxConcurrent: 4 }] });
    const onHub = must(await rt.spawn(spawnReq("count", { input: { total: 4 } })));
    const onDell = must(await rt.spawn(spawnReq("count", { input: { total: 4 }, machine: "dell" })));
    pacer.release(2); // one step each
    await settle();

    const lease = must(rt.beginInteractive({ machine: "hub" }));
    const v = must(await rt.get(onHub.id));
    expect(v.run.status).toBe("paused");
    expect(v.run.pauseReason).toBe("preempted");
    expect(await status(rt, onDell.id)).toBe("running");
    await settle();
    expect(h.events.some((e) => e.type === "agent.status-changed" && e.correlationId === onHub.id && (e.payload as { pauseReason?: string }).pauseReason === "preempted")).toBe(true);

    // A new background run on the hub waits while live work goes on.
    const late = must(await rt.spawn(spawnReq("count", { input: { total: 1 } })));
    expect(late.status).toBe("queued");

    lease.end();
    expect(await status(rt, onHub.id)).toBe("running");
    pacer.release(20);
    await settle();
    expect(await status(rt, onHub.id)).toBe("succeeded");
    expect(await status(rt, late.id)).toBe("succeeded");
    // Started at 0, resumed from its checkpoint (1), not from zero.
    expect(c.starts.filter((s) => s.runId === onHub.id).map((s) => s.from)).toEqual([0, 1]);
  });

  it("preempts by seat too", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, {
      workers: [counter("llm", pacer, { seat: {} }).worker],
      seats: [{ id: "claude-a", provider: "anthropic", machine: "hub" }],
    });
    const run = must(await rt.spawn(spawnReq("llm")));
    const lease = must(rt.beginInteractive({ seat: "claude-a" }));
    expect(must(await rt.get(run.id)).run.pauseReason).toBe("preempted");
    lease.end();
    // The seat takes one run: the preempted call keeps it until it has ended.
    await settle();
    expect(await status(rt, run.id)).toBe("running");
  });
});

describe("isolation: workers that write files need a workspace", () => {
  const coder = () =>
    worker("coder", async function* (ctx) {
      yield { type: "result", summary: `wrote in ${ctx.workspace?.path}` };
    }, { workspace: true });

  it("refuses to start a workspace worker when no provider is configured", async () => {
    h = harness();
    const rt = await open(h, { workers: [coder()] });
    const r = await rt.spawn(spawnReq("coder"));
    expect(!r.ok && r.error.code).toBe("not-supported");
    expect(must(await rt.list())).toHaveLength(0);
  });

  it("gets a workspace from the provider and keeps it in the run file", async () => {
    h = harness();
    const ws = new FakeWorkspaces();
    const rt = await open(h, { workers: [coder()], workspaces: ws });
    const run = must(await rt.spawn(spawnReq("coder")));
    await settle();
    expect(must(await rt.get(run.id)).result?.summary).toBe(`wrote in /tmp/fake-worktrees/${run.id}`);
    const file = JSON.parse(readFileSync(join(h.dir, "runs", `${run.id}.json`), "utf8")) as { workspace?: { ref: string } };
    expect(file.workspace?.ref).toBe(`ws-${run.id}`);
  });

  it("fails the run (never starts it without isolation) when the provider cannot give one", async () => {
    h = harness();
    const ws = new FakeWorkspaces();
    ws.down = true;
    const rt = await open(h, { workers: [coder()], workspaces: ws });
    const run = must(await rt.spawn(spawnReq("coder")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("failed");
    expect(v.error?.code).toBe("unavailable");
  });
});

describe("inherited authority", () => {
  it("rejects a run above its spawner's tier or outside its namespaces; inherits by default; allows narrower", async () => {
    h = harness();
    const rt = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const tooHigh = await rt.spawn(spawnReq("count", { approvalTier: 3 }));
    expect(!tooHigh.ok && tooHigh.error.code).toBe("permission-denied");
    expect(!tooHigh.ok && tooHigh.error.details["reason"]).toBe("approval-tier");
    const elsewhere = await rt.spawn(spawnReq("count", { namespace: "vividcloud" }));
    expect(!elsewhere.ok && elsewhere.error.details["reason"]).toBe("namespace");

    const inherited = must(await rt.spawn(spawnReq("count")));
    expect(inherited.approvalTier).toBe(OWNER.approvalTier);
    expect(inherited.namespace).toBe("personal");
    const narrower = must(await rt.spawn(spawnReq("count", { approvalTier: 0, namespace: "personal/health" })));
    expect(narrower.approvalTier).toBe(0);
  });

  it("a subagent can never exceed its coordinator", async () => {
    h = harness();
    const results: string[] = [];
    const coordinator = worker("coord", async function* (ctx) {
      for (const req of [{ approvalTier: 2 as const }, { namespace: "client/acme" }, { approvalTier: 1 as const }]) {
        const r = await ctx.spawnSubagent({ worker: "count", goal: "child", budget: { limitCents: 1 }, ...req });
        results.push(r.ok ? `ok tier ${r.value.approvalTier} ${r.value.namespace}` : String(r.error.details["reason"]));
      }
      yield { type: "result", summary: "done" };
    });
    const rt = await open(h, { workers: [counter("count", new Pacer()).worker, coordinator] });
    must(await rt.spawn(spawnReq("coord", { approvalTier: 1, authority: { approvalTier: 2, namespaces: ["personal", "client"] }, namespace: "personal" })));
    await settle();
    expect(results).toEqual(["approval-tier", "namespace", "ok tier 1 personal"]);
  });
});

describe("park on a question only the owner can answer", () => {
  it("parks with the question, tells the owner and the session, and resumes with the answer", async () => {
    h = harness();
    const asked = worker("asker", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "checkpoint", state: { step: "asked" } };
        yield { type: "park", question: "Which repo should I clean up?" };
        return;
      }
      yield { type: "result", summary: `cleaning ${ctx.answers[0]!.answer} (from ${JSON.stringify(ctx.checkpoint)})` };
    });
    const rt = await open(h, { workers: [asked] });
    const handoffs: AgentHandoffPayload[] = [];
    must(rt.onHandoff(SESSION, ["personal"], (p) => { handoffs.push(p); }));
    const run = must(await rt.spawn(spawnReq("asker")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("parked");
    expect(v.run.parkedQuestion).toBe("Which repo should I clean up?");
    expect(v.doing).toBe("waiting for the owner: Which repo should I clean up?");
    expect(h.events.some((e) => e.type === "agent.parked" && e.correlationId === run.id)).toBe(true);
    expect(handoffs[0]).toEqual({ runId: run.id, to: SESSION, kind: "parked", spentCents: 0 });
    expect(JSON.stringify(h.events)).not.toContain("Which repo");

    expect((await rt.pause(run.id)).ok).toBe(false); // parked: answer or stop
    must(await rt.answer(run.id, "nova"));
    await settle();
    const done = must(await rt.get(run.id));
    expect(done.run.status).toBe("succeeded");
    expect(done.result?.summary).toBe('cleaning nova (from {"step":"asked"})');
    expect(handoffs[1]).toMatchObject({ kind: "finished", status: "succeeded" });
  });
});

describe("survives interruption", () => {
  it("a new runtime over the same files resumes a running run from its last checkpoint", async () => {
    h = harness();
    const pacer1 = new Pacer();
    const c1 = counter("count", pacer1);
    const rt1 = await open(h, { workers: [c1.worker] });
    const run = must(await rt1.spawn(spawnReq("count", { input: { total: 5 } })));
    const owner = must(await rt1.spawn(spawnReq("count", { input: { total: 5 } })));
    must(await rt1.pause(owner.id));
    pacer1.release(3);
    await settle();
    expect(must(await rt1.get(run.id)).run.checkpointRef).toBe(`checkpoints/${run.id}.3.json`);
    await rt1.close(); // the hub stops; the run is mid-way

    const pacer2 = new Pacer();
    const c2 = counter("count", pacer2);
    const rt2 = await open(h, { workers: [c2.worker] });
    expect(await status(rt2, run.id)).toBe("running");
    expect(await status(rt2, owner.id)).toBe("paused"); // an owner pause survives a restart
    pacer2.release(10);
    await settle();
    const v = must(await rt2.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(c2.starts.find((s) => s.runId === run.id)?.from).toBe(3); // not from zero
    expect(v.spentCents).toBe(5); // 3 before the restart + 2 after, nothing redone
  });

  it("leaves an unreadable run file alone and reports it", async () => {
    h = harness();
    const rt1 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    const run = must(await rt1.spawn(spawnReq("count")));
    await rt1.close();
    const path = join(h.dir, "runs", `${run.id}.json`);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, "{ not json");
    const rt2 = await open(h, { workers: [counter("count", new Pacer()).worker] });
    expect(rt2.unreadable.has(run.id)).toBe(true);
    expect((await rt2.health()).status).toBe("degraded");
    expect(readFileSync(path, "utf8")).toBe("{ not json");
  });

  it("a seat usage limit migrates the run to another eligible seat and resumes from the checkpoint", async () => {
    h = harness();
    let calls = 0;
    const llm = worker("llm", async function* (ctx) {
      calls++;
      const done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
      if (ctx.seat?.id === "claude-a") {
        yield { type: "checkpoint", state: { done: done + 1 }, spentCents: 1 };
        yield { type: "fail", error: new NovaRateLimitedError("usage limit", 60_000) };
        return;
      }
      yield { type: "result", summary: `finished on ${ctx.seat?.id} from ${done}` };
    }, { seat: { providers: ["anthropic", "openai"] } });
    const rt = await open(h, {
      workers: [llm],
      machines: [{ id: "hub", maxConcurrent: 4 }, { id: "dell", maxConcurrent: 4 }],
      seats: [
        { id: "claude-a", provider: "anthropic", machine: "hub" },
        { id: "codex-b", provider: "openai", machine: "dell" },
      ],
    });
    const run = must(await rt.spawn(spawnReq("llm", { seat: "claude-a" })));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("succeeded");
    expect(v.result?.summary).toBe("finished on codex-b from 1");
    expect(v.run.machine).toBe("dell");
    expect(calls).toBe(2);
    const moved = h.events.find((e) => e.type === "agent.status-changed" && payloadOf(e)["current"] === "queued" && payloadOf(e)["seat"] === "codex-b");
    expect(moved).toBeDefined();
    expect(h.log.some((l) => l.includes("seat claude-a hit its usage limit; moving to codex-b"))).toBe(true);
  });

  it("parks when no other seat is free of its usage limit, and continues on the next free seat when answered", async () => {
    h = harness();
    const llm = worker("llm", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "fail", error: new NovaRateLimitedError("usage limit", 60_000) };
        return;
      }
      yield { type: "result", summary: `ok on ${ctx.seat?.id}` };
    }, { seat: {} });
    const rt = await open(h, { workers: [llm], seats: [{ id: "claude-a", provider: "anthropic", machine: "hub" }] });
    const run = must(await rt.spawn(spawnReq("llm")));
    await settle();
    const v = must(await rt.get(run.id));
    expect(v.run.status).toBe("parked");
    expect(v.run.parkedQuestion).toMatch(/usage limit/);
    must(await rt.answer(run.id, "go on"));
    expect(must(await rt.get(run.id)).doing).toMatch(/usage limit/); // still resting
    h.clock.advance(61_000);
    await settle();
    expect(must(await rt.get(run.id)).result?.summary).toBe("ok on claude-a");
  });
});

describe("visible and killable", () => {
  it("lists every run with what it is doing, elapsed time and spend; pause, resume and stop work", async () => {
    h = harness();
    const pacer = new Pacer();
    const rt = await open(h, { workers: [counter("count", pacer).worker] });
    const a = must(await rt.spawn(spawnReq("count", { input: { total: 5 }, goal: "count a" })));
    const b = must(await rt.spawn(spawnReq("count", { input: { total: 5 }, goal: "count b" })));
    pacer.release(2);
    await settle();
    h.clock.advance(90_000);

    const list = must(await rt.list());
    expect(list.map((v) => v.run.goal)).toEqual(["count a", "count b"]);
    for (const v of list) {
      expect(v.doing).toBe("counted 1 of 5");
      expect(v.elapsedMs).toBe(90_000);
      expect(v.spentCents).toBe(1);
      expect(v.worker).toBe("count");
    }

    must(await rt.pause(a.id));
    expect(must(await rt.get(a.id)).doing).toBe("paused (owner): counted 1 of 5");
    pacer.release(1);
    await settle();
    expect(must(await rt.get(a.id)).spentCents).toBe(1); // a paused run does no work
    must(await rt.stop(b.id));
    const vb = must(await rt.get(b.id));
    expect(vb.run.status).toBe("cancelled");
    expect(vb.run.finishedAt).toBeDefined();
    must(await rt.resume(a.id));
    pacer.release(10);
    await settle();
    expect(await status(rt, a.id)).toBe("succeeded");
    expect((await rt.resume(a.id)).ok).toBe(false);
    expect((await rt.get("nope")).ok).toBe(false);
  });

  it("stopping a coordinator stops its subagents; pausing it pauses them", async () => {
    h = harness();
    const pacer = new Pacer();
    let childId = "";
    const coordinator = worker("coord", async function* (ctx) {
      const child = must(await ctx.spawnSubagent({ key: "child", worker: "count", goal: "child", input: { total: 5 }, budget: { limitCents: 10 } }));
      childId = child.id;
      yield { type: "progress", note: "fanned out" };
      const out: RunOutcome = must(await ctx.awaitSubagent(child.id));
      yield { type: "result", summary: out.status };
    });
    const rt = await open(h, { workers: [counter("count", pacer).worker, coordinator] });
    const parent = must(await rt.spawn(spawnReq("coord")));
    await settle();
    expect(must(await rt.get(parent.id)).doing).toBe("waiting for 1 subagent(s)");
    must(await rt.pause(parent.id));
    expect(must(await rt.get(childId)).run.pauseReason).toBe("owner");
    must(await rt.stop(parent.id));
    expect(await status(rt, childId)).toBe("cancelled");
  });
});

describe("concurrency", () => {
  it("runs many agents in parallel within the limits; every one finishes with the right spend", async () => {
    h = harness();
    let live = 0;
    let peak = 0;
    const busy = worker("busy", async function* (ctx) {
      const steps = (ctx.input as { steps: number }).steps;
      let done = ((ctx.checkpoint ?? { done: 0 }) as { done: number }).done;
      live++;
      peak = Math.max(peak, live);
      try {
        while (done < steps) {
          await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 3)));
          done++;
          yield { type: "checkpoint", state: { done }, spentCents: 2 };
        }
      } finally {
        live--;
      }
      yield { type: "result", summary: `${steps} steps` };
    });
    const rt = await open(h, { workers: [busy], machines: [{ id: "hub", maxConcurrent: 3 }, { id: "dell", maxConcurrent: 2 }] });
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(must(await rt.spawn(spawnReq("busy", { input: { steps: 3 + (i % 4) }, machine: i % 2 ? "dell" : "hub" }))).id);
    const { waitFor } = await import("../contract/wait.ts");
    await waitFor("all runs finished", async () => (await Promise.all(ids.map((id) => status(rt, id)))).every((s) => s === "succeeded"));
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
    for (let i = 0; i < 12; i++) expect(must(await rt.get(ids[i]!)).spentCents).toBe(2 * (3 + (i % 4)));
    await settle();
    expect(new Set(h.events.filter((e) => e.type === "agent.finished").map((e) => e.correlationId)).size).toBe(12);
  });
});

describe("events carry identifiers, never words (ADR 0001)", () => {
  it("every event the runtime publishes passes the real event validator and holds no goal, summary, question or error text", async () => {
    h = harness();
    const words = ["Tidy the photo archive", "Which album first", "archive tidied", "disk on fire"];
    const asker = worker("asker", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "progress", note: "looking at the photo archive" };
        yield { type: "park", question: "Which album first?" };
        return;
      }
      const child = await ctx.spawnSubagent({ worker: "breaker", goal: "Tidy the photo archive, part 2", budget: { limitCents: 5 } });
      if (!child.ok) throw child.error;
      const out = await ctx.awaitSubagent(child.value.id);
      if (!out.ok) throw out.error;
      yield { type: "result", summary: `archive tidied; child ${out.value.status}` };
    });
    const breaker = worker("breaker", async function* () {
      yield { type: "spend", spentCents: 1 };
      throw new Error("disk on fire");
    });
    const rt = await open(h, { workers: [asker, breaker] });
    const run = must(await rt.spawn(spawnReq("asker", { goal: "Tidy the photo archive" })));
    await settle();
    must(await rt.answer(run.id, "the 2019 one"));
    await settle();
    const stopped = must(await rt.spawn(spawnReq("asker", { goal: "Tidy the photo archive again" })));
    await settle();
    must(await rt.stop(stopped.id));
    await settle();

    const done = must(await rt.get(run.id));
    expect(done.run.status).toBe("succeeded");
    expect(done.run.summary).toBe("archive tidied; child failed");
    expect(h.bus.rejected).toEqual([]);
    const types = new Set(h.events.map((e) => e.type));
    for (const t of ["agent.spawned", "agent.status-changed", "agent.parked", "agent.handoff", "agent.finished"]) expect(types).toContain(t);
    const failed = h.events.find((e) => e.type === "agent.finished" && payloadOf(e)["status"] === "failed");
    expect(failed && payloadOf(failed)["error"]).toEqual({ code: "upstream-error", retryable: false });
    const text = JSON.stringify(h.events);
    for (const w of words) expect(text).not.toContain(w);
    expect(text).not.toContain("2019");
  });
});
