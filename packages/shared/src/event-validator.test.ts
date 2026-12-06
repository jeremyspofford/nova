import { describe, expect, it } from "vitest";
import { knownEventTypes, validateEvent } from "./event-validator.ts";

const healthChanged = () => ({
  specVersion: 1,
  id: "evt-1",
  type: "service.health-changed",
  time: "2026-12-05T14:03:00Z",
  namespace: "system",
  source: { kind: "service", id: "service-manager" },
  payload: {
    serviceId: "search-searxng",
    previous: "healthy",
    current: { status: "unhealthy", checkedAt: "2026-12-05T14:03:00Z", message: "connection refused" },
  },
});

describe("validateEvent", () => {
  it("knows every base and agent event type", () => {
    expect([...knownEventTypes].sort()).toEqual(
      [
        "agent.finished", "agent.handoff", "agent.parked", "agent.spawned", "agent.status-changed",
        "memory.deleted", "memory.written", "service.health-changed",
      ],
    );
  });

  it("checks agent.handoff payloads, finished and parked forms", () => {
    const base = { ...healthChanged(), type: "agent.handoff", source: { kind: "core", id: "agent-runtime" } };
    const to = { kind: "session", ref: "chat-1" };
    const failure = { code: "timeout", retryable: true };
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3 } }).ok).toBe(true);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "failed", spentCents: 3, error: failure } }).ok).toBe(true);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "parked", spentCents: 0 } }).ok).toBe(true);
    // a parked handoff carries no status; a finished one needs its spend; a failed one its error code, and only a failed one
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "parked", status: "failed" } }).ok).toBe(false);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "succeeded" } }).ok).toBe(false);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "failed", spentCents: 3 } }).ok).toBe(false);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3, error: failure } }).ok).toBe(false);
    // no words: the summary and the question live in the run record (ADR 0001)
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3, summary: "done" } }).ok).toBe(false);
    expect(validateEvent({ ...base, payload: { runId: "r1", to, kind: "parked", question: "Which repo?" } }).ok).toBe(false);
    expect(validateEvent({ ...base, payload: { runId: "r1", to: { kind: "session", ref: "my secret chat" }, kind: "parked" } }).ok).toBe(false);
  });

  it("accepts a valid base event", () => {
    const r = validateEvent(healthChanged());
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it("accepts an event of a type it has no payload schema for, if the envelope is valid", () => {
    expect(validateEvent({ ...healthChanged(), type: "demo.something-happened", payload: { any: 1 } }).ok).toBe(true);
  });

  it("rejects a bad envelope", () => {
    const r = validateEvent({ ...healthChanged(), namespace: "Not A Namespace" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.issues.some((i) => i.path === "/namespace")).toBe(true);
  });

  it("rejects a base event with the wrong payload", () => {
    const e = healthChanged();
    (e.payload as Record<string, unknown>)["previous"] = "on-fire";
    const r = validateEvent(e);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.message).toContain("service.health-changed");
  });

  it("validates the agent events, whose payloads point into the run schema", () => {
    const base = { specVersion: 1, time: "2026-12-05T14:03:00Z", namespace: "personal", source: { kind: "core", id: "agents" } };
    const spawned = {
      ...base,
      id: "evt-2",
      type: "agent.spawned",
      payload: { runId: "run-1", kind: "worker", approvalTier: 1, budget: { limitCents: 100, spentCents: 0 } },
    };
    const failed = {
      ...base,
      id: "evt-3",
      type: "agent.finished",
      payload: { runId: "run-1", status: "failed", spentCents: 3, error: { code: "timeout", retryable: true } },
    };
    for (const e of [spawned, failed]) {
      const r = validateEvent(e);
      expect(r.ok ? [] : r.error.issues).toEqual([]);
    }
    expect(validateEvent({ ...spawned, payload: { ...spawned.payload, goal: "the owner's words" } }).ok).toBe(false);
    expect(validateEvent({ ...spawned, payload: { ...spawned.payload, runId: "run 1" } }).ok).toBe(false);
  });
});
