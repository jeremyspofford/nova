// The hub calls behind the Activity view, over a fake fetch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHubClient, STREAM_IDLE_MS } from "../api.ts";
import type { HubProblem } from "../api.ts";
import { body, encoder, sse } from "./fixtures.ts";
import { runView } from "./runs.ts";

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const problem = async (p: Promise<unknown>): Promise<HubProblem> => p.then(() => expect.fail("resolved"), (e: { problem: HubProblem }) => e.problem);

describe("runs", () => {
  it("lists them, and posts controls and answers where the hub takes them", async () => {
    const seen: [string, string | undefined, unknown][] = [];
    const v = runView("run-1");
    const c = createHubClient(async (u, i) => (seen.push([u, i?.method, i?.body]), json(u === "/api/agents" ? { agents: [v] } : v.run)), { token: () => "t" });
    expect(await c.agents()).toEqual([v]);
    await c.controlAgent("run-1", "pause");
    await c.answerAgent("run-1", "yes");
    expect(seen).toEqual([
      ["/api/agents", undefined, undefined],
      ["/api/agents/run-1/pause", "POST", undefined],
      ["/api/agents/run-1/answer", "POST", '{"answer":"yes"}'],
    ]);
  });
  it("never reads an answer it doesn't understand as no runs", async () => {
    for (const bad of [{}, { agents: null }, { agents: [{}] }, [], { agents: [runView("a"), { run: { id: "b" } }] }]) {
      const p = await problem(createHubClient(async () => json(bad)).agents());
      expect(p.kind, JSON.stringify(bad)).toBe("error");
    }
  });
  it("gives up on a hub that hangs", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("t", "TimeoutError")));
    const hung = createHubClient(async (_, i) => {
      throw i!.signal!.reason;
    });
    expect(await problem(hung.agents())).toEqual({ kind: "offline" });
    expect(spy).toHaveBeenCalledWith(10_000);
    spy.mockRestore();
  });
});

describe("agent events", () => {
  afterEach(() => void vi.useRealTimers());
  it("says open, then change per agent event, and ends with the stream", async () => {
    const c = createHubClient(async () => new Response(body([": subscribed\n\n", sse("agent.spawned", {}), sse("service.health", {}), sse("agent.finished", {})])));
    const got: string[] = [];
    for await (const e of c.agentEvents(new AbortController().signal)) got.push(e);
    expect(got).toEqual(["open", "change", "change"]);
  });
  it("ends when nothing came for too long, keep-alives counting", async () => {
    vi.useFakeTimers();
    let send = (_: string) => {};
    const c = createHubClient(async (_, i) => {
      const s = new ReadableStream<Uint8Array>({
        start(ctl) {
          send = (t) => ctl.enqueue(encoder.encode(t));
          i!.signal!.addEventListener("abort", () => ctl.error(new DOMException("a", "AbortError")));
        },
      });
      return new Response(s);
    });
    let ended = false;
    const run = (async () => {
      try {
        for await (const _ of c.agentEvents(new AbortController().signal)) void _;
      } catch {
        // dropped
      }
      ended = true;
    })();
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1_000);
    send(": keep-alive\n\n");
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1_000);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await run;
    expect(ended).toBe(true);
  });
});
