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
  it("knows every base event type", () => {
    expect([...knownEventTypes].sort()).toEqual(
      ["agent.finished", "agent.spawned", "memory.deleted", "memory.written", "service.health-changed"],
    );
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
});
