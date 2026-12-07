// Background runs in plain words: every state and wait code, the controls a
// state takes, and the groups of the Activity view.
import { describe, expect, it } from "vitest";
import { achieved, allowedActions, duration, groupRuns, needAnswerWords, questionWords, runWords, spend, summary, waitingWords } from "../activity.ts";
import { parseRoute, routeHash } from "../App.tsx";
import type { RunView } from "../wire.ts";
import { parked, QUESTION, runView } from "./runs.ts";

const now = new Date("2026-12-06T21:40:00.000Z");
const seat = (id: string) => ({ "claude-sub": "Claude (subscription)" })[id] ?? id;
const words = (v: RunView) => runWords(v, seat, now);

describe("what a run's state means", () => {
  it("tells the three pauses apart, and which end by themselves", () => {
    const p = (pauseReason: "owner" | "preempted" | "paced") => words(runView("r", { status: "paused", pauseReason }));
    expect(p("owner")).toMatchObject({ short: "Paused by you", long: "It stays paused until you resume it." });
    expect(p("preempted").short).toBe("Paused while you work");
    expect(p("preempted").long).toMatch(/by itself once you're done/);
    expect(p("paced").short).toMatch(/today's budget/);
    expect(p("paced").long).toMatch(/by itself when the next day begins/);
  });
  it("says every wait code in plain words, never as a code", () => {
    for (const code of ["worker-unregistered", "machine-unknown", "seat-unknown", "daily-budget", "owner-live-work", "machine-full", "seat-full", "provider-full", "seat-resting"]) {
      const w = words(runView("r", { status: "queued" }, { waiting: { code, machine: "dell", seat: "claude-sub" } }));
      expect(w.short, code).toMatch(/^Waiting: /);
      expect(w.long, code).toBeTruthy();
      expect(`${w.short} ${w.long}`, code).not.toContain(code);
      expect(`${w.short} ${w.long}`, code).not.toContain("claude-sub");
    }
  });
  it("says when a resting seat is free again", () => {
    const until = new Date(2026, 11, 6, 23, 5).toISOString();
    const w = waitingWords({ code: "seat-resting", seat: "claude-sub", until }, seat, new Date(2026, 11, 6, 20, 0))!;
    expect(w.short).toBe("seat rests until 23:05");
    expect(w.long).toContain("Claude (subscription) is at its usage limit until 23:05");
  });
  it("falls back to the hub's words for a wait code it does not know", () => {
    expect(words(runView("r", { status: "queued" }, { waiting: { code: "new-code" }, doing: "waiting for the moon" }))).toMatchObject({ short: "Waiting", long: "Waiting for the moon." });
  });
  it("turns the runtime's own lines into plain words, and leaves a worker's alone", () => {
    const doing = (d: string, progress?: string) => words(runView("r", progress !== undefined ? { progress } : {}, { doing: d })).doing;
    expect(doing("waiting for 1 subagent(s)")).toBe("waiting for 1 subagent");
    expect(doing("stalled: holding its slot while 2 of its subagent(s) wait for it (coordinator-stall)")).toBe("stuck: 2 subagents can't start until it gives way");
    expect(doing("waiting for 1 subagent(s)", "waiting for 1 subagent(s)")).toBe("waiting for 1 subagent(s)");
    expect(doing("Goal of r")).toBeUndefined();
  });
  it("shows a question, a result and a failure", () => {
    expect(words(parked("r"))).toMatchObject({ status: "attention", short: "Needs your answer", doing: QUESTION });
    expect(words(runView("r", { status: "succeeded", summary: "7 files" }))).toMatchObject({ short: "Finished", doing: "7 files" });
    expect(words(runView("r", { status: "cancelled", summary: "stopped by the owner" })).short).toBe("Stopped by you");
    expect(words(runView("r", { status: "failed", error: { code: "budget-exceeded", message: "past its budget", retryable: false } }))).toMatchObject({ status: "down", short: "Stopped at its budget" });
  });
  it("names the seat and time in the runtime's usage-limit question", () => {
    const at = new Date(2026, 11, 6, 23, 5);
    expect(questionWords(`Every seat this run can use is at its usage limit (claude-sub until ${at.toISOString()}). Answer to let it continue.`, seat, at)).toBe(
      "Every seat this run can use is at its usage limit (Claude (subscription) until 23:05). Answer to let it continue.",
    );
  });
  it("survives a status it does not know", () => {
    expect(words(runView("r", { status: "dreaming" as never })).short).toMatch(/doesn't know/);
    expect(allowedActions(runView("r", { status: "dreaming" as never }).run)).toEqual([]);
  });
});

describe("controls", () => {
  it("offers only what the port takes in each state", () => {
    const of = (run: Parameters<typeof runView>[1]) => allowedActions(runView("r", run).run);
    expect(of({ status: "running" })).toEqual(["pause", "stop"]);
    expect(of({ status: "queued" })).toEqual(["pause", "stop"]);
    expect(of({ status: "paused", pauseReason: "owner" })).toEqual(["resume", "stop"]);
    expect(of({ status: "paused", pauseReason: "preempted" })).toEqual(["pause", "stop"]);
    expect(of({ status: "paused", pauseReason: "paced" })).toEqual(["pause", "stop"]);
    expect(of({ status: "parked" })).toEqual(["stop"]);
    for (const status of ["succeeded", "failed", "cancelled"] as const) expect(of({ status })).toEqual([]);
  });
  it("knows when an action has happened: a pause that isn't the owner's is not one", () => {
    expect(achieved(runView("r", { status: "paused", pauseReason: "paced" }).run, "pause")).toBe(false);
    expect(achieved(runView("r", { status: "paused", pauseReason: "owner" }).run, "pause")).toBe(true);
    expect(achieved(runView("r", { status: "queued" }).run, "resume")).toBe(true);
    expect(achieved(runView("r", { status: "succeeded" }).run, "stop")).toBe(true);
  });
});

describe("groups and numbers", () => {
  it("puts a coordinator with a parked subagent under Needs your answer, its subagents with it", () => {
    const g = groupRuns([
      runView("live"),
      runView("boss"),
      runView("kid-done", { kind: "subagent", parentRunId: "boss", status: "succeeded" }),
      parked("kid", { kind: "subagent", parentRunId: "boss" }),
      runView("orphan", { kind: "subagent", parentRunId: "gone" }),
      runView("old", { status: "succeeded", finishedAt: "2026-12-06T01:00:00Z" }),
      runView("new", { status: "failed", finishedAt: "2026-12-06T02:00:00Z" }),
    ]);
    expect(g.answer.map((f) => [f.view.run.id, f.children.map((c) => c.run.id)])).toEqual([["boss", ["kid", "kid-done"]]]);
    expect(g.live.map((f) => f.view.run.id).sort()).toEqual(["live", "orphan"]);
    expect(g.finished.map((f) => f.view.run.id)).toEqual(["new", "old"]);
  });
  it("counts in words", () => {
    expect(needAnswerWords(1)).toBe("1 needs your answer");
    expect(summary([runView("a"), parked("b"), runView("c", { status: "queued" })])).toBe("1 needs your answer · 1 running");
    expect(summary([runView("a", { status: "succeeded" })])).toBe("Nothing running");
  });
  it("formats time and spend", () => {
    expect([0, 59_999, 60_000, 3_599_000, 7_620_000, 273_600_000].map(duration)).toEqual(["0s", "59s", "1m 00s", "59m 59s", "2h 07m", "3d 04h"]);
    expect(spend(runView("r"))).toBe("$0.03 of $0.50");
  });
  it("has its own addresses", () => {
    expect(parseRoute("#activity")).toEqual({ name: "activity" });
    expect(parseRoute(routeHash({ name: "run", id: "run-1" }))).toEqual({ name: "run", id: "run-1" });
  });
});
