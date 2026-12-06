import { describe, expect, it } from "vitest";
import type { HealthStatus, ServiceHealth } from "@nova/contracts/schemas/common";
import { DEFAULT_HEALTH_POLICY, intervalFor, nextHealth, type HealthTracker } from "./health-policy.ts";

const P = { ...DEFAULT_HEALTH_POLICY, jitter: 0 };
const at = "2026-12-05T14:00:00Z";
const res = (status: HealthStatus): ServiceHealth => ({ status, checkedAt: at });

/** Feeds a run of results, returning each step's (published status, changed, delay). */
function run(start: HealthStatus, results: HealthStatus[], interval = 10_000) {
  let t: HealthTracker = { status: start, failures: 0 };
  return results.map((r) => {
    const s = nextHealth(t, res(r), P, interval, () => 0.5);
    t = s.tracker;
    return [s.tracker.status, s.changed, s.delayMs] as const;
  });
}

describe("health policy", () => {
  it("uses the manifest interval, the default, or the override", () => {
    expect(intervalFor(P, 5)).toBe(5000);
    expect(intervalFor(P, undefined)).toBe(10_000);
    expect(intervalFor({ ...P, intervalOverrideMs: 100 }, 5)).toBe(100);
  });

  it("counts the first result from unknown at once", () => {
    expect(run("unknown", ["healthy"])).toEqual([["healthy", true, 10_000]]);
    expect(run("unknown", ["unhealthy"])[0]?.slice(0, 2)).toEqual(["unhealthy", true]);
  });

  it("keeps quiet while a starting service fails inside its grace period, then counts the first failure", () => {
    const t: HealthTracker = { status: "unknown", failures: 0, graceUntilMs: 1000 };
    const inside = nextHealth(t, res("unhealthy"), P, 10_000, () => 0.5, 500);
    expect(inside).toMatchObject({ changed: false, delayMs: 1000, tracker: { status: "unknown" } });
    const after = nextHealth(inside.tracker, res("unhealthy"), P, 10_000, () => 0.5, 1500);
    expect(after).toMatchObject({ changed: true, tracker: { status: "unhealthy" } });
    const up = nextHealth(t, res("healthy"), P, 10_000, () => 0.5, 500);
    expect(up).toMatchObject({ changed: true, tracker: { status: "healthy" } });
  });

  it("does not flip a healthy service on one failure; re-checks quickly; flips on the second", () => {
    expect(run("healthy", ["unhealthy", "unhealthy"])).toEqual([
      ["healthy", false, 1000],
      ["unhealthy", true, 1000],
    ]);
  });

  it("a blip followed by success never publishes anything", () => {
    expect(run("healthy", ["unhealthy", "healthy", "unhealthy", "healthy"]).map((s) => s[1])).toEqual([false, false, false, false]);
  });

  it("backs off exponentially while unhealthy, capped, and recovers at once", () => {
    const steps = run("healthy", ["unhealthy", "unhealthy", "unhealthy", "unhealthy", "unhealthy", "unhealthy", "unhealthy", "unhealthy", "unhealthy", "healthy"]);
    expect(steps.map((s) => s[2])).toEqual([1000, 1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 10_000]);
    expect(steps.at(-1)).toEqual(["healthy", true, 10_000]);
    expect(steps.filter((s) => s[1]).length).toBe(2); // one flip down, one flip up
  });

  it("jitter spreads backoff delays within +/- the configured fraction", () => {
    const t: HealthTracker = { status: "unhealthy", failures: 5 };
    const policy = { ...DEFAULT_HEALTH_POLICY, jitter: 0.2 };
    const lo = nextHealth(t, res("unhealthy"), policy, 10_000, () => 0).delayMs;
    const hi = nextHealth(t, res("unhealthy"), policy, 10_000, () => 0.999).delayMs;
    expect(lo).toBe(Math.round(16_000 * 0.8));
    expect(hi).toBeGreaterThan(16_000 * 1.19);
    expect(hi).toBeLessThanOrEqual(16_000 * 1.2);
  });

  it("publishes a change between two non-healthy statuses", () => {
    const s = nextHealth({ status: "unhealthy", failures: 3 }, res("degraded"), P, 10_000);
    expect(s.changed).toBe(true);
    expect(s.tracker.status).toBe("degraded");
  });
});
